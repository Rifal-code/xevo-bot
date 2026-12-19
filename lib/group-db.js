'use strict';

const fs = require('fs');
const path = require('path');

// Group settings must survive restarts/redeploys. `data/` lives in the
// container filesystem (wiped on every deploy); only `/app/auth` is on the
// persistent volume, so keep the group DB there. GROUP_DB_PATH is an override
// for tests/ops.
const AUTH_ROOT = path.join(__dirname, '..', 'auth');
const LEGACY_DB_PATH = path.join(__dirname, '..', 'data', 'groups.json');
const DB_PATH = process.env.GROUP_DB_PATH || path.join(AUTH_ROOT, 'groups.json');

function migrateLegacyDb() {
  try {
    if (DB_PATH === LEGACY_DB_PATH) return;
    if (fs.existsSync(DB_PATH) || !fs.existsSync(LEGACY_DB_PATH)) return;
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    fs.copyFileSync(LEGACY_DB_PATH, DB_PATH);
    console.log('📦 [GroupDB] konfigurasi grup dipindah ke volume persisten');
  } catch (err) {
    console.error('❌ Gagal migrasi groups.json:', err?.message || err);
  }
}

function readDb() {
  try {
    migrateLegacyDb();
    if (!fs.existsSync(DB_PATH)) {
      fs.writeFileSync(DB_PATH, '{}', 'utf8');
      return {};
    }
    const data = fs.readFileSync(DB_PATH, 'utf8');
    return JSON.parse(data || '{}');
  } catch (err) {
    console.error('❌ Gagal membaca groups.json:', err);
    return {};
  }
}

function writeDb(data) {
  try {
    const dir = path.dirname(DB_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(DB_PATH, JSON.stringify(data, null, 2), 'utf8');
  } catch (err) {
    console.error('❌ Gagal menulis groups.json:', err);
  }
}

function getGroupConfig(groupId) {
  if (!groupId) return {};
  const db = readDb();
  return db[groupId] || {};
}

function setGroupConfig(groupId, updates) {
  if (!groupId) return {};
  const db = readDb();
  const current = db[groupId] || {};
  db[groupId] = {
    ...current,
    ...updates,
    updatedAt: Date.now()
  };
  writeDb(db);
  return db[groupId];
}

function isAntilinkEnabled(groupId) {
  if (!groupId) return false;
  const cfg = getGroupConfig(groupId);
  return !!cfg.antilink;
}

/**
 * When enabled, only group admins, the bot owner and the bot account itself
 * may use bot commands in that group.
 */
function isMemberLockEnabled(groupId) {
  if (!groupId) return false;
  const cfg = getGroupConfig(groupId);
  return !!cfg.memberLock;
}

const MAX_STRIKES = 3;

function getStrike(groupId, memberKey) {
  if (!groupId || !memberKey) return null;
  const strikes = getGroupConfig(groupId).strikes;
  return strikes && strikes[memberKey] ? strikes[memberKey] : null;
}

function addStrike(groupId, memberKey, reason = '', now = Date.now()) {
  if (!groupId || !memberKey) return null;
  const db = readDb();
  const current = db[groupId] || {};
  const strikes = { ...(current.strikes || {}) };
  const previous = strikes[memberKey] || {};
  const count = Math.min(MAX_STRIKES, Number(previous.count || 0) + 1);
  const reasons = Array.isArray(previous.reasons) ? previous.reasons.slice(-4) : [];
  if (reason) {
    reasons.push({ text: String(reason).slice(0, 160), at: now });
  }
  const entry = { count, reasons, updatedAt: now };
  strikes[memberKey] = entry;
  db[groupId] = { ...current, strikes, updatedAt: now };
  writeDb(db);
  return entry;
}

function resetStrike(groupId, memberKey) {
  if (!groupId || !memberKey) return false;
  const db = readDb();
  const current = db[groupId];
  if (!current || !current.strikes || !current.strikes[memberKey]) return false;
  const strikes = { ...current.strikes };
  delete strikes[memberKey];
  db[groupId] = { ...current, strikes, updatedAt: Date.now() };
  writeDb(db);
  return true;
}

module.exports = {
  getGroupConfig,
  setGroupConfig,
  isAntilinkEnabled,
  isMemberLockEnabled,
  MAX_STRIKES,
  getStrike,
  addStrike,
  resetStrike
};
