'use strict'

/*
  LID/PN-aware group admin resolution.

  In LID-addressed groups the participant list identifies people by `@lid`
  while the inbound message may carry the phone-number JID (or the reverse).
  Comparing only `participant.id.split('@')[0]` with `m.sender` therefore
  reports real admins as "not admin" (and the bot as "not admin", so antilink
  refuses to delete). Compare every identity we have on both sides instead.
*/

function jidNumber(jid) {
  if (typeof jid !== 'string' || !jid) return ''
  const at = jid.indexOf('@')
  let user = at === -1 ? jid : jid.slice(0, at)
  const sep = Math.max(user.indexOf(':'), user.indexOf('_'))
  if (sep > 0) user = user.slice(0, sep)
  return /^\d{6,20}$/.test(user) ? user : ''
}

/** Every phone/LID number a group participant is known by. */
function participantNumbers(participant) {
  if (!participant || typeof participant !== 'object') return []
  const numbers = new Set()
  for (const jid of [participant.id, participant.jid, participant.lid, participant.phoneNumber]) {
    const number = jidNumber(jid)
    if (number) numbers.add(number)
  }
  return [...numbers]
}

/** Every identity carried by the inbound message for its sender. */
function messageSenderJids(m) {
  const key = m?.key || {}
  const jids = new Set()
  for (const jid of [
    m?.sender,
    key.participant,
    key.participantPn,
    key.participantLid,
    key.senderPn,
    key.senderLid
  ]) {
    if (typeof jid === 'string' && jid) jids.add(jid)
  }
  return [...jids]
}

/** Every identity of the bot account (PN, LID, device form). */
function connectionJids(conn) {
  const user = conn?.user || {}
  return [user.id, user.lid, user.jid].filter(jid => typeof jid === 'string' && jid)
}

function matches(participant, jids) {
  const wanted = new Set(jids.map(jidNumber).filter(Boolean))
  if (!wanted.size) return false
  return participantNumbers(participant).some(number => wanted.has(number))
}

function findParticipant(participants, jids) {
  return (participants || []).find(participant => matches(participant, jids)) || null
}

function isAdmin(participants, jids) {
  return !!findParticipant(participants, jids)?.admin
}

function isSenderAdmin(participants, m) {
  return isAdmin(participants, messageSenderJids(m))
}

function isBotAdmin(participants, conn) {
  return isAdmin(participants, connectionJids(conn))
}

module.exports = {
  jidNumber,
  participantNumbers,
  messageSenderJids,
  connectionJids,
  findParticipant,
  isAdmin,
  isSenderAdmin,
  isBotAdmin
}
