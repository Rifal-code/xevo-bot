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
  ubuntu: (name = 'Chrome') => ['Ubuntu', name, '22.04.4']
}
const pino = require('pino')
const { Boom } = require('@hapi/boom')
const { smsg, makeWASocket: makeWASocketSimple } = require('./lib/msg.js')
const { installConsoleGuards, maskNumber, maskText, flushSuppressedCounts } = require('./lib/log-redact.js')
const { isTerminalStatus, terminalStatusReason, computeBackoffMs, STABLE_RESET_MS } = require('./lib/reconnect-policy.js')
const authState = require('./lib/auth-state.js')
const { getDispatcher, isHeavyCommand, normalizeCommand } = require('./lib/task-queue.js')
let handleMessage = require('./Xevo.js')

// RC-5: suppress libsignal key material (rootKey/chainKey/privKey) from logs.
installConsoleGuards()

process.on('uncaughtException', (err) => {
  console.error('⚠️ [Engine uncaughtException]:', maskText(err?.message || err))
})
process.on('unhandledRejection', (reason) => {
  console.error('⚠️ [Engine unhandledRejection]:', maskText(reason?.message || reason))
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

const SERVER_BOOT_TIME = Math.floor(Date.now() / 1000)
const sessions = new Map()
const sessionStarts = new Map() // single-flight startSession per number (RC-1)
const pairingLocks = new Map()
const pairingStatusMap = new Map()
const messageStore = new Map() // Cache pesan untuk menangani retry/pre-key WhatsApp E2EE
const authLocks = authState.createAuthLocks() // serialized auth mutations (RC-2)
let engineShuttingDown = false

// Cache & persist ID pesan untuk mencegah replay / duplikasi saat restart atau redeploy
const processedMsgIds = new Set()

try {
  const fileToRead = fs.existsSync(PROCESSED_MSGS_FILE)
    ? PROCESSED_MSGS_FILE
    : (fs.existsSync(path.join(DATA_DIR, 'processed_msgs.json')) ? path.join(DATA_DIR, 'processed_msgs.json') : null)

  if (fileToRead) {
    const raw = JSON.parse(fs.readFileSync(fileToRead, 'utf8'))
    if (Array.isArray(raw)) {
      for (const id of raw.slice(-3000)) processedMsgIds.add(id)
    }
  }
} catch { }

let saveProcessedMsgTimeout = null
function persistProcessedMsgIds() {
  if (saveProcessedMsgTimeout) return
  saveProcessedMsgTimeout = setTimeout(async () => {
    saveProcessedMsgTimeout = null
    try {
      const arr = Array.from(processedMsgIds).slice(-2000)
      await fs.promises.writeFile(PROCESSED_MSGS_FILE, JSON.stringify(arr), 'utf8')
    } catch { }
  }, 5000)
}

function storeMessage(keyId, message) {
  if (!keyId || !message) return
  if (messageStore.size > 2500) {
    const firstKey = messageStore.keys().next().value
    messageStore.delete(firstKey)
  }
  messageStore.set(keyId, message)
}

function isMessageProcessed(number, id) {
  if (!id) return false
  // New entries are scoped per bot number; legacy bare IDs are still honoured
  // temporarily so a rolling deploy does not replay old messages.
  return processedMsgIds.has(`${number}:${id}`) || processedMsgIds.has(id)
}

function markMessageProcessed(number, id) {
  if (!id) return
  if (processedMsgIds.size > 3000) {
    const firstKey = processedMsgIds.values().next().value
    processedMsgIds.delete(firstKey)
  }
  processedMsgIds.add(`${number}:${id}`)
  persistProcessedMsgIds()
}

const PAIRING_TIMEOUT_MS = Number(process.env.PAIRING_TIMEOUT_MS || 240000)
const PAIRING_CODE_TIMEOUT_MS = Number(process.env.PAIRING_CODE_TIMEOUT_MS || 18000)
const PAIRING_SOCKET_READY_MS = Number(process.env.PAIRING_SOCKET_READY_MS || 6000)
const PAIRING_SOCKET_RETRY_DELAY_MS = Number(process.env.PAIRING_SOCKET_RETRY_DELAY_MS || 2000)
const MAX_PAIRING_SOCKET_ATTEMPTS = 2
const MAX_RECONNECT_ATTEMPTS = Number(process.env.MAX_RECONNECT_ATTEMPTS || 5)
// Reasons that are allowed to quarantine credentials marked registered=true.
const AUTH_REMOVE_REASONS = new Set(['user_delete', 'logged_out_from_device'])
const dispatcher = getDispatcher()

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
      msg.viewOnceMessage?.message ||
      msg.viewOnceMessageV2?.message ||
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

function sessionInfo(number) {
  const item = sessions.get(number)
  return {
    number,
    connected: !!item?.connected,
    registered: !!item?.state?.creds?.registered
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

  return await startSession(number)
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
  fs.mkdirSync(authPath, { recursive: true })

  const { state, saveCreds } = await useMultiFileAuthState(authPath)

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
    browser: Browsers.ubuntu('Chrome'),
    auth: state,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: true,
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
    keepAliveIntervalMs: 45000, // 45 detik: toleran terhadap jeda paket WhatsApp server saat pairing
    retryRequestDelayMs: 350,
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

  // Hook sendMessage agar pesan yang dikirim bot disimpan untuk permintaan retry E2EE WhatsApp HP
  const originalSendMessage = conn.sendMessage.bind(conn)
  conn.sendMessage = async (...args) => {
    const res = await originalSendMessage(...args)
    if (res?.key?.id) {
      if (res.message) storeMessage(res.key.id, res.message)
      markMessageProcessed(number, res.key.id)
    }
    return res
  }

  session.conn = conn
  sessions.set(number, session)

  conn.ev.on('messages.upsert', async (chatUpdate) => {
    try {
      // Abaikan sync riwayat pesan lama / app state sync (hanya terima 'notify' realtime)
      if (chatUpdate.type !== 'notify') return

      for (const m of chatUpdate.messages || []) {
        if (!m?.message || m.key?.remoteJid === 'status@broadcast') continue

        const msgId = m.key?.id

        if (msgId && m.message) {
          storeMessage(msgId, m.message)
        }

        // 1. Dedup per sesi (RC-4): dua bot di grup yang sama tidak lagi saling menelan pesan.
        if (msgId && isMessageProcessed(number, msgId)) {
          continue
        }

        // 2. Sesi yang belum pernah 'open' hanya menerima backlog offline -> abaikan.
        //    Setelah pernah open, pesan tetap diproses agar command tidak hilang saat reconnect.
        if (!session.connectedAt) {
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
          if (msgId) markMessageProcessed(number, msgId)
          continue
        }

        const nowSeconds = Math.floor(Date.now() / 1000)

        // 4. Abaikan pesan yang dikirim sebelum bot terhubung (backlog offline).
        // Toleransi 30 detik untuk clock skew antara server dan WhatsApp.
        if (msgTimestamp < session.connectedAt - 30) {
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
        const queueStartedAt = Date.now()

        dispatcher.dispatch(number, {
          priority,
          label: commandName || 'text',
          run: async () => {
            const processedMsg = await smsg(conn, m)
            if (!processedMsg) return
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

      // RC-1: reset counter only after the socket has been stable for a while.
      // A flapping socket therefore keeps its attempt counter and backs off.
      session.stableTimer = setTimeout(() => {
        if (!session.removed && session.connected) {
          if (session.reconnectAttempts > 0) {
            console.log(`🧷 [Connection] Stabil ${STABLE_RESET_MS / 1000}s, reset reconnect counter (${maskNumber(number)} sock=${session.socketId}).`)
          }
          session.reconnectAttempts = 0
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

      // RC-1: always record why the socket went away. Without this line the
      // reconnect cycle was invisible in production logs.
      console.log(`🔌 [Connection] close ${maskNumber(number)} sock=${session.socketId} code=${statusCode || 'unknown'} registered=${registered} wasConnected=${uptimeSeconds}s reason="${closeReason}"`)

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

      // 3. RC-1: terminal disconnect reasons must not loop forever.
      // Auth is preserved so an operator can inspect/re-pair deliberately.
      if (registered && !loggedOut && !session.pendingPairing && isTerminalStatus(statusCode)) {
        const reason = terminalStatusReason(statusCode)
        session.reconnecting = false
        setPairingStatus(number, 'failed', `Koneksi dihentikan (${reason}). Kredensial auth dipertahankan.`, reason)
        console.log(`⛔ [Connection] Reconnect otomatis dihentikan untuk ${maskNumber(number)}: ${reason} (code=${statusCode}). Auth TIDAK dihapus.`)
        return
      }

      // Sesi yang sudah terdaftar ATAU sedang pending pairing: coba reconnect
      if (session.reconnecting) return
      session.reconnecting = true
      session.reconnectAttempts += 1

      if (session.reconnectAttempts > MAX_RECONNECT_ATTEMPTS) {
        console.log(`⏸️ Reconnect otomatis dijeda untuk ${maskNumber(number)} setelah ${MAX_RECONNECT_ATTEMPTS} percobaan. Kredensial auth tetap disimpan.`)
        session.reconnecting = false
        setPairingStatus(number, 'failed', 'Koneksi tidak stabil. Kredensial auth dipertahankan untuk reconnect manual.', 'max_reconnect_attempts')
        return
      }

      // Reconnect sangat cepat (500ms) jika restartRequired (515), saat pendingPairing, atau baru saja handshake paired,
      // agar tidak kehilangan window pertukaran kunci dari WhatsApp HP.
      const isFreshPair = session.pairedAt && (Date.now() - session.pairedAt < 30000)
      const fastReconnect = !!(restartRequired || session.pendingPairing || isFreshPair)
      const reconnectDelay = computeBackoffMs(session.reconnectAttempts, { fast: fastReconnect })

      console.log(`🔁 [Connection] Reconnect ${maskNumber(number)} dalam ${reconnectDelay}ms (attempt=${session.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS}${fastReconnect ? ', fast' : ''}).`)

      if (session.reconnectTimeout) clearTimeout(session.reconnectTimeout)
      session.reconnectTimeout = setTimeout(async () => {
        if (session.removed || session.manualDisconnect) return
        const keepPendingPairing = session.pendingPairing && !session.pairedAt
        const preservedDeadline = keepPendingPairing ? (session.pairingDeadline || 0) : 0
        const nextAttempt = session.reconnectAttempts
        session.pairingTimeout = null
        session.pairingDeadline = 0

        // Tutup soket lama dengan benar (listener + timer ikut dibersihkan).
        session.removed = true
        await safeCloseSocket(session.conn, session)
        sessions.delete(number)

        try {
          const newSession = await startSession(number, {
            pendingPairing: keepPendingPairing,
            pairedAt: session.pairedAt,
            reconnectAttempts: nextAttempt
          })
          // Re-arm the pairing deadline on the fresh session instead of moving
          // an already-cleared timer handle (which would silently die).
          if (keepPendingPairing && preservedDeadline > Date.now() && !newSession.pairedAt && !newSession.connected) {
            const remaining = preservedDeadline - Date.now()
            newSession.pairingDeadline = preservedDeadline
            newSession.pairingTimeout = setTimeout(() => {
              const current = sessions.get(number)
              if (current && !current.connected && !current.state?.creds?.registered) {
                removeSession(number, 'pairing_timeout').catch(() => {})
              }
            }, remaining)
            if (typeof newSession.pairingTimeout.unref === 'function') newSession.pairingTimeout.unref()
          }
        } catch (err) {
          console.error(`❌ Gagal reconnect sesi ${maskNumber(number)}:`, maskText(err?.message || err))
          if (nextAttempt < MAX_RECONNECT_ATTEMPTS) {
            const delay = computeBackoffMs(nextAttempt + 1)
            console.log(`🔁 [Connection] Retry start ulang ${maskNumber(number)} dalam ${delay}ms (attempt=${nextAttempt + 1}/${MAX_RECONNECT_ATTEMPTS}).`)
            const retryTimer = setTimeout(() => {
              if (sessions.has(number)) return
              startSession(number, {
                pendingPairing: keepPendingPairing,
                pairedAt: session.pairedAt,
                reconnectAttempts: nextAttempt + 1
              }).catch(e => console.error(`❌ Retry reconnect gagal ${maskNumber(number)}:`, maskText(e?.message || e)))
            }, delay)
            if (typeof retryTimer.unref === 'function') retryTimer.unref()
          }
        }
      }, reconnectDelay)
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
    const removed = await authState.cleanupQuarantine(AUTH_ROOT)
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
  for (const [number, session] of [...sessions.entries()]) {
    session.removed = true
    try { await session.saveCreds() } catch { }
    await safeCloseSocket(session.conn, session)
    console.log(`🛑 [Engine] Sesi ditutup: ${maskNumber(number)}`)
  }
  sessions.clear()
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
  connectExistingSessions,
  removeSession,
  disconnectSession,
  reconnectSession,
  shutdown
}
