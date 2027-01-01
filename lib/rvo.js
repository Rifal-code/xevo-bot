'use strict';

/*
  RVO (Read / Retrieve View Once).

  Pesan "sekali lihat" (view once) datang sebagai wrapper:
  viewOnceMessage / viewOnceMessageV2 / viewOnceMessageV2Extension yang
  membungkus imageMessage, videoMessage, audioMessage (voice note), atau teks.

  WhatsApp hanya mengirim media itu sekali ke perangkat penerima. Modul ini
  menyimpan salinan mentah pesan (metadata + mediaKey/url, bukan file media)
  di memori secara terbatas, lalu plugin `.rvo` mengunduh & mengirim ulang
  isinya sebagai pesan biasa saat diminta. Tidak ada file yang ditulis ke disk.
*/

const { downloadContentFromMessage } = require('@whiskeysockets/baileys');
const lidMap = require('./lid-map.js');

function envInt(name, fallback, min) {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.floor(value));
}

const TTL_MS = envInt('RVO_TTL_MS', 60 * 60 * 1000, 60000);
const MAX_ENTRIES = envInt('RVO_MAX_ENTRIES', 1500, 50);
const MAX_DOWNLOAD_BYTES = envInt('RVO_MAX_BYTES', 64 * 1024 * 1024, 1024 * 1024);

const IGNORED_KEYS = new Set([
  'messageContextInfo',
  'senderKeyDistributionMessage',
  'deviceSentMessage'
]);

const MEDIA_KINDS = Object.freeze({
  imageMessage: { kind: 'image', mediaType: 'image' },
  videoMessage: { kind: 'video', mediaType: 'video' },
  ptvMessage: { kind: 'video', mediaType: 'video' },
  audioMessage: { kind: 'audio', mediaType: 'audio' },
  documentMessage: { kind: 'document', mediaType: 'document' },
  stickerMessage: { kind: 'sticker', mediaType: 'sticker' }
});

const MEDIA_FIELDS = ['mediaKey', 'directPath', 'url'];

/** @type {Map<string, object>} */
const entries = new Map();
/** @type {Map<string, number>} session digits -> debug expiry */
const debugSessions = new Map();

function phoneDigits(value) {
  const raw = String(value || '');
  if (!raw) return '';
  const beforeAt = raw.includes('@') ? raw.slice(0, raw.indexOf('@')) : raw;
  const withoutDevice = beforeAt.replace(/:\d+$/, '');
  return withoutDevice.replace(/\D/g, '');
}

/**
 * Aktifkan log diagnostik detail untuk sesi bot tertentu (dipanggil saat
 * perintah .rvo dipakai) supaya bentuk pesan masuk berikutnya terlihat.
 */
function enableDebug(sessionJid, ttlMs = 15 * 60 * 1000) {
  const id = phoneDigits(sessionJid);
  if (!id) return false;
  const now = Date.now();
  debugSessions.set(id, now + ttlMs);
  for (const [key, until] of debugSessions) {
    if (until <= now) debugSessions.delete(key);
  }
  return true;
}

function isDebugEnabled(sessionNumber) {
  const id = phoneDigits(sessionNumber);
  if (!id) return false;
  const until = debugSessions.get(id);
  if (!until) return false;
  if (Date.now() > until) {
    debugSessions.delete(id);
    return false;
  }
  return true;
}

function unwrapMessage(rawMsg) {
  let msg = rawMsg && typeof rawMsg === 'object' ? rawMsg : null;
  let wrappedViewOnce = false;
  for (let i = 0; i < 5 && msg; i++) {
    let next = null;
    if (msg.ephemeralMessage?.message) next = msg.ephemeralMessage.message;
    else if (msg.deviceSentMessage?.message) next = msg.deviceSentMessage.message;
    else if (msg.documentWithCaptionMessage?.message) next = msg.documentWithCaptionMessage.message;
    else if (msg.viewOnceMessage?.message) next = msg.viewOnceMessage.message;
    else if (msg.viewOnceMessageV2?.message) next = msg.viewOnceMessageV2.message;
    else if (msg.viewOnceMessageV2Extension?.message) next = msg.viewOnceMessageV2Extension.message;
    else if (msg.editedMessage?.message) next = msg.editedMessage.message;
    if (!next) break;
    if (msg.viewOnceMessage || msg.viewOnceMessageV2 || msg.viewOnceMessageV2Extension) {
      wrappedViewOnce = true;
    }
    msg = next;
  }
  return { msg, wrappedViewOnce };
}

/**
 * Ambil konten view-once dari objek pesan mentah.
 * Mengembalikan null bila pesan bukan pesan sekali lihat.
 */
function extractViewOnce(rawMsg) {
  const { msg, wrappedViewOnce } = unwrapMessage(rawMsg);
  if (!msg || typeof msg !== 'object') return null;

  let contentType = '';
  for (const key of Object.keys(msg)) {
    if (IGNORED_KEYS.has(key)) continue;
    if (msg[key] !== undefined && msg[key] !== null) {
      contentType = key;
      break;
    }
  }
  if (!contentType) return null;

  const content = msg[contentType];
  const isViewOnce = wrappedViewOnce || (content && typeof content === 'object' && content.viewOnce === true);
  if (!isViewOnce) return null;

  if (contentType === 'conversation') {
    const text = String(content || '').trim();
    if (!text) return null;
    return { kind: 'text', contentType, text, caption: text };
  }

  if (contentType === 'extendedTextMessage') {
    const text = String(content?.text || content?.matchedText || '').trim();
    if (!text) return null;
    return { kind: 'text', contentType, text, caption: text };
  }

  const info = MEDIA_KINDS[contentType];
  if (!info || !content || typeof content !== 'object') return null;

  const media = {};
  for (const key of MEDIA_FIELDS) {
    if (content[key] !== undefined && content[key] !== null) media[key] = content[key];
  }
  const hasMedia = !!media.mediaKey && !!(media.url || media.directPath);
  if (!hasMedia) return null;

  return {
    kind: info.kind,
    mediaType: info.mediaType,
    contentType,
    caption: String(content.caption || ''),
    mimetype: String(content.mimetype || ''),
    fileName: String(content.fileName || content.title || ''),
    ptt: !!content.ptt,
    seconds: Number(content.seconds || 0) || 0,
    media
  };
}

function normalizeChat(jid) {
  return lidMap.normalize(jid) || String(jid || '');
}

function addChatAlias(set, jid) {
  const normalized = lidMap.normalize(jid);
  if (normalized) set.add(normalized);
}

/**
 * Semua identitas chat yang mungkin (LID/PN) untuk satu pesan masuk.
 * Pesan direct dari kontak membawa sender_lid/sender_pn sehingga kedua
 * namespace bisa dicocokkan meski balasan `.rvo` datang di namespace lain.
 */
function messageAliases(m) {
  const chat = normalizeChat(m?.chat || m?.key?.remoteJid || '');
  const set = new Set();
  if (chat) set.add(chat);

  const isGroup = chat.endsWith('@g.us');
  if (!isGroup && !m?.fromMe) {
    addChatAlias(set, m?.key?.senderPn);
    addChatAlias(set, m?.key?.senderLid);
    addChatAlias(set, m?.key?.participantPn);
    addChatAlias(set, m?.key?.participantLid);
  }
  const alt = chat ? lidMap.alternateJid(chat) : null;
  if (alt?.jid) addChatAlias(set, alt.jid);
  return Array.from(set).filter(Boolean);
}

function entryMatchesChat(entry, chat, chats) {
  const targets = new Set();
  for (const candidate of [chat, ...(Array.isArray(chats) ? chats : [])]) {
    const normalized = normalizeChat(candidate);
    if (normalized) targets.add(normalized);
  }
  if (!targets.size) return true;
  if (targets.has(normalizeChat(entry.chat))) return true;
  for (const alias of entry.chatAliases || []) {
    const normalized = normalizeChat(alias);
    if (normalized && targets.has(normalized)) return true;
  }
  return false;
}

function collectKeyNames(rawMsg) {
  const names = [];
  const visit = (msg, depth) => {
    if (!msg || typeof msg !== 'object' || depth > 3) return;
    for (const key of Object.keys(msg)) {
      if (names.length >= 12) return;
      names.push(key);
      const child = msg[key];
      if (child && typeof child === 'object' && !Array.isArray(child)) {
        if (child.message) visit(child.message, depth + 1);
      }
    }
  };
  visit(rawMsg, 0);
  return names;
}

function hasViewOnceFlag(rawMsg) {
  let msg = rawMsg;
  for (let i = 0; i < 5 && msg && typeof msg === 'object'; i++) {
    for (const key of Object.keys(msg)) {
      if (/viewOnce/i.test(key)) return true;
      const value = msg[key];
      if (!value || typeof value !== 'object') continue;
      if (value.viewOnce === true || value.isViewOnce === true) return true;
    }
    const next = msg.ephemeralMessage?.message ||
      msg.deviceSentMessage?.message ||
      msg.documentWithCaptionMessage?.message ||
      msg.viewOnceMessage?.message ||
      msg.viewOnceMessageV2?.message ||
      msg.viewOnceMessageV2Extension?.message ||
      msg.editedMessage?.message;
    if (!next) break;
    msg = next;
  }
  return false;
}

/**
 * Apakah pesan (mentah maupun hasil smsg) punya tanda-tanda view-once?
 * Dipakai untuk diagnosa sebelum pesan disaring/di-cache.
 */
function isViewOnceCandidate(m) {
  if (!m) return false;
  if (m.key?.isViewOnce) return true;
  if (extractViewOnce(m.message)) return true;
  return hasViewOnceFlag(m.message);
}

function looksViewOnceMessage(m) {
  return isViewOnceCandidate(m);
}

function describeMessage(m) {
  const keys = collectKeyNames(m?.message);
  const flags = [];
  if (m?.key?.isViewOnce) flags.push('keyViewOnce');
  if (!m?.message) flags.push('noMessage');
  else if (Object.keys(m.message).length === 0) flags.push('emptyMessage');
  if (m?.messageStubType) flags.push(`stub=${m.messageStubType}`);
  if (m?.messageStubParameters?.length) flags.push(`stubParams=${m.messageStubParameters.length}`);
  return `fromMe=${!!m?.key?.fromMe} chat=${lidMap.jidKind(m?.key?.remoteJid || '')} keys=${keys.join('|') || '-'}${flags.length ? ' ' + flags.join(' ') : ''}`;
}

function sweep(now = Date.now(), ttlMs = TTL_MS) {
  for (const [id, entry] of entries) {
    if (now - entry.receivedAt > ttlMs) entries.delete(id);
  }
}

/**
 * Simpan metadata pesan view-once yang masuk ke cache memori.
 * Mengembalikan entry jika pesan adalah view-once yang bisa diambil ulang.
 */
function rememberIncoming(m, { now = Date.now(), ttlMs = TTL_MS, maxEntries = MAX_ENTRIES } = {}) {
  if (!m) return null;
  const id = String(m.key?.id || m.id || '');
  const chat = normalizeChat(m.chat || m.key?.remoteJid || '');
  if (!id || !chat) {
    if (isViewOnceCandidate(m)) {
      console.warn(`⚠️ [RVO] view-once tidak tersimpan: id/chat kosong (${describeMessage(m)})`);
    }
    return null;
  }

  const info = extractViewOnce(m.message);
  if (!info) {
    if (isViewOnceCandidate(m)) {
      console.warn(`⚠️ [RVO] view-once diterima tapi tidak bisa diekstrak (${describeMessage(m)})`);
    }
    return null;
  }

  sweep(now, ttlMs);
  const entry = {
    id,
    chat,
    chatAliases: messageAliases(m),
    sender: String(m.sender || m.key?.participant || ''),
    fromMe: !!m.fromMe,
    receivedAt: now,
    ...info
  };
  entries.delete(id);
  entries.set(id, entry);
  while (entries.size > maxEntries) {
    entries.delete(entries.keys().next().value);
  }
  console.log(`👁️ [RVO] pesan sekali lihat tersimpan (${info.kind}, cache=${entries.size})`);
  return entry;
}

function get(id, { chat = '', chats = null, now = Date.now(), ttlMs = TTL_MS } = {}) {
  if (!id) return null;
  const key = String(id);
  const entry = entries.get(key);
  if (!entry) return null;
  if (now - entry.receivedAt > ttlMs) {
    entries.delete(key);
    return null;
  }
  if ((chat || (Array.isArray(chats) && chats.length)) && !entryMatchesChat(entry, chat, chats)) return null;
  return entry;
}

function latest(chat, { chats = null, now = Date.now(), ttlMs = TTL_MS, sender = '' } = {}) {
  const hasTarget = !!chat || (Array.isArray(chats) && chats.length > 0);
  if (!hasTarget) return null;
  const list = Array.from(entries.values());
  for (let i = list.length - 1; i >= 0; i--) {
    const entry = list[i];
    if (now - entry.receivedAt > ttlMs) continue;
    if (!entryMatchesChat(entry, chat, chats)) continue;
    if (sender && entry.sender !== sender) continue;
    return entry;
  }
  return null;
}

async function download(entry, { maxBytes = MAX_DOWNLOAD_BYTES } = {}) {
  if (!entry) throw new Error('Pesan sekali lihat tidak ditemukan.');
  if (entry.kind === 'text') return null;
  if (!entry.media || !entry.media.mediaKey) throw new Error('Media tidak tersedia untuk diunduh.');

  const stream = await downloadContentFromMessage(entry.media, entry.mediaType);
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error('Ukuran media melebihi batas RVO.');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function removeChat(chat) {
  if (!chat) return 0;
  const target = normalizeChat(chat);
  let removed = 0;
  for (const [id, entry] of entries) {
    const matches = normalizeChat(entry.chat) === target ||
      (entry.chatAliases || []).some(alias => normalizeChat(alias) === target);
    if (matches) {
      entries.delete(id);
      removed++;
    }
  }
  return removed;
}

function reset() {
  entries.clear();
  debugSessions.clear();
}

function size() {
  return entries.size;
}

module.exports = {
  TTL_MS,
  MAX_ENTRIES,
  MAX_DOWNLOAD_BYTES,
  extractViewOnce,
  isViewOnceCandidate,
  describeMessage,
  enableDebug,
  isDebugEnabled,
  messageAliases,
  rememberIncoming,
  get,
  latest,
  download,
  removeChat,
  reset,
  size
};
