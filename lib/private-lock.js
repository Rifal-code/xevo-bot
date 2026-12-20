'use strict';

/*
  Private-chat lock (`.pclock`).

  Selama sebuah chat pribadi dikunci, bot tidak membalas pesan apa pun dari
  kontak itu. Kunci disimpan per kontak (nomor telepon dan/atau LID) di volume
  persisten, jadi tetap berlaku setelah restart/redeploy.

  Berbeda dari `.botlock` (per grup, diatur admin grup), kunci ini diatur oleh
  owner bot / akun bot sendiri.
*/

const fs = require('fs');
const path = require('path');
const { jidNumber } = require('./group-admin.js');
const lidMap = require('./lid-map.js');

const AUTH_ROOT = path.join(__dirname, '..', 'auth');
const STORE_PATH = process.env.PRIVATE_LOCK_PATH || path.join(AUTH_ROOT, 'private-lock.json');

function emptyStore() {
  return { global: false, contacts: {}, updatedAt: 0 };
}

function readStore() {
  try {
    if (!fs.existsSync(STORE_PATH)) return emptyStore();
    const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8') || '{}');
    const contacts = parsed && typeof parsed.contacts === 'object' && parsed.contacts
      ? parsed.contacts
      : {};
    return {
      global: !!(parsed && parsed.global),
      contacts,
      updatedAt: Number(parsed && parsed.updatedAt) || 0
    };
  } catch (err) {
    console.error('❌ Gagal membaca private-lock.json:', err?.message || err);
    return emptyStore();
  }
}

function writeStore(store) {
  try {
    const dir = path.dirname(STORE_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const data = {
      global: !!store.global,
      contacts: store.contacts || {},
      updatedAt: Date.now()
    };
    fs.writeFileSync(STORE_PATH, JSON.stringify(data, null, 2), 'utf8');
    return data;
  } catch (err) {
    console.error('❌ Gagal menulis private-lock.json:', err?.message || err);
    return null;
  }
}

/** Tambahkan namespace alternatif (LID <-> PN) untuk tiap JID yang sudah dikenal. */
function expandJids(jids) {
  const out = [];
  const seen = new Set();
  const push = (jid) => {
    if (typeof jid !== 'string' || !jid || seen.has(jid)) return;
    seen.add(jid);
    out.push(jid);
  };
  for (const jid of jids || []) {
    push(jid);
    const alt = lidMap.alternateJid(jid);
    if (alt) push(alt.jid);
  }
  return out;
}

/** Identitas kontak ({ pn, lid }) dari sekumpulan JID. */
function identitiesForJids(jids) {
  const ids = { pn: '', lid: '' };
  for (const jid of expandJids(jids)) {
    const number = jidNumber(jid);
    if (!number) continue;
    const kind = lidMap.jidKind(jid);
    if (kind === 'pn' && !ids.pn) ids.pn = number;
    if (kind === 'lid' && !ids.lid) ids.lid = number;
  }
  return ids;
}

/** Identitas kontak dari sebuah pesan chat pribadi. */
function identitiesForMessage(m) {
  const key = m?.key || {};
  const jids = [m?.chat, key.remoteJidAlt];
  if (!m?.fromMe) {
    // Pada pesan fromMe, m.sender adalah akun bot sendiri, bukan kontak.
    jids.push(key.senderPn, key.senderLid, key.participantPn, key.participantLid);
    if (m?.sender && m.sender !== m.chat) jids.push(m.sender);
  }
  return identitiesForJids(jids);
}

function isPrivateChat(m) {
  if (!m || m.isGroup) return false;
  const kind = lidMap.jidKind(m.chat);
  return kind === 'pn' || kind === 'lid';
}

function matchesEntry(entry, ids) {
  if (!entry) return false;
  return (!!ids.pn && entry.pn === ids.pn) || (!!ids.lid && entry.lid === ids.lid);
}

function findEntry(store, ids) {
  for (const [key, entry] of Object.entries(store.contacts || {})) {
    if (matchesEntry(entry, ids)) return { key, entry };
  }
  return null;
}

/** Apakah chat pribadi ini terkunci (mode global atau kontak terkunci). */
function isLocked(m) {
  if (!isPrivateChat(m)) return false;
  const store = readStore();
  if (store.global) return true;
  return !!findEntry(store, identitiesForMessage(m));
}

/** Status kunci per kontak saja (tanpa memperhitungkan mode global). */
function isContactLocked(m) {
  if (!isPrivateChat(m)) return false;
  return !!findEntry(readStore(), identitiesForMessage(m));
}

function isGlobal() {
  return readStore().global;
}

function setGlobal(enabled) {
  const store = readStore();
  store.global = !!enabled;
  writeStore(store);
  return store.global;
}

/** Kunci kontak berdasarkan identitas { pn, lid }. */
function lockIdentities(ids) {
  if (!ids || (!ids.pn && !ids.lid)) return null;
  const store = readStore();
  const existing = findEntry(store, ids);
  const key = (existing && existing.key) || ids.pn || ids.lid;
  const current = (existing && existing.entry) || {};
  store.contacts[key] = {
    pn: ids.pn || current.pn || '',
    lid: ids.lid || current.lid || '',
    at: Date.now()
  };
  writeStore(store);
  return { key, ...store.contacts[key] };
}

/** Buka kunci kontak. Mengembalikan true jika ada entri yang dihapus. */
function unlockIdentities(ids) {
  if (!ids || (!ids.pn && !ids.lid)) return false;
  const store = readStore();
  let removed = false;
  for (const [key, entry] of Object.entries(store.contacts || {})) {
    if (matchesEntry(entry, ids)) {
      delete store.contacts[key];
      removed = true;
    }
  }
  if (removed) writeStore(store);
  return removed;
}

function listContacts() {
  const store = readStore();
  return Object.values(store.contacts || {})
    .filter(entry => entry && (entry.pn || entry.lid))
    .sort((a, b) => Number(b.at || 0) - Number(a.at || 0));
}

module.exports = {
  STORE_PATH,
  isPrivateChat,
  isLocked,
  isContactLocked,
  isGlobal,
  setGlobal,
  identitiesForJids,
  identitiesForMessage,
  lockIdentities,
  unlockIdentities,
  listContacts
};
