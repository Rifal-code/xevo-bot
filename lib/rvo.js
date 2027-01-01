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
  audioMessage: { kind: 'audio', mediaType: 'audio' },
  documentMessage: { kind: 'document', mediaType: 'document' },
  stickerMessage: { kind: 'sticker', mediaType: 'sticker' }
});

const MEDIA_FIELDS = ['mediaKey', 'directPath', 'url'];

/** @type {Map<string, object>} */
const entries = new Map();

function unwrapMessage(rawMsg) {
  let msg = rawMsg && typeof rawMsg === 'object' ? rawMsg : null;
  let wrappedViewOnce = false;
  for (let i = 0; i < 5 && msg; i++) {
    let next = null;
    if (msg.ephemeralMessage?.message) next = msg.ephemeralMessage.message;
    else if (msg.documentWithCaptionMessage?.message) next = msg.documentWithCaptionMessage.message;
    else if (msg.viewOnceMessage?.message) next = msg.viewOnceMessage.message;
    else if (msg.viewOnceMessageV2?.message) next = msg.viewOnceMessageV2.message;
    else if (msg.viewOnceMessageV2Extension?.message) next = msg.viewOnceMessageV2Extension.message;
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
  const chat = String(m.chat || m.key?.remoteJid || '');
  if (!id || !chat) return null;

  const info = extractViewOnce(m.message);
  if (!info) return null;

  sweep(now, ttlMs);
  const entry = {
    id,
    chat,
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
  return entry;
}

function get(id, { chat = '', now = Date.now(), ttlMs = TTL_MS } = {}) {
  if (!id) return null;
  const key = String(id);
  const entry = entries.get(key);
  if (!entry) return null;
  if (now - entry.receivedAt > ttlMs) {
    entries.delete(key);
    return null;
  }
  if (chat && entry.chat !== chat) return null;
  return entry;
}

function latest(chat, { now = Date.now(), ttlMs = TTL_MS, sender = '' } = {}) {
  if (!chat) return null;
  const list = Array.from(entries.values());
  for (let i = list.length - 1; i >= 0; i--) {
    const entry = list[i];
    if (now - entry.receivedAt > ttlMs) continue;
    if (entry.chat !== chat) continue;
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
  let removed = 0;
  for (const [id, entry] of entries) {
    if (entry.chat === chat) {
      entries.delete(id);
      removed++;
    }
  }
  return removed;
}

function reset() {
  entries.clear();
}

function size() {
  return entries.size;
}

module.exports = {
  TTL_MS,
  MAX_ENTRIES,
  MAX_DOWNLOAD_BYTES,
  extractViewOnce,
  rememberIncoming,
  get,
  latest,
  download,
  removeChat,
  reset,
  size
};
