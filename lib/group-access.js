'use strict';

/*
  Group member access ("bot lock") helpers.

  `groupDb.isMemberLockEnabled()` decides whether a group is locked. Once it
  is, only admin grup, owner bot, dan akun bot sendiri yang boleh memakai
  perintah. Admin detection itself lives in `group-admin.js` (LID/PN aware).

  Group metadata is fetched from WhatsApp, so it is cached briefly: a locked
  group can receive many member commands and we do not want one usync query
  per ignored command. Admin changes take effect after the TTL at the latest.
*/

const fs = require('fs');
const path = require('path');
const { isSenderAdmin, messageSenderJids } = require('./group-admin.js');

const CONFIG_PATH = path.join(__dirname, '..', 'config.json');
const CACHE_TTL_MS = 30_000;
const CACHE_MAX = 50;

const participantCache = new Map();

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function phoneDigits(jid) {
  if (typeof jid !== 'string' || !jid) return '';
  const user = jid.split('@')[0].replace(/:\d+$/, '');
  return /^\d{6,20}$/.test(user) ? user : '';
}

function isOwnerJid(jid, config = readConfig()) {
  const owner = String(config?.ownerNumber || '').replace(/\D/g, '');
  const sender = phoneDigits(jid);
  return !!owner && !!sender && owner === sender;
}

/** Owner check across every identity the message carries (PN or LID form). */
function isOwnerMessage(m, config = readConfig()) {
  return messageSenderJids(m).some(jid => isOwnerJid(jid, config));
}

function cacheParticipants(chat, participants, now) {
  if (!chat) return;
  participantCache.set(chat, { at: now, participants });
  while (participantCache.size > CACHE_MAX) {
    participantCache.delete(participantCache.keys().next().value);
  }
}

async function getParticipants(conn, chat, now = Date.now()) {
  const hit = participantCache.get(chat);
  if (hit && now - hit.at < CACHE_TTL_MS) return hit.participants;
  const metadata = await conn.groupMetadata(chat);
  const participants = metadata?.participants || [];
  cacheParticipants(chat, participants, now);
  return participants;
}

/**
 * @returns {Promise<boolean>} true when the sender may use the bot.
 * Throws when group metadata cannot be fetched; callers should fail open so a
 * transient WhatsApp error never locks the whole group out.
 */
async function canUseBot({ conn, m, config, now = Date.now() }) {
  if (!m?.isGroup) return true;
  if (m.fromMe) return true;

  const resolvedConfig = config || readConfig();
  if (isOwnerMessage(m, resolvedConfig)) return true;

  const participants = await getParticipants(conn, m.chat, now);
  return isSenderAdmin(participants, m);
}

function resetCache() {
  participantCache.clear();
}

module.exports = {
  isOwnerJid,
  isOwnerMessage,
  phoneDigits,
  getParticipants,
  canUseBot,
  resetCache,
  CACHE_TTL_MS
};
