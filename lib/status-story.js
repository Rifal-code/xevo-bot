'use strict';

/*
  SW GC ("Story WhatsApp Group Chat") helpers.

  The story is posted from the bot account to `status@broadcast` with
  `statusJidList` limited to the group's participants. Baileys needs phone
  number JIDs for this fan-out: in LID-addressed groups `participant.id` is a
  `@lid` while `participant.jid`/`phoneNumber` carries the PN. We therefore
  prefer the PN form and skip identities that are LID-only.
*/

const { isSenderAdmin } = require('./group-admin.js');
const { isOwnerMessage } = require('./group-access.js');

function normalizePnJid(jid) {
  const value = String(jid || '').trim();
  if (!value || !value.includes('@')) return '';
  const at = value.lastIndexOf('@');
  const server = value.slice(at + 1);
  if (server !== 's.whatsapp.net' && server !== 'c.us') return '';
  const user = value.slice(0, at).split(':')[0];
  if (!/^\d{6,20}$/.test(user)) return '';
  return `${user}@s.whatsapp.net`;
}

function ownNumbers(conn) {
  const numbers = new Set();
  for (const jid of [conn?.user?.id, conn?.user?.lid, conn?.user?.jid]) {
    const value = String(jid || '');
    if (!value) continue;
    const user = value.split('@')[0].replace(/:\d+$/, '');
    if (/^\d{6,20}$/.test(user)) numbers.add(user);
  }
  return numbers;
}

/** Unique PN JIDs for every member the bot may target, excluding the bot itself. */
function statusRecipientJids(participants = [], conn) {
  const own = ownNumbers(conn);
  const recipients = new Set();

  for (const participant of participants || []) {
    if (!participant) continue;
    const candidates = [
      participant.jid,
      participant.phoneNumber,
      typeof participant.id === 'string' && participant.id.endsWith('@s.whatsapp.net') ? participant.id : ''
    ];
    for (const candidate of candidates) {
      const pn = normalizePnJid(candidate);
      if (!pn) continue;
      const number = pn.slice(0, -'@s.whatsapp.net'.length);
      if (own.has(number)) continue;
      recipients.add(pn);
      break;
    }
  }

  return [...recipients];
}

function canManageSwgc({ participants, m, config }) {
  if (m?.fromMe) return true;
  if (isOwnerMessage(m, config)) return true;
  return isSenderAdmin(participants, m);
}

/**
 * When the group lock is off (`locked` false), every member may create a group
 * story. When on, only admins/owner/bot may create one.
 */
function canCreateGroupStory({ participants, m, locked, config }) {
  if (!locked) return true;
  return canManageSwgc({ participants, m, config });
}

module.exports = {
  normalizePnJid,
  statusRecipientJids,
  canManageSwgc,
  canCreateGroupStory
};
