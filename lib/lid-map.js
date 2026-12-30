'use strict'

/*
  LID <-> phone-number (PN) mapping.

  WhatsApp is migrating 1:1 chats to LID addressing (`<id>@lid`). Baileys
  6.7.24 can receive those chats, but outbound messages addressed to the LID
  namespace can be accepted by the server only for our own devices and never
  reach the contact (their bubble stays at one tick, or never appears). This
  affects text replies as well as media: on LID-migrated accounts every reply
  showed a single tick while the recipient got nothing.

  Incoming stanzas carry both identities (`sender_lid` / `sender_pn`,
  `participant_lid` / `participant_pn`), so we remember the pair and always
  re-address 1:1 outbound messages for a LID chat to the contact's phone-number
  JID when it is known. PN chats, groups, broadcast and status keep their
  original destination. Protocol messages (delete/react/edit/pin) stay on the
  chat address because their inner keys reference the original namespace.

  No disk persistence: the mapping is re-learned from the inbound command that
  triggers the reply, and it only needs to live for the length of a process.
*/

const MAX_ENTRIES = 5000

/** @type {Map<string, string>} lid -> pn */
const lidToPn = new Map()
/** @type {Map<string, string>} pn -> lid */
const pnToLid = new Map()

function normalize(jid) {
  if (typeof jid !== 'string' || !jid) return ''
  const at = jid.indexOf('@')
  if (at === -1) return ''
  const server = jid.slice(at + 1)
  if (server !== 'lid' && server !== 's.whatsapp.net') return ''
  let user = jid.slice(0, at)
  const sep = Math.max(user.indexOf(':'), user.indexOf('_'))
  if (sep > 0) user = user.slice(0, sep)
  if (!/^\d{6,20}$/.test(user)) return ''
  return `${user}@${server}`
}

function isLidJid(jid) {
  return normalize(jid).endsWith('@lid')
}

function isPnJid(jid) {
  return normalize(jid).endsWith('@s.whatsapp.net')
}

function jidKind(jid) {
  if (typeof jid !== 'string' || !jid) return 'unknown'
  if (jid === 'status@broadcast') return 'status'
  if (jid.endsWith('@g.us')) return 'group'
  if (jid.endsWith('@lid')) return 'lid'
  if (jid.endsWith('@s.whatsapp.net')) return 'pn'
  if (jid.endsWith('@broadcast')) return 'broadcast'
  if (jid.endsWith('@newsletter')) return 'newsletter'
  return 'other'
}

function evictOldest(map) {
  while (map.size > MAX_ENTRIES) {
    map.delete(map.keys().next().value)
  }
}

function remember(lidJid, pnJid) {
  const lid = normalize(lidJid)
  const pn = normalize(pnJid)
  if (!lid.endsWith('@lid') || !pn.endsWith('@s.whatsapp.net')) return ''

  // Re-insert to refresh LRU order.
  lidToPn.delete(lid)
  lidToPn.set(lid, pn)
  pnToLid.delete(pn)
  pnToLid.set(pn, lid)

  evictOldest(lidToPn)
  evictOldest(pnToLid)
  return pn
}

function rememberPair(a, b) {
  if (isLidJid(a) && isPnJid(b)) return remember(a, b) ? 1 : 0
  if (isPnJid(a) && isLidJid(b)) return remember(b, a) ? 1 : 0
  return 0
}

/**
 * Learn LID<->PN pairs from a Baileys WAMessageKey.
 * Handles both 6.x (`senderPn`/`senderLid`) and 7.x (`remoteJidAlt`/`participantAlt`).
 */
function rememberKey(key) {
  if (!key || typeof key !== 'object') return 0
  let learned = 0
  learned += rememberPair(key.remoteJid, key.remoteJidAlt)
  learned += rememberPair(key.senderLid, key.senderPn)
  learned += rememberPair(key.participantLid, key.participantPn)
  learned += rememberPair(key.participant, key.participantAlt)
  // Direct chat: the chat JID is the contact, the other identity arrives on the
  // stanza as sender_lid / sender_pn (Baileys 6.x does not set remoteJidAlt).
  // Never pair these on a fromMe message: then sender_* is *our own* identity
  // and the chat JID is the contact, so the two are not the same person.
  if (!key.fromMe) {
    learned += rememberPair(key.remoteJid, key.senderPn)
    learned += rememberPair(key.senderLid, key.remoteJid)
  }
  return learned
}

/** Return the same contact in the other namespace, or null. */
function alternateJid(jid) {
  if (isLidJid(jid)) {
    const pn = lidToPn.get(normalize(jid))
    return pn ? { jid: pn, kind: 'pn' } : null
  }
  if (isPnJid(jid)) {
    const lid = pnToLid.get(normalize(jid))
    return lid ? { jid: lid, kind: 'lid' } : null
  }
  return null
}

const MEDIA_KEYS = ['audio', 'image', 'video', 'document', 'sticker', 'ptv']

/** Media key of a sendMessage(content) payload, or '' for non-media. */
function mediaKind(content) {
  if (!content || typeof content !== 'object' || Array.isArray(content)) return ''
  for (const key of MEDIA_KEYS) {
    if (content[key] === undefined || content[key] === null) continue
    // `{ sticker: true }` style flags are not media payloads.
    if (typeof content[key] === 'boolean') continue
    return key
  }
  return ''
}

function isMediaContent(content) {
  return mediaKind(content) !== ''
}

// Protocol/control payloads carry keys that reference a message in the
// original namespace; re-addressing the stanza would break them.
const PROTOCOL_KEYS = ['delete', 'react', 'edit', 'pin', 'disappearingMessagesInChat']

function isProtocolContent(content) {
  if (!content || typeof content !== 'object' || Array.isArray(content)) return false
  return PROTOCOL_KEYS.some(key => content[key] !== undefined)
}

function selfJidSet(selfJid) {
  const list = Array.isArray(selfJid) ? selfJid : [selfJid]
  return new Set(list.map(normalize).filter(Boolean))
}

/**
 * Resolve a 1:1 chat address to the namespace that actually delivers.
 * LID chats are re-addressed to the contact's PN JID when known; PN chats and
 * everything else stay as addressed. Never returns our own identity.
 */
function resolveChatTarget(jid, selfJid) {
  const kind = jidKind(jid)
  if (kind !== 'lid') return { jid, switched: false, kind }
  const self = selfJidSet(selfJid)
  if (self.has(normalize(jid))) return { jid, switched: false, kind, blockedSelf: true }
  const alt = alternateJid(jid)
  if (!alt) return { jid, switched: false, kind }
  if (self.has(normalize(alt.jid))) return { jid, switched: false, kind, blockedSelf: true }
  return { jid: alt.jid, switched: true, kind: alt.kind, from: jid }
}

/**
 * Decide where a sendMessage() payload should go.
 * LID chats: text, media and other normal messages go to the contact's PN JID
 * when known (Baileys 6.7.24 LID sends silently fail for the recipient).
 * PN chats, groups, status, protocol payloads and unknown contacts keep the
 * original destination.
 */
function resolveSendTarget(jid, content, selfJid) {
  const kind = jidKind(jid)
  const media = mediaKind(content)
  if (kind !== 'lid' && kind !== 'pn') return { jid, switched: false, kind, media }
  if (isProtocolContent(content)) {
    const blockedSelf = kind === 'lid' && selfJidSet(selfJid).has(normalize(jid))
    return { jid, switched: false, kind, media, ...(blockedSelf ? { blockedSelf: true } : {}) }
  }
  const chat = resolveChatTarget(jid, selfJid)
  return { ...chat, media }
}

function size() {
  return lidToPn.size
}

function reset() {
  lidToPn.clear()
  pnToLid.clear()
}

module.exports = {
  normalize,
  isLidJid,
  isPnJid,
  jidKind,
  remember,
  rememberKey,
  alternateJid,
  mediaKind,
  isMediaContent,
  isProtocolContent,
  resolveChatTarget,
  resolveSendTarget,
  size,
  reset,
  MAX_ENTRIES
}
