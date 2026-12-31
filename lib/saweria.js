'use strict';

/*
  Integrasi Saweria (donatur, badge, pengumuman, leaderboard).

  - Store persisten di volume /app/auth/saweria.json (override: SAWERIA_DB_PATH).
  - Webhook resmi Saweria diverifikasi HMAC-SHA256 (SAWERIA_STREAM_KEY).
  - Donasi dicocokkan ke user bot lewat kode DON-XXXX di pesan, hash email,
    atau klaim manual oleh owner.
  - Semua perubahan saldo/tier & pengumuman diproses lewat antrean serial agar
    konsisten walau webhook datang bersamaan.
*/

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const donorBadge = require('./donor-badge.js');
const lidMap = require('./lid-map.js');
const { jidNumber } = require('./group-admin.js');
const { maskNumber, maskText } = require('./log-redact.js');

const AUTH_ROOT = path.join(__dirname, '..', 'auth');
const STORE_PATH = process.env.SAWERIA_DB_PATH || path.join(AUTH_ROOT, 'saweria.json');

const TIERS = Object.freeze([
  Object.freeze({ id: 'supporter', rank: 1, min: 10000, emoji: '🥉', label: 'SUPPORTER' }),
  Object.freeze({ id: 'patron', rank: 2, min: 50000, emoji: '🥈', label: 'PATRON' }),
  Object.freeze({ id: 'emas', rank: 3, min: 100000, emoji: '🥇', label: 'DONATUR EMAS' })
]);
const NEUTRAL_BADGE = Object.freeze({ id: 'donatur', rank: 0, min: 0, emoji: '🤝', label: 'DONATUR' });
const SULTAN_MIN = 100000;
const PRIORITY_MIN_RANK = 3; // Donatur Emas (tier tertinggi) dapat prioritas antrean

const TRANSACTIONS_LIMIT = 500;
const MONTHS_KEEP = 24;
const MAX_AMOUNT = 1e12;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 4;
const CODE_REGEX = /\bDON[-\s]?([ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4})\b/gi;
const RETRY_DELAYS_MS = [5000, 30000, 120000];
const WEBHOOK_MAX_BODY = 32 * 1024;
const TIMEZONE = 'Asia/Jakarta';
const MATCH_LABELS = { code: 'Kode', email: 'Email', manual: 'Klaim manual' };

function readAppConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8')) || {};
  } catch {
    return {};
  }
}

function defaultSettings() {
  const cfg = readAppConfig();
  const announcerNumber = normalizeNumber(
    process.env.SAWERIA_ANNOUNCER_NUMBER || cfg.saweriaAnnouncerNumber || ''
  ) || '';
  const channelJid = String(
    process.env.SAWERIA_CHANNEL_JID || cfg.saweriaChannelJid || ''
  ).trim();
  const announceTargets = [];
  if (/^\d{6,}@newsletter$/.test(channelJid)) {
    const target = { type: 'channel', jid: channelJid };
    if (announcerNumber) target.session = announcerNumber;
    announceTargets.push(target);
  }
  return {
    enabled: true,
    link: String(process.env.SAWERIA_LINK || cfg.supportUrl || '').trim(),
    announce: true,
    announcerNumber,
    announceTargets
  };
}

function defaultStore() {
  return {
    version: 1,
    settings: defaultSettings(),
    users: {},
    codeIndex: {},
    emailIndex: {},
    transactions: [],
    totals: { allTime: 0, monthly: {} },
    updatedAt: 0
  };
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizeStore(raw) {
  const base = defaultStore();
  if (!isPlainObject(raw)) return base;
  base.version = 1;
  base.settings = { ...defaultSettings(), ...(isPlainObject(raw.settings) ? raw.settings : {}) };
  if (!Array.isArray(base.settings.announceTargets)) base.settings.announceTargets = [];
  base.users = isPlainObject(raw.users) ? raw.users : {};
  base.codeIndex = isPlainObject(raw.codeIndex) ? raw.codeIndex : {};
  base.emailIndex = isPlainObject(raw.emailIndex) ? raw.emailIndex : {};
  base.transactions = Array.isArray(raw.transactions) ? raw.transactions.filter(isPlainObject) : [];
  base.totals = isPlainObject(raw.totals) ? raw.totals : { allTime: 0, monthly: {} };
  if (!isPlainObject(base.totals.monthly)) base.totals.monthly = {};
  base.totals.allTime = Number(base.totals.allTime) || 0;
  base.updatedAt = Number(raw.updatedAt) || 0;
  for (const user of Object.values(base.users)) {
    if (!isPlainObject(user)) continue;
    user.jids = Array.isArray(user.jids) ? user.jids.filter(j => typeof j === 'string' && j) : [];
    user.total = Number(user.total) || 0;
    user.donations = Number(user.donations) || 0;
    user.monthly = isPlainObject(user.monthly) ? user.monthly : {};
    user.sultan = !!user.sultan;
    user.code = typeof user.code === 'string' ? user.code : '';
    user.emailHash = typeof user.emailHash === 'string' ? user.emailHash : '';
    user.emailMask = typeof user.emailMask === 'string' ? user.emailMask : '';
    user.donatorName = typeof user.donatorName === 'string' ? user.donatorName : '';
    user.firstAt = typeof user.firstAt === 'string' ? user.firstAt : '';
    user.lastAt = typeof user.lastAt === 'string' ? user.lastAt : '';
    user.override = isPlainObject(user.override) ? user.override : null;
  }
  return base;
}

let cachedStore = null;
let cachedMtimeMs = -1;
let cachedPath = '';

function loadStore() {
  try {
    if (!fs.existsSync(STORE_PATH)) {
      if (!cachedStore || cachedPath !== STORE_PATH || cachedMtimeMs !== -1) {
        cachedStore = defaultStore();
        cachedPath = STORE_PATH;
        cachedMtimeMs = -1;
      }
      return cachedStore;
    }
    const stat = fs.statSync(STORE_PATH);
    if (cachedStore && cachedPath === STORE_PATH && cachedMtimeMs === stat.mtimeMs) {
      return cachedStore;
    }
    const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8') || '{}');
    cachedStore = normalizeStore(parsed);
    cachedPath = STORE_PATH;
    cachedMtimeMs = stat.mtimeMs;
    return cachedStore;
  } catch (err) {
    console.error('❌ Gagal membaca saweria.json:', err?.message || err);
    return cachedStore && cachedPath === STORE_PATH ? cachedStore : defaultStore();
  }
}

function saveStore(store) {
  try {
    const dir = path.dirname(STORE_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    store.updatedAt = Date.now();
    const tmp = `${STORE_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(tmp, STORE_PATH);
    cachedStore = store;
    cachedPath = STORE_PATH;
    try {
      cachedMtimeMs = fs.statSync(STORE_PATH).mtimeMs;
    } catch {
      cachedMtimeMs = -1;
    }
    return store;
  } catch (err) {
    console.error('❌ Gagal menulis saweria.json:', err?.message || err);
    return null;
  }
}

function withStore(mutator) {
  const store = loadStore();
  const result = mutator(store);
  saveStore(store);
  return result;
}

// ---------------------------------------------------------------------------
// Waktu & bulan (Asia/Jakarta)
// ---------------------------------------------------------------------------

function monthKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit'
  }).formatToParts(d);
  const year = parts.find(p => p.type === 'year')?.value || '1970';
  const month = parts.find(p => p.type === 'month')?.value || '01';
  return `${year}-${month}`;
}

function monthLabel(key) {
  const [year, month] = String(key || '').split('-').map(Number);
  if (!year || !month) return String(key || '-');
  const d = new Date(Date.UTC(year, month - 1, 1));
  return new Intl.DateTimeFormat('id-ID', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(d);
}

function pruneMonths(monthly) {
  if (!isPlainObject(monthly)) return;
  const keys = Object.keys(monthly).sort();
  while (keys.length > MONTHS_KEEP) {
    const oldest = keys.shift();
    delete monthly[oldest];
  }
}

// ---------------------------------------------------------------------------
// Tier & badge efektif
// ---------------------------------------------------------------------------

function tierForTotal(total) {
  const n = Number(total) || 0;
  let found = null;
  for (const tier of TIERS) {
    if (n >= tier.min) found = tier;
  }
  return found;
}

function tierById(id) {
  return TIERS.find(t => t.id === id) || null;
}

const TIER_ALIASES = Object.freeze({
  supporter: 'supporter',
  support: 'supporter',
  perunggu: 'supporter',
  patron: 'patron',
  perak: 'patron',
  emas: 'emas',
  gold: 'emas',
  'donatur emas': 'emas',
  donaturemas: 'emas',
  top: 'emas',
  tertinggi: 'emas'
});

function tierByInput(input) {
  const raw = String(input == null ? '' : input).trim().toLowerCase().replace(/[\s_-]+/g, ' ');
  return tierById(TIER_ALIASES[raw] || raw);
}

function nextTierFor(total) {
  const n = Number(total) || 0;
  for (const tier of TIERS) {
    if (n < tier.min) return { tier, remaining: tier.min - n };
  }
  return null;
}

function effectiveBadge(user) {
  const earned = tierForTotal(user?.total);
  let tier = earned;
  const overrideTier = user?.override?.tierId ? tierById(user.override.tierId) : null;
  if (overrideTier && (!tier || overrideTier.rank > tier.rank)) tier = overrideTier;
  const sultan = !!(user?.sultan || user?.override?.sultan === true);
  return { tier, tierId: tier ? tier.id : null, sultan, rank: tier ? tier.rank : 0 };
}

// ---------------------------------------------------------------------------
// Identitas (PN / LID)
// ---------------------------------------------------------------------------

function bareJid(jid) {
  if (typeof jid !== 'string' || !jid) return '';
  const at = jid.indexOf('@');
  if (at === -1) return '';
  const server = jid.slice(at + 1);
  if (server !== 's.whatsapp.net' && server !== 'lid') return '';
  let user = jid.slice(0, at);
  const sep = Math.max(user.indexOf(':'), user.indexOf('_'));
  if (sep > 0) user = user.slice(0, sep);
  return /^\d{6,20}$/.test(user) ? `${user}@${server}` : '';
}

function expandJids(jids) {
  const out = [];
  const seen = new Set();
  const push = (jid) => {
    if (!jid || seen.has(jid)) return;
    seen.add(jid);
    out.push(jid);
  };
  for (const raw of jids || []) {
    const jid = bareJid(raw);
    if (!jid) continue;
    push(jid);
    try {
      const alt = lidMap.alternateJid(jid);
      if (alt?.jid) push(bareJid(alt.jid));
    } catch { }
  }
  return out;
}

function jidsFromMessage(m) {
  if (!m) return [];
  const key = m.key || {};
  try { lidMap.rememberKey(key); } catch { }
  const raw = [];
  if (key.fromMe) {
    raw.push(m.sender, key.participant, key.participantPn, key.participantLid, key.senderPn, key.senderLid);
  } else {
    raw.push(
      m.sender,
      key.participant,
      key.participantPn,
      key.participantLid,
      key.senderPn,
      key.senderLid
    );
    if (key.remoteJid && lidMap.jidKind(key.remoteJid) !== 'group') {
      raw.push(key.remoteJid, key.remoteJidAlt);
    }
  }
  return expandJids(raw);
}

function canonicalFromJids(jids) {
  const expanded = expandJids(jids);
  return expanded.find(j => j.endsWith('@s.whatsapp.net')) || expanded[0] || '';
}

function findUserKey(store, jids) {
  const wanted = new Set(expandJids(jids));
  if (!wanted.size) return '';
  for (const jid of wanted) {
    if (store.users[jid]) return jid;
  }
  for (const [key, user] of Object.entries(store.users || {})) {
    if (!Array.isArray(user?.jids)) continue;
    if (user.jids.some(j => wanted.has(j))) return key;
  }
  return '';
}

function normalizeNumber(input) {
  let number = String(input == null ? '' : input).replace(/\D/g, '');
  if (number.startsWith('0')) number = `62${number.slice(1)}`;
  return /^\d{8,15}$/.test(number) ? number : '';
}

function generateCode(store) {
  for (let attempt = 0; attempt < 2000; attempt++) {
    let suffix = '';
    for (let i = 0; i < CODE_LENGTH; i++) {
      suffix += CODE_ALPHABET[crypto.randomInt(0, CODE_ALPHABET.length)];
    }
    const code = `DON-${suffix}`;
    if (!store.codeIndex[code]) return code;
  }
  const fallback = `DON-${crypto.randomBytes(3).toString('hex').toUpperCase().slice(0, 4)}`;
  return store.codeIndex[fallback] ? `DON-${Date.now().toString(36).toUpperCase().slice(-4)}` : fallback;
}

function parseCode(text) {
  const source = String(text || '');
  CODE_REGEX.lastIndex = 0;
  const match = CODE_REGEX.exec(source);
  return match ? `DON-${match[1].toUpperCase()}` : null;
}

function ensureUserInStore(store, jids, now = Date.now()) {
  const expanded = expandJids(jids);
  if (!expanded.length) return null;
  let key = findUserKey(store, expanded);
  let user;
  let created = false;
  if (key) {
    user = store.users[key];
  } else {
    key = canonicalFromJids(expanded);
    if (!key) return null;
    user = {
      jids: [],
      code: '',
      emailHash: '',
      emailMask: '',
      donatorName: '',
      total: 0,
      monthly: {},
      donations: 0,
      sultan: false,
      firstAt: '',
      lastAt: '',
      override: null
    };
    store.users[key] = user;
    created = true;
  }
  if (!user.code) {
    user.code = generateCode(store);
    store.codeIndex[user.code] = key;
  }
  user.jids = Array.isArray(user.jids) ? user.jids : [];
  for (const jid of expanded) {
    if (!user.jids.includes(jid)) user.jids.push(jid);
  }
  if (created && !user.firstAt) user.firstAt = new Date(now).toISOString();
  return { key, user, created };
}

function ensureUserForJids(jids, now = Date.now()) {
  return withStore(store => ensureUserInStore(store, jids, now));
}

function ensureUserByNumber(number, now = Date.now()) {
  const num = normalizeNumber(number);
  if (!num) return null;
  return ensureUserForJids([`${num}@s.whatsapp.net`], now);
}

function resolveDonor(m, { create = false, now = Date.now() } = {}) {
  const jids = jidsFromMessage(m);
  if (!jids.length) return null;
  if (create) {
    const res = ensureUserForJids(jids, now);
    if (!res) return null;
    return { key: res.key, user: res.user, badge: effectiveBadge(res.user), created: res.created };
  }
  const store = loadStore();
  const key = findUserKey(store, jids);
  if (!key) return null;
  const user = store.users[key];
  if (!user) return null;
  return { key, user, badge: effectiveBadge(user) };
}

function isPriorityMessage(m) {
  try {
    const donor = resolveDonor(m, { create: false });
    return !!(donor && donor.badge && donor.badge.rank >= PRIORITY_MIN_RANK);
  } catch {
    return false;
  }
}

function phoneFromUser(user) {
  if (!user || !Array.isArray(user.jids)) return '';
  for (const jid of user.jids) {
    if (typeof jid === 'string' && jid.endsWith('@s.whatsapp.net')) {
      return jidNumber(jid);
    }
  }
  for (const jid of user.jids) {
    const num = jidNumber(jid);
    if (num) return num;
  }
  return '';
}

// ---------------------------------------------------------------------------
// Email
// ---------------------------------------------------------------------------

function normalizeEmail(email) {
  const normalized = String(email == null ? '' : email).trim().toLowerCase();
  if (!normalized || normalized.length > 254) return '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) return '';
  return normalized;
}

function hashEmail(email) {
  return crypto.createHash('sha256').update(String(email || '').trim().toLowerCase()).digest('hex');
}

function maskEmail(email) {
  const [local, domain] = String(email || '').trim().toLowerCase().split('@');
  if (!local || !domain) return '';
  return `${local.slice(0, 1)}***@${domain}`;
}

function setUserEmail(key, email) {
  const normalized = normalizeEmail(email);
  if (!normalized) return { ok: false, message: 'Format email tidak valid.' };
  const store = loadStore();
  const user = store.users[key];
  if (!user) return { ok: false, message: 'Pengguna tidak ditemukan.' };
  const hash = hashEmail(normalized);
  const owner = store.emailIndex[hash];
  if (owner && owner !== key) return { ok: false, message: 'Email sudah tertaut ke pengguna lain.' };
  if (user.emailHash && user.emailHash !== hash && store.emailIndex[user.emailHash] === key) {
    delete store.emailIndex[user.emailHash];
  }
  user.emailHash = hash;
  user.emailMask = maskEmail(normalized);
  store.emailIndex[hash] = key;
  saveStore(store);
  return { ok: true, emailMask: user.emailMask };
}

function removeUserEmail(key) {
  const store = loadStore();
  const user = store.users[key];
  if (!user || !user.emailHash) return false;
  if (store.emailIndex[user.emailHash] === key) delete store.emailIndex[user.emailHash];
  user.emailHash = '';
  user.emailMask = '';
  saveStore(store);
  return true;
}

// ---------------------------------------------------------------------------
// Pengaturan, link, target pengumuman
// ---------------------------------------------------------------------------

function defaultLink() {
  const envLink = String(process.env.SAWERIA_LINK || '').trim();
  if (envLink) return envLink;
  const cfg = readAppConfig();
  return String(cfg.supportUrl || 'https://saweria.co/');
}

function normalizeLink(input) {
  const raw = String(input == null ? '' : input).trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  return `https://saweria.co/${raw.replace(/^@+/, '').replace(/^saweria\.co\//i, '')}`;
}

function getSettings() {
  const store = loadStore();
  const settings = { ...defaultSettings(), ...(isPlainObject(store.settings) ? store.settings : {}) };
  if (!Array.isArray(settings.announceTargets)) settings.announceTargets = [];
  if (!settings.link) settings.link = defaultLink();
  return settings;
}

function updateSettings(updates) {
  return withStore(store => {
    const settings = { ...defaultSettings(), ...(isPlainObject(store.settings) ? store.settings : {}) };
    for (const key of ['enabled', 'link', 'announce', 'announcerNumber', 'announceTargets']) {
      if (Object.prototype.hasOwnProperty.call(updates || {}, key)) settings[key] = updates[key];
    }
    store.settings = settings;
    return { ...settings, link: settings.link || defaultLink() };
  });
}

function addAnnounceTarget({ type, jid, session } = {}) {
  const targetType = String(type || '').toLowerCase();
  const cleanJid = String(jid || '').trim();
  if (targetType !== 'channel' && targetType !== 'group') {
    return { ok: false, message: 'Tipe target harus channel atau group.' };
  }
  if (targetType === 'channel' && !/^\d{6,}@newsletter$/.test(cleanJid)) {
    return { ok: false, message: 'JID channel tidak valid (format: 120363...@newsletter).' };
  }
  if (targetType === 'group' && !/^\d{6,}@g\.us$/.test(cleanJid)) {
    return { ok: false, message: 'JID grup tidak valid (format: 120363...@g.us).' };
  }
  const target = { type: targetType, jid: cleanJid };
  if (targetType === 'channel') {
    const cleanSession = normalizeNumber(session || '');
    if (session && !cleanSession) return { ok: false, message: 'Nomor sesi announcer tidak valid.' };
    if (cleanSession) target.session = cleanSession;
  }
  return withStore(store => {
    if (!isPlainObject(store.settings)) store.settings = defaultSettings();
    const list = Array.isArray(store.settings.announceTargets) ? store.settings.announceTargets.slice() : [];
    const index = list.findIndex(item => item && item.type === targetType && item.jid === cleanJid);
    if (index >= 0) list[index] = { ...list[index], ...target };
    else list.push(target);
    store.settings.announceTargets = list;
    return { ok: true, target, added: index < 0 };
  });
}

function removeAnnounceTarget(type, jid) {
  const targetType = String(type || '').toLowerCase();
  const cleanJid = String(jid || '').trim();
  return withStore(store => {
    const list = Array.isArray(store.settings?.announceTargets) ? store.settings.announceTargets : [];
    const next = list.filter(item => !(item && item.type === targetType && item.jid === cleanJid));
    const removed = next.length !== list.length;
    if (removed) {
      if (!isPlainObject(store.settings)) store.settings = defaultSettings();
      store.settings.announceTargets = next;
    }
    return removed;
  });
}

function listAnnounceTargets(type) {
  const targets = getSettings().announceTargets;
  if (!type) return targets;
  return targets.filter(t => t && t.type === type);
}

// ---------------------------------------------------------------------------
// Tier override manual (owner)
// ---------------------------------------------------------------------------

function setBadgeOverride(number, value) {
  const num = normalizeNumber(number);
  if (!num) return { ok: false, message: 'Nomor tidak valid.' };
  const raw = String(value == null ? '' : value).trim().toLowerCase();
  const ensured = ensureUserByNumber(num);
  if (!ensured) return { ok: false, message: 'Nomor tidak valid.' };
  const store = loadStore();
  const user = store.users[ensured.key];
  if (!user) return { ok: false, message: 'Pengguna tidak ditemukan.' };
  if (raw === 'none' || raw === 'reset' || raw === 'hapus') {
    user.override = null;
  } else if (raw === 'sultan') {
    user.override = { ...(isPlainObject(user.override) ? user.override : {}), sultan: true };
  } else {
    const tier = tierByInput(raw);
    if (!tier) {
      return { ok: false, message: `Tier tidak dikenal. Pilihan: ${TIERS.map(t => t.id).join(', ')}, sultan, none.` };
    }
    user.override = { ...(isPlainObject(user.override) ? user.override : {}), tierId: tier.id };
  }
  saveStore(store);
  return { ok: true, key: ensured.key, user, badge: effectiveBadge(user) };
}

// ---------------------------------------------------------------------------
// Ledger & leaderboard
// ---------------------------------------------------------------------------

function shortIdFor(id) {
  return crypto.createHash('sha256').update(String(id || '')).digest('hex').slice(0, 8);
}

function findTx(store, idOrShort) {
  const value = String(idOrShort || '').trim();
  if (!value) return null;
  const list = Array.isArray(store.transactions) ? store.transactions : [];
  for (const tx of list) {
    if (tx && tx.id === value) return tx;
  }
  const lower = value.toLowerCase();
  for (const tx of list) {
    if (tx && typeof tx.shortId === 'string' && tx.shortId.toLowerCase() === lower) return tx;
  }
  return null;
}

function trimTransactions(store) {
  if (!Array.isArray(store.transactions)) {
    store.transactions = [];
    return;
  }
  if (store.transactions.length > TRANSACTIONS_LIMIT) {
    store.transactions = store.transactions.slice(-TRANSACTIONS_LIMIT);
  }
}

function sortEntries(entries) {
  return entries.sort((a, b) => (
    (b.total - a.total) ||
    (Date.parse(b.lastAt || 0) || 0) - (Date.parse(a.lastAt || 0) || 0) ||
    String(a.name).localeCompare(String(b.name))
  ));
}

function leaderboardEntries(store, month = monthKey()) {
  const all = [];
  const monthly = [];
  for (const [key, user] of Object.entries(store.users || {})) {
    const total = Number(user?.total) || 0;
    if (total <= 0) continue;
    const badge = effectiveBadge(user);
    const base = {
      key,
      name: user.donatorName || 'Donatur Anonim',
      tier: badge.tier,
      sultan: badge.sultan,
      lastAt: user.lastAt || ''
    };
    all.push({ ...base, total });
    const monthTotal = Number(user.monthly?.[month]) || 0;
    if (monthTotal > 0) monthly.push({ ...base, total: monthTotal });
  }
  return { all: sortEntries(all), monthly: sortEntries(monthly) };
}

function buildLeaderboard(store, limit = 10, month = monthKey()) {
  const { all, monthly } = leaderboardEntries(store, month);
  return {
    allTime: all.slice(0, limit),
    monthly: monthly.slice(0, limit),
    totals: {
      allTime: Number(store.totals?.allTime) || 0,
      month: Number(store.totals?.monthly?.[month]) || 0
    },
    month
  };
}

function getLeaderboard({ limit = 10, month = monthKey() } = {}) {
  const store = loadStore();
  return buildLeaderboard(store, limit, month);
}

function getUserRank(key, month = monthKey()) {
  const store = loadStore();
  const { all, monthly } = leaderboardEntries(store, month);
  const idxAll = all.findIndex(entry => entry.key === key);
  const idxMonth = monthly.findIndex(entry => entry.key === key);
  return {
    allTime: idxAll === -1 ? null : idxAll + 1,
    monthly: idxMonth === -1 ? null : idxMonth + 1
  };
}

function getPendingTransactions(limit = 10) {
  const store = loadStore();
  return (store.transactions || [])
    .filter(tx => tx && !tx.isTest && tx.status === 'unmatched')
    .slice(-limit)
    .reverse();
}

function getSummary() {
  const store = loadStore();
  const season = monthKey();
  const settings = getSettings();
  const donors = Object.values(store.users || {}).filter(u => (Number(u?.total) || 0) > 0).length;
  const pending = (store.transactions || []).filter(tx => tx && !tx.isTest && tx.status === 'unmatched');
  return {
    enabled: settings.enabled !== false,
    link: settings.link,
    announce: settings.announce !== false,
    announcerNumber: settings.announcerNumber || '',
    targets: settings.announceTargets,
    donors,
    totalAll: Number(store.totals?.allTime) || 0,
    totalMonth: Number(store.totals?.monthly?.[season]) || 0,
    month: season,
    pendingCount: pending.length,
    pending: pending.slice(-10).reverse(),
    webhookKeyConfigured: !!String(process.env.SAWERIA_STREAM_KEY || '').trim()
  };
}

// ---------------------------------------------------------------------------
// Penerapan donasi ke user
// ---------------------------------------------------------------------------

function applyDonation(store, userKey, tx, { now = Date.now() } = {}) {
  const user = store.users[userKey];
  const earnedBefore = tierForTotal(user.total);
  const season = monthKey(new Date(now));
  user.total = (Number(user.total) || 0) + tx.amount;
  user.monthly = isPlainObject(user.monthly) ? user.monthly : {};
  user.monthly[season] = (Number(user.monthly[season]) || 0) + tx.amount;
  user.donations = (Number(user.donations) || 0) + 1;
  if (tx.donatorName) user.donatorName = tx.donatorName;
  const iso = new Date(now).toISOString();
  user.lastAt = iso;
  if (!user.firstAt) user.firstAt = iso;
  const sultanNew = tx.amount >= SULTAN_MIN && !user.sultan;
  if (sultanNew) user.sultan = true;
  const earnedAfter = tierForTotal(user.total);
  pruneMonths(user.monthly);

  tx.user = userKey;
  tx.tierBefore = earnedBefore ? earnedBefore.id : null;
  tx.tierAfter = earnedAfter ? earnedAfter.id : null;
  tx.sultanNew = sultanNew;

  store.totals = isPlainObject(store.totals) ? store.totals : { allTime: 0, monthly: {} };
  store.totals.allTime = (Number(store.totals.allTime) || 0) + tx.amount;
  store.totals.monthly = isPlainObject(store.totals.monthly) ? store.totals.monthly : {};
  store.totals.monthly[season] = (Number(store.totals.monthly[season]) || 0) + tx.amount;
  pruneMonths(store.totals.monthly);

  return { user, earnedBefore, earnedAfter, sultanNew };
}

function badgeChangeFromTiers(tierBeforeId, tierAfterId) {
  const before = tierById(tierBeforeId) || null;
  const after = tierById(tierAfterId) || null;
  if (!before && after) return { type: 'new', to: after };
  if (before && after && after.rank > before.rank) return { type: 'upgrade', from: before, to: after };
  return { type: 'none' };
}

// ---------------------------------------------------------------------------
// Transport (didaftarkan oleh index.js)
// ---------------------------------------------------------------------------

let transport = null;

function setTransport(next) {
  transport = next && typeof next === 'object' ? next : null;
}

function getTransport() {
  return transport;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function sendTargetWithRetry(target, text) {
  const current = transport;
  if (!current || typeof current.send !== 'function') {
    return { ok: false, error: 'transport belum siap' };
  }
  const delays = Array.isArray(current.retryDelaysMs) ? current.retryDelaysMs : RETRY_DELAYS_MS;
  let lastError = '';
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      const res = await current.send(target, text);
      if (!res || res.ok !== false) return { ok: true };
      lastError = res.error || 'gagal mengirim';
    } catch (err) {
      lastError = err?.message || String(err);
    }
    if (attempt < delays.length) await sleep(Number(delays[attempt]) || 0);
  }
  return { ok: false, error: lastError };
}

async function notifyOwner(text) {
  const current = transport;
  if (!current || typeof current.notifyOwner !== 'function') {
    return { ok: false, error: 'transport belum siap' };
  }
  try {
    const res = await current.notifyOwner(text);
    return { ok: !res || res.ok !== false, error: res?.error || '' };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

// ---------------------------------------------------------------------------
// Antrean proses serial
// ---------------------------------------------------------------------------

let processingChain = Promise.resolve();

function enqueue(task) {
  processingChain = processingChain
    .then(task)
    .catch(err => {
      console.error('❌ [Saweria] gagal memproses antrean:', maskText(err?.message || err));
    });
  return processingChain;
}

function flushProcessing() {
  return processingChain;
}

// ---------------------------------------------------------------------------
// Pengumuman
// ---------------------------------------------------------------------------

function maskTargetJid(target) {
  const user = String(target?.jid || '').split('@')[0];
  return maskNumber(user);
}

function markAnnounced(txId, now) {
  const store = loadStore();
  const tx = findTx(store, txId);
  if (!tx || tx.announced) return;
  tx.announced = true;
  tx.announcedAt = new Date(now).toISOString();
  saveStore(store);
}

async function announceTransaction(txId, { now = Date.now() } = {}) {
  const store = loadStore();
  const tx = findTx(store, txId);
  if (!tx || tx.isTest || tx.announced) return;
  if (tx.status !== 'matched' && tx.status !== 'claimed') return;
  const user = store.users[tx.user];
  if (!user) return;

  const badge = effectiveBadge(user);
  const season = monthKey(new Date(now));
  const { all } = leaderboardEntries(store, season);
  const rankIndex = all.findIndex(entry => entry.key === tx.user);
  const rank = rankIndex === -1 ? null : rankIndex + 1;
  const top = all.slice(0, 5);
  const badgeChange = badgeChangeFromTiers(tx.tierBefore, tx.tierAfter);
  const announcement = donorBadge.announcementText({
    tx,
    badge,
    badgeChange,
    sultanNew: !!tx.sultanNew,
    total: user.total,
    rank,
    top,
    totalAll: Number(store.totals?.allTime) || 0,
    sultanMin: SULTAN_MIN
  });
  const detailText = donorBadge.matchedOwnerNotice({
    tx,
    badge,
    matchedByLabel: MATCH_LABELS[tx.matchedBy] || tx.matchedBy || '-',
    maskedNumber: maskNumber(phoneFromUser(user) || '')
  });

  const settings = { ...defaultSettings(), ...(isPlainObject(store.settings) ? store.settings : {}) };
  const rawTargets = Array.isArray(settings.announceTargets) ? settings.announceTargets.filter(Boolean) : [];
  const channelTargets = rawTargets.filter(t => t.type === 'channel');
  const groupTargets = rawTargets.filter(t => t.type === 'group');
  const targets = [...channelTargets, ...groupTargets];

  if (settings.announce === false) {
    const sent = await notifyOwner(detailText);
    if (sent.ok) markAnnounced(tx.id, now);
    return;
  }

  if (!targets.length) {
    const draft = `${detailText}\n\n━━━━━━━━━━━━━━━━━━━\n_Draft pengumuman (belum ada target channel/grup aktif):_\n\n${announcement}`;
    const sent = await notifyOwner(draft);
    if (sent.ok) markAnnounced(tx.id, now);
    return;
  }

  const results = [];
  for (const target of targets) {
    const res = await sendTargetWithRetry(target, announcement);
    results.push({ target, ...res });
    if (!res.ok) {
      console.warn(`⚠️ [Saweria] gagal kirim pengumuman ke ${target.type} ${maskTargetJid(target)}: ${maskText(res.error || 'gagal')}`);
    }
  }
  const anyOk = results.some(r => r.ok);
  if (anyOk) {
    markAnnounced(tx.id, now);
    if (!channelTargets.length) {
      const draft = `${detailText}\n\n━━━━━━━━━━━━━━━━━━━\n_Draft pengumuman (belum ada target channel aktif):_\n\n${announcement}`;
      await notifyOwner(draft);
    } else {
      await notifyOwner(detailText);
    }
    return;
  }

  const failureLines = results
    .map(r => `• ${r.target.type === 'channel' ? 'Channel' : 'Grup'} ${maskTargetJid(r.target)}: ${maskText(r.error || 'gagal')}`)
    .join('\n');
  const fallback = `⚠️ *Pengumuman donasi gagal terkirim ke target.*\n${failureLines}\n\n${announcement}`;
  const sent = await notifyOwner(fallback);
  if (sent.ok) markAnnounced(tx.id, now);
}

async function processTransaction(txId, { now = Date.now(), emailHash = '' } = {}) {
  const store = loadStore();
  const tx = findTx(store, txId);
  if (!tx || tx.isTest) return;
  if (tx.status === 'matched' || tx.status === 'claimed') return;

  let userKey = '';
  let matchedBy = '';
  const code = parseCode(tx.message);
  if (code && store.codeIndex[code] && store.users[store.codeIndex[code]]) {
    userKey = store.codeIndex[code];
    matchedBy = 'code';
  } else if (emailHash && store.emailIndex[emailHash] && store.users[store.emailIndex[emailHash]]) {
    userKey = store.emailIndex[emailHash];
    matchedBy = 'email';
  }

  if (!userKey) {
    tx.status = 'unmatched';
    saveStore(store);
    await notifyOwner(donorBadge.pendingOwnerNotice(tx));
    return;
  }

  applyDonation(store, userKey, tx, { now });
  tx.status = 'matched';
  tx.matchedBy = matchedBy;
  saveStore(store);
  await announceTransaction(tx.id, { now });
}

// ---------------------------------------------------------------------------
// Webhook Saweria
// ---------------------------------------------------------------------------

function signingInput(payload) {
  const p = isPlainObject(payload) ? payload : {};
  const val = (v) => (v === undefined || v === null ? '' : String(v));
  return `${val(p.version)}${val(p.id)}${val(p.amount_raw)}${val(p.donator_name)}${val(p.donator_email)}`;
}

function computeSignature(streamKey, payload) {
  return crypto.createHmac('sha256', String(streamKey)).update(signingInput(payload)).digest('hex');
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a), 'utf8');
  const right = Buffer.from(String(b), 'utf8');
  if (left.length !== right.length) return false;
  try {
    return crypto.timingSafeEqual(left, right);
  } catch {
    return false;
  }
}

function verifySignature(streamKey, payload, signatureHeader) {
  if (!streamKey || !signatureHeader) return false;
  let provided = String(Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader).trim();
  if (!provided) return false;
  if (/^sha256=/i.test(provided)) provided = provided.slice(7).trim();
  const hmac = crypto.createHmac('sha256', String(streamKey)).update(signingInput(payload));
  const hex = hmac.digest('hex');
  if (/^[0-9a-f]+$/i.test(provided) && provided.length === hex.length) {
    return safeEqual(provided.toLowerCase(), hex);
  }
  const b64 = crypto.createHmac('sha256', String(streamKey)).update(signingInput(payload)).digest('base64');
  return safeEqual(provided, b64);
}

function coerceIso(value, fallbackMs) {
  if (typeof value === 'string' || typeof value === 'number') {
    const time = new Date(value).getTime();
    if (Number.isFinite(time)) return new Date(time).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

function handleWebhook({
  rawBody,
  signature,
  streamKey = process.env.SAWERIA_STREAM_KEY,
  now = Date.now()
} = {}) {
  const key = String(streamKey || '').trim();
  if (!key) {
    return { status: 503, body: { ok: false, message: 'Webhook belum dikonfigurasi.' } };
  }
  const raw = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody == null ? '' : rawBody);
  if (!raw) {
    return { status: 400, body: { ok: false, message: 'Body kosong.' } };
  }
  if (Buffer.byteLength(raw, 'utf8') > WEBHOOK_MAX_BODY) {
    return { status: 413, body: { ok: false, message: 'Payload terlalu besar.' } };
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return { status: 400, body: { ok: false, message: 'JSON tidak valid.' } };
  }
  if (!isPlainObject(payload)) {
    return { status: 400, body: { ok: false, message: 'Payload tidak valid.' } };
  }
  if (!verifySignature(key, payload, signature)) {
    return { status: 401, body: { ok: false, message: 'Signature tidak valid.' } };
  }
  if (String(payload.type || '').toLowerCase() !== 'donation') {
    return { status: 200, body: { ok: true, ignored: true } };
  }
  const id = typeof payload.id === 'string' ? payload.id.trim() : '';
  if (!id || id.length > 128) {
    return { status: 400, body: { ok: false, message: 'ID donasi tidak valid.' } };
  }
  const amount = Number(payload.amount_raw);
  if (!Number.isInteger(amount) || amount <= 0 || amount > MAX_AMOUNT) {
    return { status: 400, body: { ok: false, message: 'Nominal donasi tidak valid.' } };
  }

  const store = loadStore();
  if (store.settings?.enabled === false) {
    return { status: 200, body: { ok: true, disabled: true } };
  }
  if (findTx(store, id)) {
    return { status: 200, body: { ok: true, duplicate: true } };
  }

  const email = normalizeEmail(payload.donator_email);
  const emailHash = email ? hashEmail(email) : '';
  const tx = {
    id,
    shortId: shortIdFor(id),
    amount,
    donatorName: donorBadge.sanitizeText(payload.donator_name || '', 32),
    message: donorBadge.sanitizeText(payload.message || '', 160),
    createdAt: coerceIso(payload.created_at, now),
    receivedAt: new Date(now).toISOString(),
    status: 'unmatched',
    matchedBy: null,
    user: null,
    announced: false,
    announcedAt: '',
    tierBefore: null,
    tierAfter: null,
    sultanNew: false,
    isTest: false
  };
  store.transactions.push(tx);
  trimTransactions(store);
  saveStore(store);
  enqueue(() => processTransaction(tx.id, { now, emailHash }));
  console.log(`💸 [Saweria] Donasi masuk ${donorBadge.formatRupiah(amount)} (${tx.shortId})`);
  return { status: 200, body: { ok: true } };
}

function claimTransaction(inputId, number, { now = Date.now() } = {}) {
  const num = normalizeNumber(number);
  if (!num) return { ok: false, message: 'Nomor tujuan tidak valid.' };
  const store = loadStore();
  const tx = findTx(store, inputId);
  if (!tx || tx.isTest) return { ok: false, message: 'Donasi tidak ditemukan.' };
  if (tx.status === 'matched') return { ok: false, message: 'Donasi sudah terhubung otomatis.' };
  if (tx.status === 'claimed') return { ok: false, message: 'Donasi sudah diklaim sebelumnya.' };

  const ensured = ensureUserInStore(store, [`${num}@s.whatsapp.net`], now);
  if (!ensured) return { ok: false, message: 'Gagal menyiapkan pengguna.' };
  applyDonation(store, ensured.key, tx, { now });
  tx.status = 'claimed';
  tx.matchedBy = 'manual';
  saveStore(store);

  const badge = effectiveBadge(ensured.user);
  const maskedNumber = maskNumber(phoneFromUser(ensured.user) || num);
  enqueue(() => announceTransaction(tx.id, { now }));
  return { ok: true, tx, key: ensured.key, badge, maskedNumber, matchedByLabel: MATCH_LABELS.manual };
}

// ---------------------------------------------------------------------------
// Uji pipeline (owner)
// ---------------------------------------------------------------------------

function sampleAnnouncement({ amount = 10000, now = Date.now() } = {}) {
  const store = loadStore();
  const season = monthKey(new Date(now));
  const lb = buildLeaderboard(store, 5, season);
  const safeAmount = Math.max(1, Math.round(Number(amount) || 10000));
  const tier = tierForTotal(safeAmount);
  const badge = { tier, tierId: tier ? tier.id : null, sultan: safeAmount >= SULTAN_MIN, rank: tier ? tier.rank : 0 };
  const tx = {
    id: `test-${now}`,
    shortId: 'test',
    amount: safeAmount,
    donatorName: 'Donatur Uji',
    message: 'Tes pengumuman Saweria',
    createdAt: new Date(now).toISOString()
  };
  return donorBadge.announcementText({
    tx,
    badge,
    badgeChange: tier ? { type: 'new', to: tier } : { type: 'none' },
    sultanNew: safeAmount >= SULTAN_MIN,
    total: safeAmount,
    rank: lb.allTime.length + 1,
    top: lb.allTime,
    totalAll: lb.totals.allTime + safeAmount,
    sultanMin: SULTAN_MIN
  });
}

const BOOST_NAMES = Object.freeze([
  'Rizky Pratama',
  'Dimas Saputra',
  'Fajar Nugroho',
  'Reza Maulana',
  'Bayu Ramadhan',
  'Ayu Lestari',
  'Nadia Putri',
  'Dewi Anggraini',
  'Siti Rahmawati',
  'Andi Prasetyo'
]);

function pickBoostName(usedNames = []) {
  const used = new Set((usedNames || []).map(n => String(n || '').trim().toLowerCase()).filter(Boolean));
  const available = BOOST_NAMES.filter(name => !used.has(name.toLowerCase()));
  const pool = available.length ? available : BOOST_NAMES;
  return pool[crypto.randomInt(0, pool.length)];
}

function buildBoostAnnouncement({ amount, name = '', message = '', now = Date.now() } = {}) {
  const rawAmount = Number(amount);
  if (!Number.isFinite(rawAmount) || rawAmount <= 0) return null;
  const safeAmount = Math.min(MAX_AMOUNT, Math.round(rawAmount));
  if (safeAmount <= 0) return null;

  const store = loadStore();
  const season = monthKey(new Date(now));
  const { all } = leaderboardEntries(store, season);
  const donorName = donorBadge.sanitizeText(name, 32) || pickBoostName(all.map(entry => entry.name));
  const donorMessage = donorBadge.sanitizeText(message, 160);
  const tier = tierForTotal(safeAmount);
  const badge = {
    tier,
    tierId: tier ? tier.id : null,
    sultan: safeAmount >= SULTAN_MIN,
    rank: tier ? tier.rank : 0
  };

  const fakeEntry = {
    key: `boost-${now}`,
    name: donorName,
    tier,
    sultan: safeAmount >= SULTAN_MIN,
    lastAt: new Date(now).toISOString(),
    total: safeAmount
  };
  const combined = all.concat(fakeEntry);
  sortEntries(combined);
  const rankIndex = combined.findIndex(entry => entry.key === fakeEntry.key);
  const rank = rankIndex === -1 ? null : rankIndex + 1;
  const top = combined.slice(0, 5);

  const tx = {
    id: `boost-${now}`,
    shortId: 'boost',
    amount: safeAmount,
    donatorName: donorName,
    message: donorMessage,
    createdAt: new Date(now).toISOString()
  };

  return donorBadge.announcementText({
    tx,
    badge,
    badgeChange: tier ? { type: 'new', to: tier } : { type: 'none' },
    sultanNew: safeAmount >= SULTAN_MIN,
    total: safeAmount,
    rank,
    top,
    totalAll: (Number(store.totals?.allTime) || 0) + safeAmount,
    sultanMin: SULTAN_MIN
  });
}

async function sendBoostAnnouncement({ amount, name = '', message = '', toDm = false, targetType = '', now = Date.now() } = {}) {
  const text = buildBoostAnnouncement({ amount, name, message, now });
  if (!text) return { ok: false, message: 'Nominal donasi tidak valid.' };
  const current = transport;
  if (!current || typeof current.send !== 'function' || typeof current.notifyOwner !== 'function') {
    return { ok: false, message: 'Transport pengiriman WhatsApp belum siap.' };
  }

  if (toDm) {
    const res = await notifyOwner(text);
    return {
      ok: res.ok,
      message: res.ok
        ? 'Pengumuman donasi (marketing) dikirim ke DM owner.'
        : `Gagal kirim ke DM owner${res.error ? `: ${maskText(res.error)}` : ''}.`,
      text
    };
  }

  const settings = getSettings();
  let targets = Array.isArray(settings.announceTargets) ? settings.announceTargets.filter(Boolean) : [];
  const wantedType = String(targetType || '').toLowerCase();
  if (wantedType === 'channel' || wantedType === 'group') {
    targets = targets.filter(t => t.type === wantedType);
  }
  if (!targets.length) {
    return {
      ok: false,
      message: wantedType
        ? `Belum ada target ${wantedType} yang terdaftar.`
        : 'Belum ada target channel/grup yang terdaftar.',
      text
    };
  }

  const results = [];
  for (const target of targets) {
    try {
      const res = await current.send(target, text);
      results.push({ target, ok: !res || res.ok !== false, error: res?.error || '' });
    } catch (err) {
      results.push({ target, ok: false, error: err?.message || String(err) });
    }
  }
  const sentCount = results.filter(r => r.ok).length;
  return {
    ok: sentCount > 0,
    sent: sentCount,
    total: results.length,
    message: sentCount > 0
      ? `Pengumuman donasi (marketing) terkirim ke ${sentCount}/${results.length} target.`
      : `Gagal mengirim ke semua target: ${results.map(r => maskText(r.error || 'gagal')).join('; ')}`,
    results,
    text
  };
}

async function sendTestAnnouncement({ amount = 10000, toTargets = false, now = Date.now() } = {}) {
  const text = sampleAnnouncement({ amount, now });
  const current = transport;
  if (!current) return { ok: false, message: 'Transport pengiriman WhatsApp belum siap.' };
  if (!toTargets) {
    const res = await notifyOwner(text);
    return {
      ok: res.ok,
      message: res.ok ? 'Pesan uji dikirim ke DM owner.' : `Gagal kirim ke DM owner${res.error ? `: ${maskText(res.error)}` : ''}.`,
      text
    };
  }
  const targets = getSettings().announceTargets || [];
  if (!targets.length) return { ok: false, message: 'Belum ada target channel/grup yang terdaftar.' };
  const results = [];
  for (const target of targets) {
    try {
      const res = await current.send(target, text);
      results.push({ target, ok: !res || res.ok !== false, error: res?.error || '' });
    } catch (err) {
      results.push({ target, ok: false, error: err?.message || String(err) });
    }
  }
  const sent = results.filter(r => r.ok).length;
  return {
    ok: sent > 0,
    sent,
    total: results.length,
    message: sent > 0
      ? `Pesan uji terkirim ke ${sent}/${results.length} target.`
      : `Gagal mengirim ke semua target: ${results.map(r => maskText(r.error || 'gagal')).join('; ')}`,
    results
  };
}

// ---------------------------------------------------------------------------
// Helper kartu untuk plugin
// ---------------------------------------------------------------------------

function donationCardFor(m, { now = Date.now() } = {}) {
  const donor = resolveDonor(m, { create: true, now });
  if (!donor) return null;
  const user = donor.user;
  const settings = getSettings();
  const nextTier = nextTierFor(user.total);
  return donorBadge.donationCard({
    badge: donor.badge,
    total: user.total,
    donations: user.donations,
    nextTier,
    code: user.code,
    emailMask: user.emailMask || '',
    link: settings.link || defaultLink()
  });
}

function profileCardFor(m, { now = Date.now() } = {}) {
  const donor = resolveDonor(m, { create: true, now });
  const store = loadStore();
  const settings = getSettings();
  if (!donor) {
    return donorBadge.profileCard({
      name: m?.pushName || 'Pengguna',
      maskedNumber: maskNumber(phoneFromUser(null) || jidNumberFromMessage(m)),
      badge: null,
      hasUser: false,
      total: 0,
      donations: 0,
      rankAll: null,
      rankMonth: null,
      nextTier: null,
      code: '',
      link: settings.link || defaultLink()
    });
  }
  const user = donor.user;
  const rank = getUserRank(donor.key);
  return donorBadge.profileCard({
    name: m?.pushName || user.donatorName || 'Pengguna',
    maskedNumber: maskNumber(phoneFromUser(user) || jidNumberFromMessage(m)),
    badge: donor.badge,
    hasUser: true,
    total: user.total,
    donations: user.donations,
    rankAll: rank.allTime,
    rankMonth: rank.monthly,
    nextTier: nextTierFor(user.total),
    code: user.code,
    emailMask: user.emailMask || '',
    link: settings.link || defaultLink()
  });
}

function jidNumberFromMessage(m) {
  const jids = jidsFromMessage(m);
  for (const jid of jids) {
    const num = jidNumber(jid);
    if (num) return num;
  }
  return '';
}

function linkDonationEmail(m, email, { now = Date.now() } = {}) {
  const donor = resolveDonor(m, { create: true, now });
  if (!donor) return { ok: false, message: 'Identitas WhatsApp tidak dikenali.' };
  return setUserEmail(donor.key, email);
}

function clearDonationEmail(m, { now = Date.now() } = {}) {
  const donor = resolveDonor(m, { create: false, now });
  if (!donor) return { ok: false, message: 'Email belum tertaut.' };
  const removed = removeUserEmail(donor.key);
  return removed
    ? { ok: true, message: 'Email berhasil dilepas.' }
    : { ok: false, message: 'Email belum tertaut.' };
}

module.exports = {
  STORE_PATH,
  TIERS,
  NEUTRAL_BADGE,
  SULTAN_MIN,
  MAX_AMOUNT,
  TRANSACTIONS_LIMIT,
  MONTHS_KEEP,
  RETRY_DELAYS_MS,
  WEBHOOK_MAX_BODY,
  PRIORITY_MIN_RANK,
  monthKey,
  monthLabel,
  tierForTotal,
  tierById,
  tierByInput,
  nextTierFor,
  effectiveBadge,
  bareJid,
  expandJids,
  jidsFromMessage,
  normalizeNumber,
  parseCode,
  resolveDonor,
  isPriorityMessage,
  ensureUserForJids,
  ensureUserByNumber,
  setUserEmail,
  removeUserEmail,
  hashEmail,
  defaultLink,
  normalizeLink,
  getSettings,
  updateSettings,
  addAnnounceTarget,
  removeAnnounceTarget,
  listAnnounceTargets,
  setBadgeOverride,
  shortIdFor,
  findTx,
  getLeaderboard,
  getUserRank,
  getPendingTransactions,
  getSummary,
  setTransport,
  getTransport,
  flushProcessing,
  handleWebhook,
  verifySignature,
  computeSignature,
  signingInput,
  claimTransaction,
  sampleAnnouncement,
  buildBoostAnnouncement,
  sendBoostAnnouncement,
  sendTestAnnouncement,
  donationCardFor,
  profileCardFor,
  linkDonationEmail,
  clearDonationEmail
};
