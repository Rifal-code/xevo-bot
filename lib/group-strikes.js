'use strict';

/*
  Per-member violation strikes for group moderation.

  A member is removed after MAX_STRIKES violations. Strikes are stored on the
  persistent auth volume through group-db, keyed by a stable LID/PN-aware
  member key so the same member is counted whether WhatsApp identifies them
  by LID or by phone number.
*/

const groupDb = require('./group-db.js');
const {
  findParticipant,
  connectionJids,
  messageSenderJids,
  jidNumber
} = require('./group-admin.js');

const MAX_STRIKES = groupDb.MAX_STRIKES;
const kickInFlight = new Set();

/** Stable key for a participant across LID/PN identities in the same group. */
function memberKey(participant) {
  if (!participant || typeof participant !== 'object') return '';
  const raw = String(
    participant.id ||
    participant.jid ||
    participant.lid ||
    participant.phoneNumber ||
    ''
  );
  const number = jidNumber(raw);
  if (!number) return '';
  return `${raw.includes('@lid') ? 'lid' : 'pn'}:${number}`;
}

/** JID accepted by groupParticipantsUpdate for this participant. */
function memberJid(participant) {
  return String(
    participant?.id ||
    participant?.jid ||
    participant?.lid ||
    participant?.phoneNumber ||
    ''
  );
}

function displayNumber(participant) {
  return jidNumber(
    participant?.jid ||
    participant?.phoneNumber ||
    participant?.id ||
    participant?.lid ||
    ''
  );
}

function senderParticipant(participants, m) {
  return findParticipant(participants, messageSenderJids(m));
}

function botParticipant(participants, conn) {
  return findParticipant(participants, connectionJids(conn));
}

function isBotMember(participants, conn, participant) {
  const bot = botParticipant(participants, conn);
  if (!bot || !participant) return false;
  return memberKey(bot) === memberKey(participant);
}

/**
 * Add one violation strike. Admins and the bot itself are exempt.
 * Returns { ok, participant, key, count, max } or { ok: false, reason }.
 */
function recordViolation({ groupId, participants, participant, reason = '', conn, now = Date.now() }) {
  if (!groupId || !participant) {
    return { ok: false, reason: 'not_found', participant };
  }
  if (participant.admin) {
    return { ok: false, reason: 'admin_exempt', participant };
  }
  if (conn && isBotMember(participants, conn, participant)) {
    return { ok: false, reason: 'bot_exempt', participant };
  }
  const key = memberKey(participant);
  if (!key) {
    return { ok: false, reason: 'no_key', participant };
  }
  const entry = groupDb.addStrike(groupId, key, reason, now);
  if (!entry) {
    return { ok: false, reason: 'store_failed', participant };
  }
  return {
    ok: true,
    participant,
    key,
    count: entry.count,
    max: MAX_STRIKES,
    reasons: entry.reasons
  };
}

function getViolation(groupId, participant) {
  const key = memberKey(participant);
  if (!groupId || !key) return null;
  return groupDb.getStrike(groupId, key);
}

function resetViolation(groupId, participant) {
  const key = memberKey(participant);
  if (!groupId || !key) return false;
  return groupDb.resetStrike(groupId, key);
}

/**
 * Remove a member once their strike count reaches MAX_STRIKES.
 * Never removes admins, the bot itself, or anyone when the bot is not admin.
 */
async function tryAutoKick({ conn, chat, participants, participant }) {
  if (!conn || !chat || !participant) {
    return { kicked: false, reason: 'invalid' };
  }
  if (participant.admin) {
    return { kicked: false, reason: 'admin_exempt', participant };
  }
  if (isBotMember(participants, conn, participant)) {
    return { kicked: false, reason: 'bot_exempt', participant };
  }

  const bot = botParticipant(participants, conn);
  if (!bot?.admin) {
    return { kicked: false, reason: 'bot_not_admin', participant };
  }

  const key = memberKey(participant);
  const entry = groupDb.getStrike(chat, key);
  if (!entry || entry.count < MAX_STRIKES) {
    return {
      kicked: false,
      reason: 'below_threshold',
      participant,
      count: entry?.count || 0
    };
  }

  const targetJid = memberJid(participant);
  if (!targetJid) {
    return { kicked: false, reason: 'no_target', participant };
  }

  const lockKey = `${chat}:${key}`;
  if (kickInFlight.has(lockKey)) {
    return {
      kicked: false,
      reason: 'in_flight',
      participant,
      count: entry.count
    };
  }

  kickInFlight.add(lockKey);
  let result;
  try {
    result = await conn.groupParticipantsUpdate(chat, [targetJid], 'remove');
  } catch (err) {
    return {
      kicked: false,
      reason: 'error',
      participant,
      error: err,
      count: entry.count
    };
  } finally {
    kickInFlight.delete(lockKey);
  }

  const status = Array.isArray(result) ? result[0]?.status : undefined;
  if (status && status !== '200') {
    return {
      kicked: false,
      reason: 'status',
      status,
      participant,
      count: entry.count
    };
  }

  groupDb.resetStrike(chat, key);
  return {
    kicked: true,
    participant,
    targetJid,
    count: entry.count,
    max: MAX_STRIKES
  };
}

module.exports = {
  MAX_STRIKES,
  memberKey,
  memberJid,
  displayNumber,
  senderParticipant,
  botParticipant,
  isBotMember,
  recordViolation,
  getViolation,
  resetViolation,
  tryAutoKick
};
