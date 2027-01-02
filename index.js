/*
  Xevo Bot multi-session pairing
  Each WhatsApp number gets its own auth folder under ./auth/<number>.
*/
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const baileys = require('@whiskeysockets/baileys')
const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, fetchLatestWaWebVersion } = baileys
const Browsers = baileys.Browsers || {
  windows: (name = 'Chrome') => ['Windows', name, '10.0.22631'],
  ubuntu: (name = 'Chrome') => ['Ubuntu', name, '22.04.4'],
  androidPhone: (name = 'Chrome') => [name, 'Android', '15']
}
// WhatsApp only fans view-once payloads to companions registered as an Android
// phone; browser-first tuple matches the patched androidPhone behavior.
const SESSION_BROWSER = typeof Browsers.androidPhone === 'function'
  ? Browsers.androidPhone('Chrome')
  : ['Chrome', 'Android', '15']
const pino = require('pino')
const { Boom } = require('@hapi/boom')
const { smsg, makeWASocket: makeWASocketSimple } = require('./lib/msg.js')
const { monitorEventLoopDelay } = require('perf_hooks')
const { installConsoleGuards, maskNumber, maskText, flushSuppressedCounts } = require('./lib/log-redact.js')
const {
  terminalStatusReason,
  classifyDisconnect,
  planReconnect,
  STABLE_RESET_MS,
  FAST_ATTEMPTS,
  SLOW_RETRY_MS,
  GIVEUP_MS
} = require('./lib/reconnect-policy.js')
const { createReconnectScheduler } = require('./lib/reconnect-scheduler.js')
const { createAlertManager } = require('./lib/admin-alerts.js')
const { createMessageDedup } = require('./lib/message-dedup.js')
const authState = require('./lib/auth-state.js')
const { getDispatcher, isHeavyCommand, normalizeCommand } = require('./lib/task-queue.js')
const lidMap = require('./lib/lid-map.js')
const saweria = require('./lib/saweria.js')
const rvo = require('./lib/rvo.js')
let handleMessage = require('./Xevo.js')

// RC-5: suppress libsignal key material (rootKey/chainKey/privKey) from logs.
installConsoleGuards()

process.on('uncaughtException', (err) => {
  console.error('⚠️ [Engine uncaughtException]:', maskText(err?.message || err))
})
process.on('unhandledRejection', (reason) => {
  // Include the first stack frames: a bare "bad-request" from a Baileys IQ
  // error node is untraceable without knowing which call floated.
  const frames = String(reason?.stack || '')
    .split('\n')
    .slice(1, 7)
    .map(line => line.trim())
    .join(' <- ')
  console.error('⚠️ [Engine unhandledRejection]:', maskText(reason?.message || reason), frames ? `[${maskText(frames)}]` : '')
})

// Keep suppressed decrypt errors observable without flooding the log.
const SUPPRESSED_SUMMARY_MS = 5 * 60 * 1000
const suppressedSummaryTimer = setInterval(() => {
  const counts = flushSuppressedCounts()
  const total = Object.values(counts).reduce((a, b) => a + b, 0)
  if (total > 0) {
    console.log(`📉 [LogGuard] ${total} baris sensitif/berisik disembunyikan: ${JSON.stringify(counts)}`)
  }
}, SUPPRESSED_SUMMARY_MS)
if (typeof suppressedSummaryTimer.unref === 'function') suppressedSummaryTimer.unref()

const AUTH_ROOT = path.join(__dirname, 'auth')
const DATA_DIR = path.join(__dirname, 'data')
// Simpan di AUTH_ROOT agar persisten di Railway Volume (/app/auth) saat restart/redeploy
const PROCESSED_MSGS_FILE = path.join(AUTH_ROOT, 'processed_msgs.json')

if (!fs.existsSync(AUTH_ROOT)) fs.mkdirSync(AUTH_ROOT, { recursive: true })
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true })

// Auth trash retention. Railway volumes are inode-limited, and every failed
// pairing or deleted session leaves a folder with hundreds of tiny key files
// in .trash. Keep a short window plus a hard entry cap so the volume cannot
// fill up and block new pairings with ENOSPC.
const AUTH_TRASH_MAX_AGE_MS = Number(process.env.AUTH_TRASH_MAX_AGE_MS) || 48 * 60 * 60 * 1000
const AUTH_TRASH_MAX_ENTRIES = Number(process.env.AUTH_TRASH_MAX_ENTRIES) || 20
const AUTH_TRASH_SWEEP_MS = Number(process.env.AUTH_TRASH_SWEEP_MS) || 6 * 60 * 60 * 1000

async function pruneAuthTrash(options = {}) {
  try {
    return await authState.cleanupQuarantine(AUTH_ROOT, {
      maxAgeMs: options.maxAgeMs ?? AUTH_TRASH_MAX_AGE_MS,
      maxEntries: options.maxEntries ?? AUTH_TRASH_MAX_ENTRIES
    })
  } catch {
    return 0
  }
}

const authTrashSweepTimer = setInterval(async () => {
  const removed = await pruneAuthTrash()
  if (removed > 0) console.log(`🧹 [Auth] ${removed} folder karantina lama dibersihkan.`)
}, AUTH_TRASH_SWEEP_MS)
if (typeof authTrashSweepTimer.unref === 'function') authTrashSweepTimer.unref()

// A full volume makes mkdir/auth-state creation fail with ENOSPC. Free the
// oldest quarantine folders and retry once before surfacing the error.
async function withAuthSpaceRetry(label, fn) {
  try {
    return await fn()
  } catch (err) {
    if (err?.code !== 'ENOSPC') throw err
    console.warn(`⚠️ [Auth] Volume penuh saat ${label}; membersihkan karantina lalu retry.`)
    await pruneAuthTrash({ maxAgeMs: 0, maxEntries: 3 })
    return await fn()
  }
}

const SERVER_BOOT_TIME = Math.floor(Date.now() / 1000)
const sessions = new Map()
const sessionStarts = new Map() // single-flight startSession per number (RC-1)
const pairingLocks = new Map()
const pairingStatusMap = new Map()
const messageStore = new Map() // Cache pesan untuk menangani retry/pre-key WhatsApp E2EE
const authLocks = authState.createAuthLocks() // serialized auth mutations (RC-2)
let engineShuttingDown = false

// ---------------------------------------------------------------------------
// Saweria transport: pengumuman channel/grup & notifikasi owner DM.
// Dipakai lib/saweria.js lewat setTransport() agar tidak import index.js
// (menghindari circular dependency).
// ---------------------------------------------------------------------------

function isConnectedSession(session) {
  return !!(session && session.conn && session.connected && !session.removed)
}

function getSaweriaOwnerNumber() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'))
    const cfgNumber = cleanNumber(cfg.ownerNumber || '')
    if (isValidNumber(cfgNumber)) return cfgNumber
  } catch { }
  const envNumber = cleanNumber(process.env.OWNER_NUMBER || '')
  if (isValidNumber(envNumber)) return envNumber
  return ''
}

function pickSaweriaSession(preferredNumber = '') {
  const preferred = cleanNumber(preferredNumber || '')
  if (preferred) {
    const direct = sessions.get(preferred)
    if (isConnectedSession(direct)) return direct
  }
  try {
    const announcer = cleanNumber(saweria.getSettings().announcerNumber || '')
    if (announcer) {
      const chosen = sessions.get(announcer)
      if (isConnectedSession(chosen)) return chosen
    }
  } catch { }
  for (const session of sessions.values()) {
    if (isConnectedSession(session)) return session
  }
  return null
}

async function sendSaweriaTarget(target, text) {
  const jid = String(target?.jid || '')
  if (!jid) return { ok: false, error: 'target tidak valid' }
  const payload = String(text || '')
  const attempted = new Set()
  const errors = []
  const trySession = async (session) => {
    if (!isConnectedSession(session)) return null
    const key = session.number || ''
    if (key) {
      if (attempted.has(key)) return null
      attempted.add(key)
    }
    try {
      await session.conn.sendMessage(jid, { text: payload })
      return { ok: true }
    } catch (err) {
      const message = err?.message || String(err)
      errors.push(message)
      return { ok: false, error: message }
    }
  }
  const preferred = pickSaweriaSession(target.session || '')
  if (preferred) {
    const res = await trySession(preferred)
    if (res && res.ok) return res
  }
  if (target.type !== 'channel') {
    for (const session of sessions.values()) {
      const res = await trySession(session)
      if (res && res.ok) return res
    }
  }
  return { ok: false, error: errors[0] || 'tidak ada sesi WhatsApp terhubung' }
}

function sessionSelfLid(session) {
  const raw = session?.conn?.user?.lid || ''
  if (!raw) return ''
  return String(raw).replace(/:\d+@/, '@')
}

async function notifySaweriaOwner(text) {
  const ownerNumber = getSaweriaOwnerNumber()
  if (!ownerNumber) return { ok: false, error: 'ownerNumber belum dikonfigurasi' }
  const payload = String(text || '')
  const ownerJid = `${ownerNumber}@s.whatsapp.net`
  const errors = []
  const attempted = new Set()

  const trySend = async (session, jid, label) => {
    if (!isConnectedSession(session)) return null
    const key = `${session.number || ''}:${label}`
    if (attempted.has(key)) return null
    attempted.add(key)
    try {
      await session.conn.sendMessage(jid, { text: payload })
      return { ok: true }
    } catch (err) {
      errors.push(err?.message || String(err))
      return { ok: false, error: err?.message || String(err) }
    }
  }

  let announcerNumber = ''
  try {
    announcerNumber = cleanNumber(saweria.getSettings().announcerNumber || '')
  } catch { }

  // 1. Kirim DM ke PN owner lewat sesi lain (announcer dulu, lalu sesi
  // terhubung lainnya). Jangan pakai sesi milik nomor owner sendiri untuk
  // target PN: WhatsApp menolak kirim ke nomor sendiri dengan bad-request.
  const order = []
  if (announcerNumber) order.push(sessions.get(announcerNumber))
  order.push(...sessions.values())
  const triedNumbers = new Set()
  for (const session of order) {
    if (!isConnectedSession(session)) continue
    const number = session.number || ''
    if (number === ownerNumber) continue
    if (number) {
      if (triedNumbers.has(number)) continue
      triedNumbers.add(number)
    }
    const res = await trySend(session, ownerJid, 'pn')
    if (res && res.ok) return { ok: true }
  }

  // 2. Fallback: nomor owner sendiri adalah sesi bot (owner menjalankan bot
  // dari akunnya sendiri). Kirim ke chat "Pesan Sendiri" lewat LID sesi itu.
  const ownerSession = sessions.get(ownerNumber)
  if (isConnectedSession(ownerSession)) {
    const selfLid = sessionSelfLid(ownerSession)
    if (selfLid) {
      const res = await trySend(ownerSession, selfLid, 'self-lid')
      if (res && res.ok) return { ok: true }
    }
  }

  if (!errors.length) return { ok: false, error: 'tidak ada sesi WhatsApp terhubung' }
  return { ok: false, error: errors[errors.length - 1] }
}

saweria.setTransport({
  send: sendSaweriaTarget,
  notifyOwner: notifySaweriaOwner,
  retryDelaysMs: saweria.RETRY_DELAYS_MS
})

// Cache & persist ID pesan untuk mencegah replay / duplikasi saat restart atau redeploy.
// RC-4 follow-up: bounded per session, not one global 3000-entry bucket.
const processedMsgIds = createMessageDedup({
  perSessionMax: Number(process.env.DEDUP_PER_SESSION_MAX || 1000),
  globalMax: Number(process.env.DEDUP_GLOBAL_MAX || 20000),
  ttlMs: Number(process.env.DEDUP_TTL_MS || 24 * 60 * 60 * 1000)
})
const DEDUP_PERSIST_MAX = Number(process.env.DEDUP_PERSIST_MAX || 5000)

try {
  const fileToRead = fs.existsSync(PROCESSED_MSGS_FILE)
    ? PROCESSED_MSGS_FILE
    : (fs.existsSync(path.join(DATA_DIR, 'processed_msgs.json')) ? path.join(DATA_DIR, 'processed_msgs.json') : null)

  if (fileToRead) {
    const raw = JSON.parse(fs.readFileSync(fileToRead, 'utf8'))
    if (Array.isArray(raw)) {
      for (const key of raw.slice(-DEDUP_PERSIST_MAX)) processedMsgIds.addKey(key)
    }
  }
} catch { }

let saveProcessedMsgTimeout = null
function persistProcessedMsgIds() {
  if (saveProcessedMsgTimeout) return
  saveProcessedMsgTimeout = setTimeout(async () => {
    saveProcessedMsgTimeout = null
    try {
      const arr = processedMsgIds.snapshot().slice(-DEDUP_PERSIST_MAX)
      await fs.promises.writeFile(PROCESSED_MSGS_FILE, JSON.stringify(arr), 'utf8')
    } catch { }
  }, 5000)
}

const dedupSweepTimer = setInterval(() => {
  const removed = processedMsgIds.sweep()
  if (removed > 0) console.log(`🧹 [Dedup] ${removed} ID pesan lama dibuang (TTL).`)
}, 10 * 60 * 1000)
if (typeof dedupSweepTimer.unref === 'function') dedupSweepTimer.unref()

function storeMessage(keyId, message) {
  if (!keyId || !message) return
  if (messageStore.size > 2500) {
    const firstKey = messageStore.keys().next().value
    messageStore.delete(firstKey)
  }
  messageStore.set(keyId, message)
}

function isMessageProcessed(number, id) {
  return processedMsgIds.has(number, id)
}

function markMessageProcessed(number, id) {
  if (!id) return
  processedMsgIds.add(number, id)
  persistProcessedMsgIds()
}

const PAIRING_TIMEOUT_MS = Number(process.env.PAIRING_TIMEOUT_MS || 240000)
const PAIRING_CODE_TIMEOUT_MS = Number(process.env.PAIRING_CODE_TIMEOUT_MS || 18000)
const PAIRING_SOCKET_READY_MS = Number(process.env.PAIRING_SOCKET_READY_MS || 6000)
const PAIRING_SOCKET_RETRY_DELAY_MS = Number(process.env.PAIRING_SOCKET_RETRY_DELAY_MS || 2000)
const MAX_PAIRING_SOCKET_ATTEMPTS = 2
// Auto-recovery budget. Fast attempts use exponential backoff, then we retry
// every 5 minutes, and after 30 minutes we stop and alert an operator.
const RECONNECT_FAST_ATTEMPTS = Math.max(1, Number(process.env.RECONNECT_FAST_ATTEMPTS || process.env.MAX_RECONNECT_ATTEMPTS || FAST_ATTEMPTS))
const RECONNECT_SLOW_INTERVAL_MS = Math.max(1000, Number(process.env.RECONNECT_SLOW_INTERVAL_MS || SLOW_RETRY_MS))
const RECONNECT_GIVEUP_MS = Math.max(1000, Number(process.env.RECONNECT_GIVEUP_MS || GIVEUP_MS))
// Reasons that are allowed to quarantine credentials marked registered=true.
const AUTH_REMOVE_REASONS = new Set(['user_delete', 'logged_out_from_device'])
const dispatcher = getDispatcher()
// Global cap so a deploy/outage cannot start 100 handshakes at once.
const reconnectScheduler = createReconnectScheduler({
  maxConcurrent: Number(process.env.RECONNECT_MAX_CONCURRENT || 3)
})
const alertManager = createAlertManager()
const loopDelayMonitor = monitorEventLoopDelay({ resolution: 20 })
try { loopDelayMonitor.enable() } catch { }
const loopDelayResetTimer = setInterval(() => {
  try {
    const maxLagMs = Math.round(Number(loopDelayMonitor.max) / 1e6)
    if (Number.isFinite(maxLagMs) && maxLagMs >= 10000) {
      console.warn(`🐢 [EventLoop] Lag maksimum ${maxLagMs}ms dalam 60s terakhir. Timer/keepalive WhatsApp bisa terlewat.`)
    }
    loopDelayMonitor.reset()
  } catch { }
}, 60000)
if (typeof loopDelayResetTimer.unref === 'function') loopDelayResetTimer.unref()

// Cache versi WhatsApp Web di memori (TTL 6 jam) agar tidak fetch berulang kali saat startup/pairing
const FALLBACK_WA_VERSION = [2, 3000, 1056449320]
let cachedWaVersion = FALLBACK_WA_VERSION
let cachedWaVersionAt = 0
let waVersionPromise = null
const WA_VERSION_TTL_MS = 6 * 60 * 60 * 1000

async function getCachedWaVersion() {
  if (cachedWaVersion && (Date.now() - cachedWaVersionAt < WA_VERSION_TTL_MS)) {
    return cachedWaVersion
  }
  if (waVersionPromise) return waVersionPromise

  waVersionPromise = (async () => {
    try {
      // 1. Prioritaskan fetchLatestWaWebVersion (live revision dari web.whatsapp.com/sw.js)
      const live = await Promise.race([
        fetchLatestWaWebVersion().catch(() => null),
        new Promise((_, reject) => setTimeout(() => reject(new Error('fetchLatestWaWebVersion timeout')), 3500))
      ])
      if (live?.version && Array.isArray(live.version) && live.version.length === 3) {
        cachedWaVersion = live.version
        cachedWaVersionAt = Date.now()
        console.log(`🌐 [WA Version] Menggunakan versi live WA Web: ${cachedWaVersion.join('.')}`)
        return cachedWaVersion
      }

      // 2. Fallback ke fetchLatestBaileysVersion (WhiskeySockets repo)
      const baileysVer = await Promise.race([
        fetchLatestBaileysVersion().catch(() => null),
        new Promise((_, reject) => setTimeout(() => reject(new Error('fetchLatestBaileysVersion timeout')), 2000))
      ])
      if (baileysVer?.version && Array.isArray(baileysVer.version) && baileysVer.version.length === 3) {
        cachedWaVersion = baileysVer.version
        cachedWaVersionAt = Date.now()
        console.log(`🌐 [WA Version] Menggunakan versi Baileys repo: ${cachedWaVersion.join('.')}`)
        return cachedWaVersion
      }
    } catch (err) {
      console.warn(`⚠️ [WA Version] Lookup error (${err?.message || err}), menggunakan fallback: ${FALLBACK_WA_VERSION.join('.')}`)
    }
    return cachedWaVersion || FALLBACK_WA_VERSION
  })().finally(() => {
    waVersionPromise = null
  })

  return waVersionPromise
}

// Channel WhatsApp yang otomatis di-follow setiap sesi berhasil terhubung.
const AUTO_FOLLOW_CHANNELS = [
  '120363422066682134@newsletter',
  '120363431536200221@newsletter',
  '120363430636815858@newsletter'
]

const FOLLOWED_CHANNELS_FILE = path.join(AUTH_ROOT, 'followed_channels.json')
const followedChannels = new Map()

try {
  const followFileToRead = fs.existsSync(FOLLOWED_CHANNELS_FILE)
    ? FOLLOWED_CHANNELS_FILE
    : (fs.existsSync(path.join(DATA_DIR, 'followed_channels.json')) ? path.join(DATA_DIR, 'followed_channels.json') : null)

  if (followFileToRead) {
    const raw = JSON.parse(fs.readFileSync(followFileToRead, 'utf8'))
    if (typeof raw === 'object' && raw !== null) {
      for (const [num, list] of Object.entries(raw)) {
        if (Array.isArray(list)) followedChannels.set(num, new Set(list))
      }
    }
  }
} catch {}

let saveFollowedTimeout = null
function saveFollowedChannels() {
  if (saveFollowedTimeout) return
  saveFollowedTimeout = setTimeout(async () => {
    saveFollowedTimeout = null
    try {
      const obj = {}
      for (const [num, set] of followedChannels.entries()) {
        obj[num] = Array.from(set)
      }
      await fs.promises.writeFile(FOLLOWED_CHANNELS_FILE, JSON.stringify(obj, null, 2), 'utf8')
    } catch { }
  }, 2000)
}

function isChannelFollowed(number, jid) {
  return !!followedChannels.get(number)?.has(jid)
}

function markChannelFollowed(number, jid) {
  if (!followedChannels.has(number)) {
    followedChannels.set(number, new Set())
  }
  followedChannels.get(number).add(jid)
  saveFollowedChannels()
}

async function autoFollowChannels(conn, number) {
  if (!AUTO_FOLLOW_CHANNELS.length) return
  if (typeof conn?.newsletterFollow !== 'function') return

  for (const jid of AUTO_FOLLOW_CHANNELS) {
    // Jika nomor ini sudah pernah tercatat follow channel ini, lewati agar tidak error di WhatsApp
    if (isChannelFollowed(number, jid)) {
      continue
    }

    try {
      await conn.newsletterFollow(jid)
      markChannelFollowed(number, jid)
      console.log(`📢 Berhasil follow channel: ${jid} | akun ${maskNumber(number)}`)
    } catch (err) {
      const msg = String(err?.message || err || '')
      // WhatsApp melempar 'unexpected response structure' jika akun sudah follow channel tersebut sebelumnya
      if (msg.includes('unexpected response structure') || msg.includes('already following')) {
        markChannelFollowed(number, jid)
        console.log(`ℹ️ Akun ${maskNumber(number)} sudah terdaftar mengikuti channel ${jid}`)
      } else {
        console.log(`ℹ️ Lewati follow channel ${jid} untuk ${maskNumber(number)}: ${maskText(msg).slice(0, 150)}`)
      }
    }
  }
}

if (!fs.existsSync(AUTH_ROOT)) fs.mkdirSync(AUTH_ROOT, { recursive: true })

function reload(file) {
  const filePath = path.resolve(file)
  fs.watchFile(filePath, () => {
    fs.unwatchFile(filePath)
    console.log(`Reloaded: ${file}`)
    delete require.cache[require.resolve(file)]
    try {
      if (file.includes('Xevo.js')) handleMessage = require('./Xevo.js')
      else if (file.includes('msg.js')) delete require.cache[require.resolve('./lib/msg.js')]
      reload(file)
    } catch (err) {
      console.log(`❌ Error reload ${file}:`, err)
    }
  })
}
reload('./Xevo.js')
reload('./lib/msg.js')

function cleanNumber(phoneNumber) {
  let number = String(phoneNumber || '').replace(/\D/g, '')
  if (number.startsWith('0')) number = '62' + number.slice(1)
  return number
}

function isValidNumber(number) {
  return /^\d{8,15}$/.test(number)
}

function peekCommandText(m) {
  let msg = m?.message || {}
  for (let i = 0; i < 4; i++) {
    const next = msg.ephemeralMessage?.message ||
      msg.deviceSentMessage?.message ||
      msg.viewOnceMessage?.message ||
      msg.viewOnceMessageV2?.message ||
      msg.viewOnceMessageV2Extension?.message ||
      msg.documentWithCaptionMessage?.message
    if (!next) break
    msg = next
  }
  return msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption ||
    msg.videoMessage?.caption ||
    msg.documentMessage?.caption ||
    m?.text || ''
}

function peekCommand(text) {
  const raw = String(text || '').trim()
  if (!raw) return { name: '' }
  const hasPrefix = /^[^\p{L}\p{N}\s]+/u.test(raw)
  return { name: hasPrefix ? normalizeCommand(raw) : '' }
}

const lateMessageLogAt = new Map()
function shouldLogLateMessage(number) {
  const now = Date.now()
  if (now - (lateMessageLogAt.get(number) || 0) < 60000) return false
  lateMessageLogAt.set(number, now)
  return true
}

function getSessionPath(number) {
  return path.join(AUTH_ROOT, number)
}

function setPairingStatus(number, status, message = '', reason = '') {
  number = cleanNumber(number)
  pairingStatusMap.set(number, {
    status, // 'waiting' | 'processing' | 'connected' | 'failed'
    message,
    reason,
    updatedAt: Date.now()
  })

  // Bersihkan record pairing lama setelah 10 menit
  if (pairingStatusMap.size > 100) {
    const now = Date.now()
    for (const [key, val] of pairingStatusMap.entries()) {
      if (now - val.updatedAt > 600000) pairingStatusMap.delete(key)
    }
  }
}

function getPairingStatus(phoneNumber) {
  const number = cleanNumber(phoneNumber)
  const session = sessions.get(number)

  if (session?.connected) {
    return { status: 'connected', message: 'WhatsApp berhasil terhubung!' }
  }

  // Jika kode sudah dimasukkan di HP (handshake bertukar kunci atau transisi reconnect login)
  if (session?.pairedAt || (session?.pendingPairing && session?.state?.creds?.registered)) {
    return { status: 'processing', message: 'Sedang memproses masuk ke WhatsApp...' }
  }

  const record = pairingStatusMap.get(number)
  if (record) {
    if (record.status === 'waiting' && !session) {
      return { status: 'failed', message: 'Koneksi pairing terputus sebelum kode dimasukkan. Silakan coba lagi.' }
    }
    return { status: record.status, message: record.message, reason: record.reason }
  }

  if (session?.pendingPairing) {
    return { status: 'waiting', message: 'Menunggu input kode di WhatsApp HP Anda...' }
  }

  return { status: 'idle', message: 'Tidak ada sesi pairing aktif' }
}

function sessionState(item) {
  if (!item) return 'offline'
  if (item.connected) return 'connected'
  if (item.needsAction) return 'needs_action'
  if (item.slowRetry) return 'degraded'
  if (item.reconnecting) return 'reconnecting'
  return 'offline'
}

function sessionInfo(number) {
  const item = sessions.get(number)
  return {
    number,
    connected: !!item?.connected,
    registered: !!item?.state?.creds?.registered,
    state: sessionState(item),
    attempt: Number(item?.reconnectAttempts) || 0,
    nextRetryAt: Number(item?.nextRetryAt) || 0,
    outageStartedAt: Number(item?.outageStartedAt) || 0,
    lastCloseCode: Number(item?.lastCloseCode) || 0,
    lastCloseAt: Number(item?.lastCloseAt) || 0,
    lastCloseReason: item?.lastCloseReason || '',
    needsAction: !!item?.needsAction
  }
}

// Hanya tampilkan sesi yang benar-benar aktif/terdaftar.
// Folder auth kosong atau pairing gagal tidak akan muncul sebagai WAITING.
function listSessions() {
  return [...sessions.entries()]
    .filter(([, item]) => item?.state?.creds?.registered || item?.connected)
    .map(([number]) => sessionInfo(number))
    .sort((a, b) => a.number.localeCompare(b.number))
}

/**
 * Aggregate runtime metrics for /healthz and the admin dashboard. No phone
 * numbers or message contents are included.
 */
function getRuntimeStats() {
  const items = listSessions()
  const states = { connected: 0, reconnecting: 0, degraded: 0, needs_action: 0, offline: 0 }
  for (const item of items) states[item.state] = (states[item.state] || 0) + 1

  const memory = process.memoryUsage()
  const meanLag = Number(loopDelayMonitor.mean)
  const maxLag = Number(loopDelayMonitor.max)

  return {
    ok: true,
    uptime: Math.floor(process.uptime()),
    sessions: {
      total: items.length,
      connected: items.filter(item => item.connected).length,
      registered: items.filter(item => item.registered).length,
      states
    },
    reconnect: reconnectScheduler.stats(),
    queue: dispatcher.stats(),
    dedup: processedMsgIds.stats(),
    alerts: alertManager.stats(),
    memory: {
      rssMb: Math.round(memory.rss / 1048576),
      heapUsedMb: Math.round(memory.heapUsed / 1048576)
    },
    eventLoopLagMs: {
      mean: Number.isFinite(meanLag) ? Number((meanLag / 1e6).toFixed(1)) : 0,
      max: Number.isFinite(maxLag) ? Number((maxLag / 1e6).toFixed(1)) : 0
    }
  }
}

function clearSessionTimers(session) {
  if (!session) return
  for (const key of ['reconnectTimeout', 'pairingTimeout', 'restartTimer', 'stableTimer']) {
    if (session[key]) {
      clearTimeout(session[key])
      session[key] = null
    }
  }
}

async function safeCloseSocket(conn, session) {
  clearSessionTimers(session)
  if (!conn) return
  const closedByEnd = typeof conn.end === 'function'
  if (session && session.conn === conn) session.conn = null

  // Ask Baileys to close first so its internal handshake/listeners still run,
  // then detach every listener. Detaching first would leave dangling sockets
  // in some Baileys versions.
  try {
    if (closedByEnd) {
      await Promise.resolve(conn.end(undefined)).catch(() => {})
    } else if (conn.ws && !conn.ws.isClosed && !conn.ws.isClosing) {
      conn.ws.close()
    }
  } catch { }

  try {
    if (conn.ws && !conn.ws.isClosed && !conn.ws.isClosing) conn.ws.close()
  } catch { }
  try {
    if (conn.ev?.removeAllListeners) conn.ev.removeAllListeners()
    if (conn.ws?.removeAllListeners) conn.ws.removeAllListeners()
  } catch { }
}

async function disconnectSession(number) {
  number = cleanNumber(number)
  const session = sessions.get(number)

  if (session) {
    session.manualDisconnect = true
    session.connected = false
    session.reconnecting = false
    await safeCloseSocket(session.conn, session)
  }

  sessions.delete(number)
  pairingLocks.delete(number)
  sessionStarts.delete(number)
  reconnectScheduler.cancel(number)
  console.log(`🔌 Sesi diputus sementara (kredensial auth dipertahankan): ${maskNumber(number)}`)
}

async function reconnectSession(number) {
  number = cleanNumber(number)

  let hasCreds = false
  try {
    hasCreds = await authState.isRegistered(AUTH_ROOT, number)
  } catch {
    hasCreds = false
  }

  if (!hasCreds) {
    throw new Error('Kredensial sesi tidak ditemukan di server. Silakan tautkan ulang nomor.')
  }

  const old = sessions.get(number)
  if (old) {
    old.removed = true
    await safeCloseSocket(old.conn, old)
    sessions.delete(number)
  }
  sessionStarts.delete(number)
  reconnectScheduler.cancel(number)

  return await startSession(number, { reconnectAttempts: 0, outageStartedAt: 0, slowRetry: false })
}

async function removeSession(number, reason = 'unknown') {
  number = cleanNumber(number)
  const session = sessions.get(number)

  const currentPairing = pairingStatusMap.get(number)
  if (currentPairing && currentPairing.status !== 'connected') {
    setPairingStatus(
      number,
      'failed',
      reason.includes('timeout')
        ? 'Waktu memasukkan kode pairing telah habis.'
        : 'Gagal menautkan perangkat. Silakan buat kode baru.',
      reason
    )
  }

  if (session) {
    session.removed = true
    session.connected = false
    session.reconnecting = false
    await safeCloseSocket(session.conn, session)
  }

  sessions.delete(number)
  pairingLocks.delete(number)
  sessionStarts.delete(number)
  reconnectScheduler.cancel(number)

  // RC-2: automatic paths must never destroy registered credentials.
  // Only explicit user delete / device logout may quarantine a registered folder.
  const allowRegistered = AUTH_REMOVE_REASONS.has(reason) || reason.startsWith('logged_out')
  const result = await authLocks.withLock(number, () =>
    authState.quarantineAuthState(AUTH_ROOT, number, reason, { allowRegistered })
  )

  if (result.moved) {
    console.log(`🗑️ Session dihapus (${reason}): ${maskNumber(number)} -> auth disimpan di karantina`)
  } else if (result.reason === 'protected_registered') {
    console.log(`🔒 [Auth] Auth terdaftar dipertahankan untuk ${maskNumber(number)} (reason=${reason}). Tidak dihapus otomatis.`)
  } else if (result.reason === 'missing') {
    console.log(`ℹ️ [Auth] Folder auth ${maskNumber(number)} sudah tidak ada (reason=${reason}).`)
  } else {
    console.warn(`⚠️ [Auth] Gagal mengarantina auth ${maskNumber(number)} (${result.reason || 'unknown'}).`)
  }
}

async function _startSession(number, options = {}) {
  number = cleanNumber(number)
  if (!isValidNumber(number)) throw new Error('Nomor WhatsApp tidak valid.')
  if (engineShuttingDown) throw new Error('Engine sedang shutdown; sesi baru tidak dibuat.')

  const existing = sessions.get(number)
  if (existing?.conn && !existing.removed) return existing

  const authPath = getSessionPath(number)

  // A full volume throws ENOSPC here; free the oldest quarantine folders and
  // retry once so pairing is not blocked by leftover trash.
  const { state, saveCreds } = await withAuthSpaceRetry(`startSession ${maskNumber(number)}`, async () => {
    fs.mkdirSync(authPath, { recursive: true })
    return await useMultiFileAuthState(authPath)
  })

  const session = {
    number,
    socketId: crypto.randomBytes(4).toString('hex'),
    createdAt: Date.now(),
    conn: null,
    state,
    saveCreds,
    connected: false,
    connectedAt: 0, // Hanya diisi saat socket WhatsApp benar-benar 'open'
    reconnectTimeout: null,
    pairingTimeout: null,
    pairingDeadline: 0,
    stableTimer: null,
    reconnecting: false,
    reconnectAttempts: options.reconnectAttempts || 0,
    // Auto-recovery state (Tier 1)
    outageStartedAt: options.outageStartedAt || 0,
    slowRetry: options.slowRetry === true,
    needsAction: options.needsAction === true,
    nextRetryAt: 0,
    lastCloseCode: 0,
    lastCloseAt: 0,
    lastCloseReason: '',
    removed: false,
    pairedAt: options.pairedAt || 0,
    // Pending hanya untuk sesi baru yang sedang menunggu user memasukkan code.
    pendingPairing: options.pendingPairing === true,
    pairingStage: options.pendingPairing === true ? 'socket_starting' : 'idle',
    restartScheduled: false,
    restartTimer: null
  }

  const waVersion = await getCachedWaVersion()

  const conn = makeWASocketSimple({
    ...(waVersion ? { version: waVersion } : {}),
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    qrTimeout: 300000, // 5 menit: cegah Baileys membunuh soket pairing di detik 80 akibat QR refs habis (408)
    browser: SESSION_BROWSER,
    auth: state,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    // A command bot never consumes chat history, but Baileys otherwise treats
    // every reconnect as an "initial sync": it buffers realtime events for up
    // to 20s, downloads + inflates the history blob, and force-resyncs ALL
    // app-state collections. On 2026-12-02 that turned each reconnect into a
    // multi-minute CPU block (33k+ suppressed decrypt lines per cycle) which
    // starved the event loop, missed keepalives, and mass-disconnected every
    // session every ~6 minutes. Returning false keeps syncState Online and
    // skips history download, app-state resync and the event buffer.
    shouldSyncHistoryMessage: () => false,
    generateHighQualityLinkPreview: true,
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
    keepAliveIntervalMs: 45000, // 45 detik: toleran terhadap jeda paket WhatsApp server saat pairing
    retryRequestDelayMs: 350,
    // Default is 5. A message that cannot be decrypted at all does not become
    // decryptable by asking for it five more times, but each retry costs CPU
    // and can feed a self-sustaining decrypt storm. Allow one retry only.
    maxMsgRetryCount: 2,
    getMessage: async (key) => {
      const msg = messageStore.get(key.id)
      return msg || undefined
    }
  })

  // Listener diagnostik event WebSocket agar alur pairing handshake terpantau jelas di log Railway
  if (conn.ws && typeof conn.ws.on === 'function') {
    conn.ws.on('CB:notification', (node) => {
      const type = node?.attrs?.type
      const stage = (Array.isArray(node?.content) && node.content[0]?.attrs?.stage) || (node?.content?.attrs?.stage)
      if (session.pendingPairing || type === 'link_code_companion_reg' || type === 'companion_reg_refresh') {
        console.log(`📡 [Pairing WS] Notification (${maskNumber(number)} sock=${session.socketId}): type=${type || 'unknown'} stage=${stage || 'none'}`)
      }
    })
    conn.ws.on('CB:iq,,pair-success', async () => {
      console.log(`🎉 [Pairing WS] pair-success received (${maskNumber(number)} sock=${session.socketId})! Handshake penautan berhasil.`)
      session.pairingStage = 'handshake_ok'
      session.pairedAt = Date.now()
      setPairingStatus(number, 'processing', 'Kode pairing diterima! Sedang memproses masuk ke WhatsApp...')
      if (session.state?.creds) {
        session.state.creds.registered = true
        try { await session.saveCreds() } catch {}
      }
      session.pendingPairing = false
      if (session.pairingTimeout) clearTimeout(session.pairingTimeout)
      session.pairingTimeout = null
      session.pairingDeadline = 0

      // WhatsApp server setelah update terbaru tidak otomatis menutup soket registrasi pairing.
      // Soket registrasi ini TIDAK BISA menerima CB:success ('open') karena Noise Handshake awal bertipe registrasi.
      // Beri jeda 5000ms agar reply pair-device-sign dan pertukaran prekey selesai dikirim,
      // lalu picu restart terencana (sekali saja) agar bot reconnect dengan generateLoginNode(creds.me).
      if (session.restartScheduled) return
      session.restartScheduled = true
      session.restartTimer = setTimeout(async () => {
        if (session.connected || session.removed) return
        console.log(`🔄 [Pairing WS] Melakukan post-pairing restart agar login aktif (${maskNumber(number)})...`)
        try {
          await session.saveCreds()
        } catch {}
        try {
          conn.end(new Boom('Restart required after pairing', { statusCode: DisconnectReason.restartRequired }))
        } catch (e) {
          try { conn.ws?.close?.() } catch {}
        }
      }, 5000)
    })
    conn.ws.on('CB:failure', (node) => {
      const reason = node?.attrs?.reason || node?.attrs?.code || 'unknown'
      console.log(`⚠️ [Pairing WS] CB:failure (${maskNumber(number)} sock=${session.socketId}): ${reason}`)
    })
  }

  // Hook sendMessage:
  // 1. Simpan pesan yang dikirim bot untuk permintaan retry E2EE WhatsApp HP.
  // 2. Chat pribadi yang dialamatkan via LID (@lid) dikirim ulang ke JID PN
  //    kontak (lib/lid-map.js): di Baileys 6.7.24 kirim ke @lid bisa diterima
  //    server hanya untuk device bot sendiri, jadi balasan teks/media cuma
  //    centang 1 dan tidak pernah sampai ke penerima.
  // 3. Retry sekali saat socket putus di tengah upload/kirim.
  const originalSendMessage = conn.sendMessage.bind(conn)
  const selfJids = () => [conn.user?.id, conn.user?.lid, `${number}@s.whatsapp.net`].filter(Boolean)
  const transientSendError = (err) =>
    /connection closed|connection terminated|stream errored|socket (?:is )?closed|timed out|ECONNRESET|EPIPE|not open/i
      .test(String(err?.message || err))

  async function sendOnce(jid, content, options) {
    try {
      return await originalSendMessage(jid, content, options)
    } catch (err) {
      if (!transientSendError(err)) throw err
      await new Promise(resolve => setTimeout(resolve, 1200))
      return originalSendMessage(jid, content, options)
    }
  }

  function withoutCrossNamespaceQuote(options, targetJid) {
    if (!options?.quoted?.key) return options
    const quotedKind = lidMap.jidKind(options.quoted.key.remoteJid)
    if (quotedKind !== 'lid' && quotedKind !== 'pn') return options
    if (quotedKind === lidMap.jidKind(targetJid)) return options
    const { quoted, ...rest } = options
    return rest
  }

  // Audio + externalAdReply: Baileys sends `mediaType: 1` with only
  // `thumbnailUrl`, i.e. an ad-reply that claims to carry an image but has no
  // thumbnail bytes. Recipients can fail to render/deliver that audio, while
  // the sender's own copy looks fine. The title/artist are already sent as a
  // normal text message right before, so drop the card for audio only.
  function stripAudioAdReply(content) {
    if (!content || typeof content !== 'object') return content
    if (content.audio === undefined && content.ptt === undefined) return content
    const ctx = content.contextInfo
    if (!ctx || !ctx.externalAdReply) return content
    const next = { ...content, contextInfo: { ...ctx } }
    delete next.contextInfo.externalAdReply
    if (Object.keys(next.contextInfo).length === 0) delete next.contextInfo
    return next
  }

  conn.sendMessage = async (jid, content, options) => {
    const target = lidMap.resolveSendTarget(jid, content, selfJids())
    const targetKind = lidMap.jidKind(jid)
    const alt = lidMap.alternateJid(jid)
    const hasAlt = alt !== null
    const targetLabel = target.media || 'pesan'
    const mappingInfo = hasAlt ? `->${alt.kind}(${alt.jid})` : 'no-mapping'
    // Masked diagnostics for private-chat delivery (RC-6)
    // Track: jidKind, whether LID→PN mapping exists, switched/blocked status
    // Note: full numbers are masked; only kind/jid structure is logged
    const diagMsg = `[DIAG] sendMessage jidKind=${targetKind} mapping=${mappingInfo} switched=${target.switched} blockedSelf=${target.blockedSelf} media=${target.media} (${maskNumber(number)})`
    console.log(diagMsg)
    if (target.media === 'audio') content = stripAudioAdReply(content)
    if (target.blockedSelf) {
      console.log(`📤 [Send] ${targetLabel} ${lidMap.jidKind(jid)}->${target.kind} dilewati (nomor bot sendiri) (${maskNumber(number)})`)
    }
    let res
    if (!target.switched) {
      res = await sendOnce(jid, content, options)
    } else {
      const switchedOptions = withoutCrossNamespaceQuote(options, target.jid)
      console.log(`📤 [Send] ${targetLabel} ${lidMap.jidKind(jid)}->${target.kind}${switchedOptions !== options ? ' (quote dilepas)' : ''} (${maskNumber(number)})`)
      try {
        res = await sendOnce(target.jid, content, switchedOptions)
      } catch (err) {
        // Alternate namespace refused: never lose the message, retry the chat
        // as addressed by WhatsApp (the pre-fix behaviour).
        res = await sendOnce(jid, content, options)
        console.warn(`⚠️ [Send] ${targetLabel} fallback ke ${lidMap.jidKind(jid)}: ${maskText(err?.message || err)} (${maskNumber(number)})`)
      }
    }
    if (res?.key?.id) {
      if (res.message) storeMessage(res.key.id, res.message)
      markMessageProcessed(number, res.key.id)
    }
    return res
  }

  // relayMessage dipakai pesan rich/mini-app (Xevo.js) dan sticker bersuara:
  // alamat LID yang sama juga harus dipetakan ke PN agar sampai ke penerima.
  if (typeof conn.relayMessage === 'function') {
    const originalRelayMessage = conn.relayMessage.bind(conn)
    conn.relayMessage = async (jid, message, options) => {
      const target = lidMap.resolveChatTarget(jid, selfJids())
      if (target.switched) {
        console.log(`📤 [Relay] ${lidMap.jidKind(jid)}->${target.kind} (${maskNumber(number)})`)
        try {
          return await originalRelayMessage(target.jid, message, options)
        } catch (err) {
          console.warn(`⚠️ [Relay] fallback ke ${lidMap.jidKind(jid)}: ${maskText(err?.message || err)} (${maskNumber(number)})`)
        }
      }
      return originalRelayMessage(jid, message, options)
    }
  }

  // Pelajari pasangan LID<->PN saat kontak membagikan nomornya.
  conn.ev.on('chats.phoneNumberShare', (info) => {
    try { lidMap.remember(info?.lid, info?.jid) } catch { }
  })

  // Delivery diagnostics: surface ack errors (bad MAC / waiting-for-message)
  // for messages the bot just sent. Baileys' logger is silent and these were
  // previously invisible.
  const ackLog = { windowStart: Date.now(), count: 0 }
  conn.ev.on('messages.update', (updates) => {
    try {
      for (const item of updates || []) {
        const status = item?.update?.status
        const stubs = item?.update?.messageStubParameters
        const isError = status === 0 || (Array.isArray(stubs) && stubs.length > 0)
        if (!isError) continue
        if (Date.now() - ackLog.windowStart > 60000) {
          ackLog.windowStart = Date.now()
          ackLog.count = 0
        }
        if (++ackLog.count > 20) continue
        console.warn(`⚠️ [Ack] pesan gagal/tertahan ke ${lidMap.jidKind(item?.key?.remoteJid)} status=${status ?? '-'} ${maskText(String(stubs?.[0] || ''))} (${maskNumber(number)})`)
      }
    } catch { }
  })

  session.conn = conn
  sessions.set(number, session)

  conn.ev.on('messages.upsert', async (chatUpdate) => {
    try {
      const upType = chatUpdate?.type
      const incoming = chatUpdate?.messages || []

      // Diagnosa RVO: catat setiap view-once yang benar-benar sampai ke socket,
      // termasuk stub gagal dekripsi dan mode debug setelah perintah .rvo.
      const rvoDebug = rvo.isDebugEnabled(number)
      for (const raw of incoming) {
        const candidate = rvo.isViewOnceCandidate(raw)
        const cipherStub = raw?.messageStubType === 2
        const stubText = Array.isArray(raw?.messageStubParameters) && raw.messageStubParameters.length
          ? maskText(raw.messageStubParameters.slice(0, 2).join('; ')).slice(0, 180)
          : ''
        if (candidate || cipherStub || rvoDebug) {
          const tag = candidate ? 'mentah masuk' : cipherStub ? 'stub ciphertext' : 'debug msg'
          const log = candidate || cipherStub ? console.warn : console.log
          log(`👁️ [RVO] ${tag} type=${upType} ${rvo.describeMessage(raw)}${stubText ? ` stubText=${stubText}` : ''} (${maskNumber(number)})`)
        }
      }

      // Abaikan sync riwayat pesan lama / app state sync. Pesan offline yang
      // diantrekan server saat reconnect datang sebagai 'append' dan tetap
      // diproses (filter umur di bawah menolak backlog lama).
      if (chatUpdate.type !== 'notify' && chatUpdate.type !== 'append') return

      let batchProcessed = 0
      for (const m of incoming) {
        // Yield to the macrotask queue regularly: a large batch (offline
        // backlog / retry storm) would otherwise run as one long microtask
        // chain and starve keepalive + HTTP timers.
        if (++batchProcessed % 20 === 0) {
          await new Promise(resolve => setImmediate(resolve))
        }

        const viewOnceCandidate = rvo.isViewOnceCandidate(m)
        if (!m?.message || m.key?.remoteJid === 'status@broadcast') {
          if (viewOnceCandidate) {
            console.warn(`⚠️ [RVO] view-once diabaikan: ${!m?.message ? 'tanpa isi pesan' : 'status broadcast'} (${rvo.describeMessage(m)}) (${maskNumber(number)})`)
          }
          continue
        }

        const msgId = m.key?.id

        if (msgId && m.message) {
          storeMessage(msgId, m.message)
        }

        // 1. Dedup per sesi (RC-4): dua bot di grup yang sama tidak lagi saling menelan pesan.
        if (msgId && isMessageProcessed(number, msgId)) {
          if (viewOnceCandidate) {
            console.warn(`⚠️ [RVO] view-once diabaikan: duplikat (${maskNumber(number)})`)
          }
          continue
        }

        // 2. Sesi yang belum pernah 'open' hanya menerima backlog offline -> abaikan.
        //    Setelah pernah open, pesan tetap diproses agar command tidak hilang saat reconnect.
        if (!session.connectedAt) {
          if (viewOnceCandidate) {
            console.warn(`⚠️ [RVO] view-once diabaikan: sesi belum connectedAt (${maskNumber(number)})`)
          }
          if (msgId) markMessageProcessed(number, msgId)
          continue
        }

        // 3. Ekstrak & validasi timestamp pesan
        const rawTime = m.messageTimestamp
        let msgTimestamp = 0
        if (rawTime) {
          if (typeof rawTime === 'object') {
            if (typeof rawTime.toNumber === 'function') {
              msgTimestamp = rawTime.toNumber()
            } else if (rawTime.low !== undefined) {
              msgTimestamp = rawTime.low >>> 0
            }
          } else {
            msgTimestamp = Number(rawTime) || 0
          }
          if (msgTimestamp > 1e11) {
            msgTimestamp = Math.floor(msgTimestamp / 1000)
          }
        }

        // Tolak pesan tanpa timestamp valid (NaN/0/negatif) karena bukan pesan chat interaktif realtime
        if (!msgTimestamp || isNaN(msgTimestamp) || msgTimestamp <= 0) {
          if (viewOnceCandidate) {
            console.warn(`⚠️ [RVO] view-once diabaikan: timestamp tidak valid (${maskNumber(number)})`)
          }
          if (msgId) markMessageProcessed(number, msgId)
          continue
        }

        const nowSeconds = Math.floor(Date.now() / 1000)

        // 4. Abaikan pesan yang dikirim sebelum bot terhubung (backlog offline).
        // Toleransi 30 detik untuk clock skew antara server dan WhatsApp.
        if (msgTimestamp < session.connectedAt - 30) {
          if (viewOnceCandidate) {
            console.warn(`⚠️ [RVO] view-once diabaikan: dikirim sebelum bot terhubung/restart (${maskNumber(number)})`)
          }
          if (msgId) markMessageProcessed(number, msgId)
          continue
        }

        // 5. RC-4: pesan terlambat TIDAK lagi dibuang. Catat sampel agar terlihat di log.
        const ageSeconds = nowSeconds - msgTimestamp
        if (ageSeconds > 60 && shouldLogLateMessage(number)) {
          console.log(`⏱️ [MSG] Pesan terlambat ${ageSeconds}s tetap diproses (${maskNumber(number)}).`)
        }

        if (msgId) markMessageProcessed(number, msgId)

        const { name: commandName } = peekCommand(peekCommandText(m))
        const priority = isHeavyCommand(commandName) ? 'heavy' : 'light'
        const vip = !!commandName && saweria.isPriorityMessage(m)
        const queueStartedAt = Date.now()

        dispatcher.dispatch(number, {
          priority,
          vip,
          label: commandName || 'text',
          run: async () => {
            const processedMsg = await smsg(conn, m)
            if (!processedMsg) return
            try { rvo.rememberIncoming(processedMsg) } catch (err) {
              console.warn(`⚠️ [RVO] gagal menyimpan view-once: ${maskText(err?.message || err)}`)
            }
            if (commandName) {
              console.log(`📥 [CMD] .${commandName} (${maskNumber(number)}) lane=${priority}`)
            }
            await handleMessage(conn, processedMsg)
            if (commandName) {
              console.log(`✅ [CMD] .${commandName} (${maskNumber(number)}) ${Date.now() - queueStartedAt}ms`)
            }
          }
        }).catch(err => {
          console.error(`❌ [CMD] gagal (${maskNumber(number)}):`, maskText(err?.message || err))
        })
      }
    } catch (err) {
      console.error(`❌ messages.upsert error (${maskNumber(number)}):`, maskText(err?.message || err))
    }
  })

  conn.ev.on('creds.update', async () => {
    if (session.removed) return
    try {
      await saveCreds()

      // Setelah WhatsApp berhasil menautkan perangkat, sesi bukan lagi pending.
      if (session.state?.creds?.registered) {
        session.pendingPairing = false
        session.pairingStage = 'registered'
        if (session.pairingTimeout) clearTimeout(session.pairingTimeout)
        session.pairingTimeout = null
        session.pairingDeadline = 0
      }
    } catch (err) {
      console.error(`❌ saveCreds error (${maskNumber(number)}):`, maskText(err?.message || err))
    }
  })

  conn.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, isNewLogin } = update

    if (session.removed) return

    if (isNewLogin) {
      console.log(`🎉 [Pairing Event] isNewLogin triggered (${maskNumber(number)})`)
      session.pairedAt = Date.now()
      setPairingStatus(number, 'processing', 'Kode pairing diterima! Sedang memproses masuk ke WhatsApp...')
      if (session.state?.creds) {
        session.state.creds.registered = true
        try { await session.saveCreds() } catch {}
      }
      session.pendingPairing = false
      if (session.pairingTimeout) clearTimeout(session.pairingTimeout)
      session.pairingTimeout = null
      session.pairingDeadline = 0
      // Restart ditangani oleh handler CB:iq,,pair-success (single source, guard restartScheduled).
    }

    if (connection === 'open') {
      session.connected = true
      session.needsAction = false
      session.nextRetryAt = 0
      setPairingStatus(number, 'connected', 'WhatsApp berhasil terhubung!')
      const wasConnectedBefore = session.connectedAt > 0
      session.connectedAt = Math.floor(Date.now() / 1000)
      session.reconnecting = false
      session.pendingPairing = false
      session.pairingStage = 'connected'
      if (session.reconnectTimeout) clearTimeout(session.reconnectTimeout)
      if (session.pairingTimeout) clearTimeout(session.pairingTimeout)
      if (session.restartTimer) { clearTimeout(session.restartTimer); session.restartTimer = null }
      if (session.stableTimer) clearTimeout(session.stableTimer)
      session.reconnectTimeout = null
      session.pairingTimeout = null
      session.pairingDeadline = 0
      reconnectScheduler.cancel(number)

      // RC-1: reset counter only after the socket has been stable for a while.
      // A flapping socket therefore keeps its attempt counter and backs off.
      session.stableTimer = setTimeout(() => {
        if (!session.removed && session.connected) {
          if (session.reconnectAttempts > 0) {
            console.log(`🧷 [Connection] Stabil ${STABLE_RESET_MS / 1000}s, reset reconnect counter (${maskNumber(number)} sock=${session.socketId}).`)
          }
          session.reconnectAttempts = 0
          session.outageStartedAt = 0
          session.slowRetry = false
          session.needsAction = false
        }
      }, STABLE_RESET_MS)
      if (typeof session.stableTimer.unref === 'function') session.stableTimer.unref()

      console.log(`✅ Connected to WhatsApp: ${maskNumber(number)} sock=${session.socketId}${wasConnectedBefore ? ' (reconnect)' : ''}`)

      // Follow channel dipindah ke background task setelah 15 detik
      // agar tidak mengganggu antrean paket handshake penautan perangkat yang baru selesai
      setTimeout(() => {
        if (session.connected && !session.removed) {
          autoFollowChannels(conn, number).catch(err => {
            console.log(`ℹ️ [Channel Auto-Follow] (${maskNumber(number)}):`, maskText(err?.message || err))
          })
        }
      }, 15000)
      return
    }

    if (connection === 'close') {
      session.connected = false
      const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode
      const closeReason = maskText(lastDisconnect?.error?.message || lastDisconnect?.reason || 'unknown')
        .replace(/[\r\n]+/g, ' ')
        .slice(0, 200)
      const loggedOut = statusCode === DisconnectReason.loggedOut
      const restartRequired = statusCode === DisconnectReason.restartRequired
      const registered = !!session.state?.creds?.registered
      const uptimeSeconds = session.connectedAt ? Math.max(0, Math.floor(Date.now() / 1000) - session.connectedAt) : 0
      const streamInfo = safeStreamErrorInfo(lastDisconnect?.error)

      // Persist the last close for operator visibility (listSessions/healthz).
      session.lastCloseCode = Number(statusCode) || 0
      session.lastCloseAt = Date.now()
      session.lastCloseReason = closeReason

      // RC-1: always record why the socket went away. Without this line the
      // reconnect cycle was invisible in production logs.
      console.log(`🔌 [Connection] close ${maskNumber(number)} sock=${session.socketId} code=${statusCode || 'unknown'} registered=${registered} wasConnected=${uptimeSeconds}s reason="${closeReason}"${streamInfo ? ` ${streamInfo}` : ''}`)

      // User sengaja menekan PUTUS di dashboard: jangan reconnect otomatis dan JANGAN hapus auth
      if (session.manualDisconnect) {
        console.log(`🔌 Sesi ${maskNumber(number)} dimatikan manual oleh pengguna (kredensial auth aman).`)
        return
      }

      // Saat pairing, WhatsApp sering memicu disconnect (428, 408, 515, connectionClosed) saat bertukar kunci.
      // JANGAN hapus sesi pada event disconnect tersebut — biarkan reconnect agar penautan selesai.
      if (session.pendingPairing) {
        console.log(`🔄 [Pairing] connection.update (${maskNumber(number)}): stage=${session.pairingStage} statusCode=${statusCode || 'unknown'}, registered=${registered}`)
      }

      // 1. Jika pengguna benar-benar log out dari WhatsApp ponsel setelah terhubung (401)
      if (loggedOut && registered) {
        // Proteksi transisi handshake: Jangan hapus jika baru saja menyelesaikan handshake (dalam 30 detik terakhir),
        // karena itu adalah sinyal transisi socket registrasi ke login reconnect, bukan user mengklik logout manual di HP.
        if (session.pairedAt && (Date.now() - session.pairedAt < 30000)) {
          console.log(`🔄 [Pairing] Mengabaikan kode 401 untuk ${maskNumber(number)} karena baru saja handshake (transisi reconnect).`)
        } else {
          console.log(`🗑️ Hapus sesi ${maskNumber(number)}: logged_out_from_device`)
          await removeSession(number, 'logged_out_from_device')
          return
        }
      }

      // 2. Saat sesi dalam tahap penautan (pendingPairing):
      // Jika socket putus SEBELUM handshake bertukar kunci (belum ada pair-success dan belum registered):
      // JANGAN lakukan reconnect, karena kode pairing yang sudah dibuat otomatis hangus di server WhatsApp.
      // Hapus sesi secara bersih agar tidak terjadi loop zombie reconnect.
      // Sebaliknya, jika handshake SUDAH terjadi (session.pairedAt atau registered), izinkan reconnect cepat
      // agar bot menyelesaikan companion login node handshake.
      if (session.pendingPairing) {
        if (loggedOut) {
          console.log(`🗑️ Hapus sesi pairing ${maskNumber(number)}: loggedOut (401)`)
          await removeSession(number, 'pairing_logged_out')
          return
        }

        if (!session.pairedAt && !registered) {
          console.log(`⚠️ Sesi pairing ${maskNumber(number)} terputus sebelum kode dimasukkan (statusCode=${statusCode || 'unknown'}). Menghapus sesi pairing agar tidak terjadi loop zombie.`)
          await removeSession(number, `pairing_dropped_before_handshake_${statusCode || 'unknown'}`)
          return
        }

        console.log(`🔄 [Pairing] Menjaga sesi ${maskNumber(number)} tetap aktif untuk transisi login handshake (statusCode=${statusCode || 'unknown'}). Menjadwalkan reconnect...`)
      } else if (!registered) {
        // Sesi biasa (bukan pairing aktif) yang belum pernah tertaut dan socket terputus
        console.log(`🗑️ Hapus sesi ${maskNumber(number)}: unlinked_and_unregistered (code=${statusCode || 'unknown'})`)
        await removeSession(number, `unlinked_and_unregistered (code=${statusCode || 'unknown'})`)
        return
      }

      // 3. Terminal disconnect reasons must not loop forever. 403/411/440 are
      // genuinely unrecoverable. 500 is NOT terminal: Baileys maps unknown
      // stream errors (e.g. <ack/>) to badSession (500), so it is retried.
      // Auth is preserved so an operator can inspect/re-pair deliberately.
      if (registered && !loggedOut && !session.pendingPairing && classifyDisconnect(statusCode) === 'terminal') {
        markNeedsAction(number, session, {
          code: statusCode,
          reason: terminalStatusReason(statusCode) || 'terminal',
          outageMs: session.outageStartedAt ? Date.now() - session.outageStartedAt : 0
        })
        return
      }

      // Sesi yang sudah terdaftar ATAU sedang pending pairing: coba reconnect.
      if (session.reconnecting) return

      // Reconnect sangat cepat (500ms) jika restartRequired (515), saat pendingPairing,
      // atau baru saja handshake paired, agar tidak kehilangan window pertukaran kunci.
      const isFreshPair = session.pairedAt && (Date.now() - session.pairedAt < 30000)
      const fastReconnect = !!(restartRequired || session.pendingPairing || isFreshPair)
      scheduleReconnect(number, session, { fast: fastReconnect })
    }
  })

  return session
}

async function startSession(number, options = {}) {
  number = cleanNumber(number)
  if (!isValidNumber(number)) throw new Error('Nomor WhatsApp tidak valid.')

  // RC-1 single-flight: concurrent start attempts for the same number reuse
  // one initialization promise and therefore one socket.
  const inFlight = sessionStarts.get(number)
  if (inFlight) return inFlight

  const job = _startSession(number, options).finally(() => {
    if (sessionStarts.get(number) === job) sessionStarts.delete(number)
  })
  sessionStarts.set(number, job)
  return job
}

/**
 * Summarise a Baileys stream-error node without dumping payloads.
 * Example output: raw=tag:stream:error code:- child:ack
 */
function safeStreamErrorInfo(error) {
  try {
    const data = error?.data
    if (!data || typeof data !== 'object') return ''
    const clean = (value, max = 40) => String(value || '').replace(/[^\w:-]/g, '').slice(0, max)
    // Raw WebSocket close event (428 Connection Terminated): show close code/reason.
    if (data.closeCode !== undefined || data.closeReason !== undefined) {
      const code = Number(data.closeCode)
      return `ws=code:${Number.isFinite(code) ? code : '-'} reason:${clean(data.closeReason, 80) || '-'}`
    }
    const tag = clean(data.tag)
    const code = clean(data.attrs?.code)
    const children = Array.isArray(data.content)
      ? data.content.map(child => {
          const childTag = clean(child?.tag)
          if (!childTag) return ''
          const childClass = clean(child?.attrs?.class)
          return childClass ? `${childTag}[class:${childClass}]` : childTag
        }).filter(Boolean).slice(0, 4)
      : []
    if (!tag && !code && children.length === 0) return ''
    return `raw=tag:${tag || '-'} code:${code || '-'} child:${children.join('|') || '-'}`
  } catch {
    return ''
  }
}

/**
 * Stop automatic recovery and ask an operator to act. Credentials are kept.
 */
function markNeedsAction(number, session, { code, reason, outageMs } = {}) {
  if (!session) return
  session.reconnecting = false
  session.slowRetry = false
  session.needsAction = true
  session.nextRetryAt = 0
  session.lastCloseCode = Number(code) || session.lastCloseCode || 0
  session.lastCloseAt = Date.now()
  session.lastCloseReason = maskText(reason || 'needs_action').replace(/[\r\n]+/g, ' ').slice(0, 200)

  const humanReason = reason || 'needs_action'
  setPairingStatus(number, 'failed', `Koneksi dihentikan (${humanReason}). Kredensial auth dipertahankan.`, humanReason)
  console.log(`⛔ [Connection] Auto-reconnect dihentikan untuk ${maskNumber(number)}: ${humanReason} (code=${code || 'unknown'}, outage=${Math.round((outageMs || 0) / 60000)}m). Auth TIDAK dihapus.`)

  try {
    alertManager.alert({
      type: 'session_needs_action',
      number,
      code: Number(code) || 0,
      reason: humanReason,
      attempts: session.reconnectAttempts,
      outageMs: outageMs || 0
    })
  } catch { }
}

/**
 * Plan and enqueue the next reconnect for a session.
 *
 * Fast phase: exponential backoff (1s..30s) for the first N attempts.
 * Slow phase: every 5 minutes, so a long WhatsApp/Railway outage self-heals.
 * Give up after 30 minutes without a stable connection and alert an operator.
 */
function scheduleReconnect(number, session, options = {}) {
  if (!session || session.removed || session.manualDisconnect) return

  const now = Date.now()
  if (!session.outageStartedAt) session.outageStartedAt = now

  const plan = planReconnect({
    now,
    attempts: session.reconnectAttempts,
    outageStartedAt: session.outageStartedAt,
    fast: options.fast === true,
    fastAttempts: RECONNECT_FAST_ATTEMPTS,
    slowRetryMs: RECONNECT_SLOW_INTERVAL_MS,
    giveUpMs: RECONNECT_GIVEUP_MS
  })

  session.reconnectAttempts = plan.attempts
  session.slowRetry = plan.slow
  session.nextRetryAt = plan.nextRetryAt

  if (plan.giveUp) {
    markNeedsAction(number, session, {
      code: session.lastCloseCode,
      reason: 'auto_reconnect_timeout',
      outageMs: plan.outageMs
    })
    return
  }

  session.reconnecting = true
  console.log(`🔁 [Connection] Reconnect ${maskNumber(number)} dalam ${plan.delayMs}ms (attempt=${plan.attempts}, phase=${plan.phase}${plan.slow ? ', slow' : ''}).`)

  if (session.reconnectTimeout) clearTimeout(session.reconnectTimeout)
  session.reconnectTimeout = setTimeout(() => {
    session.reconnectTimeout = null
    if (!session || session.removed || session.manualDisconnect) return
    const accepted = reconnectScheduler.enqueue(number, () => runReconnect(number, session, options))
    if (!accepted) {
      console.log(`ℹ️ [Connection] Reconnect ${maskNumber(number)} sudah dalam antrean; permintaan ganda diabaikan.`)
    }
  }, plan.delayMs)
  if (typeof session.reconnectTimeout.unref === 'function') session.reconnectTimeout.unref()
}

/**
 * Replace a dead socket with a fresh one. Runs under the global scheduler so a
 * deploy cannot start every handshake at the same time.
 */
async function runReconnect(number, session, options = {}) {
  if (!session || session.removed || session.manualDisconnect) return

  const current = sessions.get(number)
  if (current && current !== session && current.connected) return

  const keepPendingPairing = session.pendingPairing && !session.pairedAt
  const preservedDeadline = keepPendingPairing ? (session.pairingDeadline || 0) : 0
  const nextAttempt = session.reconnectAttempts
  const outageStartedAt = session.outageStartedAt
  const slowRetry = session.slowRetry
  session.pairingTimeout = null
  session.pairingDeadline = 0

  // Close the old socket properly (listeners + timers are cleaned up).
  session.removed = true
  await safeCloseSocket(session.conn, session)
  if (sessions.get(number) === session) sessions.delete(number)

  try {
    const newSession = await startSession(number, {
      pendingPairing: keepPendingPairing,
      pairedAt: session.pairedAt,
      reconnectAttempts: nextAttempt,
      outageStartedAt,
      slowRetry
    })

    newSession.lastCloseCode = session.lastCloseCode
    newSession.lastCloseAt = session.lastCloseAt
    newSession.lastCloseReason = session.lastCloseReason

    // Re-arm the pairing deadline on the fresh session instead of moving
    // an already-cleared timer handle (which would silently die).
    if (keepPendingPairing && preservedDeadline > Date.now() && !newSession.pairedAt && !newSession.connected) {
      const remaining = preservedDeadline - Date.now()
      newSession.pairingDeadline = preservedDeadline
      newSession.pairingTimeout = setTimeout(() => {
        const active = sessions.get(number)
        if (active && !active.connected && !active.state?.creds?.registered) {
          removeSession(number, 'pairing_timeout').catch(() => {})
        }
      }, remaining)
      if (typeof newSession.pairingTimeout.unref === 'function') newSession.pairingTimeout.unref()
    }
  } catch (err) {
    console.error(`❌ Gagal reconnect sesi ${maskNumber(number)}:`, maskText(err?.message || err))
    // Keep the session visible (and retry later) instead of silently dropping it.
    session.removed = false
    session.conn = null
    sessions.set(number, session)
    scheduleReconnect(number, session, options)
  }
}

function pairingError(code, message, statusCode = 400) {
  const err = new Error(message)
  err.code = code
  err.statusCode = statusCode
  return err
}

/**
 * RC-3: request a pairing code but abort as soon as the socket/session dies,
 * instead of waiting for the full timeout on a dead socket.
 */
function waitForPairingCode(session, number, timeoutMs) {
  let dropTimer = null
  let timeoutTimer = null

  const dropPromise = new Promise((_, reject) => {
    dropTimer = setInterval(() => {
      if (session.removed || sessions.get(number) !== session) {
        reject(pairingError('PAIRING_SOCKET_CLOSED', 'Koneksi pairing terputus sebelum kode diterima. Silakan coba lagi.'))
      }
    }, 250)
    if (typeof dropTimer.unref === 'function') dropTimer.unref()
  })

  const timeoutPromise = new Promise((_, reject) => {
    timeoutTimer = setTimeout(() => {
      reject(pairingError('PAIRING_CODE_TIMEOUT', `Permintaan pairing code ke WhatsApp timeout (${Math.round(timeoutMs / 1000)}s). Silakan coba lagi.`))
    }, timeoutMs)
    if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref()
  })

  return Promise.race([
    session.conn.requestPairingCode(number),
    dropPromise,
    timeoutPromise
  ]).finally(() => {
    if (dropTimer) clearInterval(dropTimer)
    if (timeoutTimer) clearTimeout(timeoutTimer)
  })
}

async function requestPairing(phoneNumber) {
  const number = cleanNumber(phoneNumber)
  if (!isValidNumber(number)) {
    throw pairingError('INVALID_NUMBER', 'Nomor WhatsApp tidak valid. Gunakan format internasional, misalnya 628xxxxxxxxxx.')
  }

  // RC-3 single-flight pairing per number.
  if (pairingLocks.has(number)) return pairingLocks.get(number)

  const job = (async () => {
    let session = null
    const startedAt = Date.now()
    try {
      const existing = sessions.get(number)
      const authPath = getSessionPath(number)
      const authExists = fs.existsSync(authPath)
      const creds = authExists ? await authState.readCreds(AUTH_ROOT, number) : null
      const diskRegistered = creds?.registered === true
      const memRegistered = existing?.state?.creds?.registered === true

      // RC-2: a registered session must NEVER be wiped by a new pairing request.
      // This was the exact race that destroyed valid credentials while reconnecting.
      if (diskRegistered || memRegistered) {
        console.log(`🔒 [Pairing] Menolak pairing ${maskNumber(number)}: kredensial terdaftar masih ada (connected=${!!existing?.connected}).`)
        throw pairingError(
          'PAIRING_ALREADY_LINKED',
          'Nomor ini sudah tertaut. Putuskan/hapus sesi lama terlebih dahulu jika ingin menautkan ulang.'
        )
      }

      // Only non-registered leftovers are cleaned, serialized per number.
      if (existing) {
        console.log(`🧹 [Pairing] Membersihkan sesi belum-tertaut dari memory (${maskNumber(number)}).`)
        existing.removed = true
        await safeCloseSocket(existing.conn, existing)
        sessions.delete(number)
      }
      sessionStarts.delete(number)
      reconnectScheduler.cancel(number)

      if (authExists) {
        const quarantined = await authLocks.withLock(number, () =>
          authState.quarantineAuthState(AUTH_ROOT, number, 'fresh_pairing_request', { allowRegistered: false })
        )
        if (quarantined.moved) {
          console.log(`🧹 [Pairing] Auth belum-tertaut dikarantina untuk ${maskNumber(number)}.`)
        } else if (quarantined.reason === 'protected_registered') {
          // Should not happen (checked above), but never delete in doubt.
          throw pairingError('PAIRING_ALREADY_LINKED', 'Nomor ini sudah tertaut. Putuskan/hapus sesi lama terlebih dahulu.')
        }
      }

      // RC-3: bounded readiness window (default 6s) + one retry. Worst case
      // 6s + 2s + 6s + 18s code = ~32s, safely below the Web 40s timeout.
      let attempt = 0
      while (true) {
        attempt++
        session = await startSession(number, { pendingPairing: true })
        session.pairingStage = 'socket_ready_wait'

        let socketReady = false
        const maxPolls = Math.max(10, Math.ceil(PAIRING_SOCKET_READY_MS / 100))
        for (let i = 0; i < maxPolls; i++) {
          if (session.removed || sessions.get(number) !== session) break
          if (session.conn?.ws?.isOpen) { socketReady = true; break }
          await new Promise(resolve => setTimeout(resolve, 100))
        }
        await new Promise(resolve => setTimeout(resolve, 300))

        if (socketReady && !session.removed && sessions.get(number) === session) break

        console.log(`⚠️ [Pairing] Socket belum siap (percobaan ${attempt}/${MAX_PAIRING_SOCKET_ATTEMPTS}) untuk ${maskNumber(number)}.`)
        await removeSession(number, 'pairing_socket_not_ready_retry')
        if (attempt >= MAX_PAIRING_SOCKET_ATTEMPTS) {
          throw pairingError('PAIRING_SOCKET_NOT_READY', 'Koneksi pairing ditutup sebelum kode dibuat. Silakan coba lagi.')
        }
        await new Promise(resolve => setTimeout(resolve, PAIRING_SOCKET_RETRY_DELAY_MS))
      }

      session.pairingStage = 'code_requested'
      const code = await waitForPairingCode(session, number, PAIRING_CODE_TIMEOUT_MS)
      if (!code) {
        throw pairingError('PAIRING_CODE_EMPTY', 'WhatsApp belum memberikan pairing code. Coba generate ulang beberapa detik lagi.')
      }

      // Mulai hitung masa berlaku kode SETELAH kode berhasil didapatkan
      session.pairingStage = 'awaiting_code'
      if (session.pairingTimeout) clearTimeout(session.pairingTimeout)
      session.pairingDeadline = Date.now() + PAIRING_TIMEOUT_MS
      session.pairingTimeout = setTimeout(() => {
        const current = sessions.get(number)
        if (current && !current.connected && !current.state?.creds?.registered) {
          removeSession(number, 'pairing_timeout').catch(err => console.error(err))
        }
      }, PAIRING_TIMEOUT_MS)

      setPairingStatus(number, 'waiting', 'Menunggu input kode di WhatsApp HP Anda...')
      console.log(`🔑 [Pairing] Kode diterbitkan untuk ${maskNumber(number)} dalam ${Date.now() - startedAt}ms (sock=${session.socketId}).`)

      return { code, number }
    } catch (err) {
      const code = err?.code || 'PAIRING_FAILED'
      setPairingStatus(number, 'failed', err?.message || 'Gagal memproses kode pairing.', code)
      // RC-2: cleanup is quarantine-only and refuses registered credentials.
      // Only clean up when the failed session is still the one registered in
      // memory, otherwise a live registered socket could be torn down.
      if (session && sessions.get(number) === session) {
        await removeSession(number, `pairing_request_failed:${code}`)
      }
      throw err
    }
  })()

  pairingLocks.set(number, job)
  try {
    return await job
  } finally {
    pairingLocks.delete(number)
  }
}

async function cleanupUnregisteredAuthFolders() {
  const entries = fs.readdirSync(AUTH_ROOT, { withFileTypes: true })
    .filter(x => x.isDirectory() && isValidNumber(x.name))

  const now = Date.now()
  for (const entry of entries) {
    const dir = path.join(AUTH_ROOT, entry.name)
    let registered = false
    let ageMs = 0
    try {
      const creds = JSON.parse(await fs.promises.readFile(path.join(dir, 'creds.json'), 'utf8'))
      registered = creds?.registered === true
      const st = await fs.promises.stat(dir)
      ageMs = now - st.mtimeMs
    } catch {
      registered = false
    }

    // RC-2: do not destroy an in-progress pairing (recent folder) on boot;
    // quarantine instead of permanent rm.
    if (!registered) {
      if (ageMs > 0 && ageMs < 5 * 60 * 1000) {
        console.log(`⏭️ [Auth] Lewati folder pairing baru (<5 menit): ${maskNumber(entry.name)}`)
        continue
      }
      const result = await authState.quarantineAuthState(AUTH_ROOT, entry.name, 'startup_unregistered', { allowRegistered: false })
      if (result.moved) {
        console.log(`🧹 Auth pairing belum tertaut dikarantina: ${maskNumber(entry.name)}`)
      }
    }
  }

  try {
    const removed = await pruneAuthTrash()
    if (removed > 0) console.log(`🧹 ${removed} folder karantina auth lama dibersihkan.`)
  } catch { }
}

async function connectExistingSessions() {
  await cleanupUnregisteredAuthFolders()

  const entries = fs.readdirSync(AUTH_ROOT, { withFileTypes: true })
    .filter(x => x.isDirectory() && isValidNumber(x.name))
    .map(x => x.name)

  for (let i = 0; i < entries.length; i++) {
    const number = entries[i]
    try {
      await startSession(number)
    } catch (err) {
      console.warn(`⚠️ Startup session skipped (${maskNumber(number)}):`, maskText(err?.message || err))
    }
    // Beri jeda bertahap agar 30+ sesi tidak membebani CPU/Disk Railway secara bersamaan
    if (i < entries.length - 1) {
      await new Promise(resolve => setTimeout(resolve, 350))
    }
  }

  console.log(entries.length === 0
    ? 'ℹ️ Belum ada sesi WhatsApp. Tambahkan nomor dari Xevo Dashboard.'
    : `ℹ️ Memuat ${entries.length} sesi WhatsApp...`)
}

// Pre-warm versi WhatsApp Web di background agar pairing request pertama langsung instan
getCachedWaVersion().catch(() => {})
connectExistingSessions().catch(err => console.error('❌ Startup error:', maskText(err?.message || err)))

/**
 * RC-1: graceful shutdown so Railway redeploys do not leave half-written
 * creds.json files behind.
 */
async function shutdown(signal = 'SIGTERM') {
  engineShuttingDown = true
  console.log(`🛑 [Engine] ${signal} diterima. Menutup ${sessions.size} sesi...`)
  reconnectScheduler.stop()
  for (const [number, session] of [...sessions.entries()]) {
    session.removed = true
    try { await session.saveCreds() } catch { }
    await safeCloseSocket(session.conn, session)
    console.log(`🔌 [Engine] Sesi ditutup: ${maskNumber(number)}`)
  }
  sessions.clear()
  try { await alertManager.flush() } catch { }
  alertManager.stop()
  if (dedupSweepTimer) clearInterval(dedupSweepTimer)
  if (loopDelayResetTimer) clearInterval(loopDelayResetTimer)
  console.log('🛑 [Engine] Semua sesi ditutup dengan aman.')
}

if (require.main === module) {
  process.on('SIGTERM', () => shutdown('SIGTERM').finally(() => process.exit(0)))
  process.on('SIGINT', () => shutdown('SIGINT').finally(() => process.exit(0)))
}

module.exports = {
  requestPairing,
  getPairingStatus,
  startSession,
  listSessions,
  getRuntimeStats,
  connectExistingSessions,
  removeSession,
  disconnectSession,
  reconnectSession,
  shutdown,
  pickSaweriaSession,
  sendSaweriaTarget,
  notifySaweriaOwner
}
