/*
  Xevo Bot multi-session pairing
  Each WhatsApp number gets its own auth folder under ./auth/<number>.
*/
const fs = require('fs')
const path = require('path')
const baileys = require('@whiskeysockets/baileys')
const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, fetchLatestWaWebVersion } = baileys
const Browsers = baileys.Browsers || {
  windows: (name = 'Chrome') => ['Windows', name, '10.0.22631'],
  ubuntu: (name = 'Chrome') => ['Ubuntu', name, '22.04.4']
}
const pino = require('pino')
const { Boom } = require('@hapi/boom')
const { smsg, makeWASocket: makeWASocketSimple } = require('./lib/msg.js')
let handleMessage = require('./Xevo.js')

// Filter error berisik dari libsignal internal (Bad MAC / MessageCounterError / ratchet failure)
// agar tidak mencemari log Railway dan tidak memicu warning merah palsu.
const _origConsoleError = console.error
const _origConsoleWarn = console.warn

console.error = function (...args) {
  const msg = args.map(a => (a && a.stack ? a.stack : String(a || ''))).join(' ')
  if (
    msg.includes('Bad MAC') ||
    msg.includes('MessageCounterError') ||
    msg.includes('Failed to decrypt message with any known session') ||
    msg.includes('session_cipher.js') ||
    msg.includes('queue_job.js') ||
    msg.includes('Session error:')
  ) {
    return
  }
  _origConsoleError.apply(console, args)
}

console.warn = function (...args) {
  const msg = args.map(a => String(a || '')).join(' ')
  if (msg.includes('Failed to newsletter follow, unexpected response structure')) {
    return
  }
  _origConsoleWarn.apply(console, args)
}

process.on('uncaughtException', (err) => {
  console.error('⚠️ [Engine uncaughtException]:', err?.message || err)
})
process.on('unhandledRejection', (reason) => {
  console.error('⚠️ [Engine unhandledRejection]:', reason?.message || reason)
})

const AUTH_ROOT = path.join(__dirname, 'auth')
const DATA_DIR = path.join(__dirname, 'data')
// Simpan di AUTH_ROOT agar persisten di Railway Volume (/app/auth) saat restart/redeploy
const PROCESSED_MSGS_FILE = path.join(AUTH_ROOT, 'processed_msgs.json')

if (!fs.existsSync(AUTH_ROOT)) fs.mkdirSync(AUTH_ROOT, { recursive: true })
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true })

const SERVER_BOOT_TIME = Math.floor(Date.now() / 1000)
const sessions = new Map()
const pairingLocks = new Map()
const pairingStatusMap = new Map()
const messageStore = new Map() // Cache pesan untuk menangani retry/pre-key WhatsApp E2EE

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

function isMessageProcessed(id) {
  return processedMsgIds.has(id)
}

function markMessageProcessed(id) {
  if (!id) return
  if (processedMsgIds.size > 3000) {
    const firstKey = processedMsgIds.values().next().value
    processedMsgIds.delete(firstKey)
  }
  processedMsgIds.add(id)
  persistProcessedMsgIds()
}

const PAIRING_TIMEOUT_MS = Number(process.env.PAIRING_TIMEOUT_MS || 240000)
const MAX_RECONNECT_ATTEMPTS = Number(process.env.MAX_RECONNECT_ATTEMPTS || 5)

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
      console.log(`📢 Berhasil follow channel: ${jid} | akun ${number}`)
    } catch (err) {
      const msg = String(err?.message || err || '')
      // WhatsApp melempar 'unexpected response structure' jika akun sudah follow channel tersebut sebelumnya
      if (msg.includes('unexpected response structure') || msg.includes('already following')) {
        markChannelFollowed(number, jid)
        console.log(`ℹ️ Akun ${number} sudah terdaftar mengikuti channel ${jid}`)
      } else {
        console.log(`ℹ️ Lewati follow channel ${jid} untuk ${number}: ${msg.slice(0, 150)}`)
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

async function safeCloseSocket(conn) {
  if (!conn) return
  try {
    if (conn.ev?.removeAllListeners) conn.ev.removeAllListeners()
    if (typeof conn.end === 'function') {
      conn.end(undefined)
    } else if (conn.ws?.close) {
      conn.ws.close()
    }
  } catch { }
}

async function disconnectSession(number) {
  number = cleanNumber(number)
  const session = sessions.get(number)

  if (session) {
    session.manualDisconnect = true
    session.connected = false
    session.reconnecting = false
    if (session.reconnectTimeout) clearTimeout(session.reconnectTimeout)
    if (session.pairingTimeout) clearTimeout(session.pairingTimeout)
    await safeCloseSocket(session.conn)
  }

  sessions.delete(number)
  pairingLocks.delete(number)
  console.log(`🔌 Sesi diputus sementara (kredensial auth dipertahankan): ${number}`)
}

async function reconnectSession(number) {
  number = cleanNumber(number)
  const authPath = getSessionPath(number)
  const credsPath = path.join(authPath, 'creds.json')

  let hasCreds = false
  try {
    const creds = JSON.parse(await fs.promises.readFile(credsPath, 'utf8'))
    hasCreds = creds?.registered === true
  } catch {
    hasCreds = false
  }

  if (!hasCreds) {
    throw new Error('Kredensial sesi tidak ditemukan di server. Silakan tautkan ulang nomor.')
  }

  const old = sessions.get(number)
  if (old) {
    old.removed = true
    await safeCloseSocket(old.conn)
    sessions.delete(number)
  }

  return await startSession(number)
}

async function removeSession(number, reason = 'unknown') {
  number = cleanNumber(number)
  const session = sessions.get(number)
  const authPath = getSessionPath(number)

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
    if (session.reconnectTimeout) clearTimeout(session.reconnectTimeout)
    if (session.pairingTimeout) clearTimeout(session.pairingTimeout)
    if (session.restartTimer) clearTimeout(session.restartTimer)
    await safeCloseSocket(session.conn)
  }

  sessions.delete(number)
  pairingLocks.delete(number)

  try {
    await fs.promises.rm(authPath, { recursive: true, force: true })
    console.log(`🗑️ Session dihapus (${reason}): ${number}`)
  } catch (err) {
    console.error(`❌ Gagal menghapus auth (${number}):`, err)
  }
}

async function startSession(number, options = {}) {
  number = cleanNumber(number)
  if (!isValidNumber(number)) throw new Error('Nomor WhatsApp tidak valid.')

  const existing = sessions.get(number)
  if (existing?.conn && !existing.removed) return existing

  const authPath = getSessionPath(number)
  fs.mkdirSync(authPath, { recursive: true })

  const { state, saveCreds } = await useMultiFileAuthState(authPath)

  const session = {
    number,
    conn: null,
    state,
    saveCreds,
    connected: false,
    connectedAt: 0, // Hanya diisi saat socket WhatsApp benar-benar 'open'
    reconnectTimeout: null,
    pairingTimeout: null,
    reconnecting: false,
    reconnectAttempts: 0,
    removed: false,
    pairedAt: options.pairedAt || 0,
    // Pending hanya untuk sesi baru yang sedang menunggu user memasukkan code.
    pendingPairing: options.pendingPairing === true,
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
        console.log(`📡 [Pairing WS] Notification received (${number}): type=${type || 'unknown'} stage=${stage || 'none'}`)
      }
    })
    conn.ws.on('CB:iq,,pair-success', async () => {
      console.log(`🎉 [Pairing WS] pair-success received (${number})! Handshake penautan berhasil.`)
      session.pairedAt = Date.now()
      setPairingStatus(number, 'processing', 'Kode pairing diterima! Sedang memproses masuk ke WhatsApp...')
      if (session.state?.creds) {
        session.state.creds.registered = true
        try { await session.saveCreds() } catch {}
      }
      session.pendingPairing = false
      if (session.pairingTimeout) clearTimeout(session.pairingTimeout)
      session.pairingTimeout = null

      // WhatsApp server setelah update terbaru tidak otomatis menutup soket registrasi pairing.
      // Soket registrasi ini TIDAK BISA menerima CB:success ('open') karena Noise Handshake awal bertipe registrasi.
      // Beri jeda 5000ms agar reply pair-device-sign dan pertukaran prekey selesai dikirim,
      // lalu picu restart terencana (sekali saja) agar bot reconnect dengan generateLoginNode(creds.me).
      if (session.restartScheduled) return
      session.restartScheduled = true
      session.restartTimer = setTimeout(async () => {
        if (session.connected || session.removed) return
        console.log(`🔄 [Pairing WS] Melakukan post-pairing restart agar login aktif (${number})...`)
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
      console.log(`⚠️ [Pairing WS] CB:failure received (${number}):`, node?.attrs?.reason || node?.attrs?.code || 'unknown')
    })
  }

  // Hook sendMessage agar pesan yang dikirim bot disimpan untuk permintaan retry E2EE WhatsApp HP
  const originalSendMessage = conn.sendMessage.bind(conn)
  conn.sendMessage = async (...args) => {
    const res = await originalSendMessage(...args)
    if (res?.key?.id) {
      if (res.message) storeMessage(res.key.id, res.message)
      markMessageProcessed(res.key.id)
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

        // 1. Cegah eksekusi ulang pesan yang sudah pernah diproses di sesi ini maupun sesi sebelumnya
        if (msgId && isMessageProcessed(msgId)) {
          continue
        }

        // 2. Jika sesi WhatsApp BELUM 'open' (masih proses handshake/sync histori lama),
        // semua pesan yang masuk adalah antrean offline saat bot mati -> LANGSUNG ABAIKAN!
        if (!session.connected || !session.connectedAt) {
          if (msgId) markMessageProcessed(msgId)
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
          if (msgId) markMessageProcessed(msgId)
          continue
        }

        const nowSeconds = Math.floor(Date.now() / 1000)

        // 4. Abaikan pesan yang dikirim sebelum bot terhubung (pesan yang dikirim saat server restart/offline)
        // Toleransi 30 detik untuk clock skew antara server dan WhatsApp
        if (msgTimestamp < session.connectedAt - 30) {
          if (msgId) markMessageProcessed(msgId)
          continue
        }

        // 5. Abaikan pesan yang usianya sudah lebih dari 60 detik
        if (nowSeconds - msgTimestamp > 60) {
          if (msgId) markMessageProcessed(msgId)
          continue
        }

        if (msgId) markMessageProcessed(msgId)

        const processedMsg = await smsg(conn, m)
        if (processedMsg) await handleMessage(conn, processedMsg)
      }
    } catch (err) {
      console.error(`❌ messages.upsert error (${number}):`, err)
    }
  })

  conn.ev.on('creds.update', async () => {
    if (session.removed) return
    try {
      await saveCreds()

      // Setelah WhatsApp berhasil menautkan perangkat, sesi bukan lagi pending.
      if (session.state?.creds?.registered) {
        session.pendingPairing = false
        if (session.pairingTimeout) clearTimeout(session.pairingTimeout)
        session.pairingTimeout = null
      }
    } catch (err) {
      console.error(`❌ saveCreds error (${number}):`, err)
    }
  })

  conn.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, isNewLogin } = update

    if (session.removed) return

    if (isNewLogin) {
      console.log(`🎉 [Pairing Event] isNewLogin triggered (${number})`)
      session.pairedAt = Date.now()
      setPairingStatus(number, 'processing', 'Kode pairing diterima! Sedang memproses masuk ke WhatsApp...')
      if (session.state?.creds) {
        session.state.creds.registered = true
        try { await session.saveCreds() } catch {}
      }
      session.pendingPairing = false
      if (session.pairingTimeout) clearTimeout(session.pairingTimeout)
      session.pairingTimeout = null
      // Restart ditangani oleh handler CB:iq,,pair-success (single source, guard restartScheduled).
    }

    if (connection === 'open') {
      session.connected = true
      setPairingStatus(number, 'connected', 'WhatsApp berhasil terhubung!')
      session.connectedAt = Math.floor(Date.now() / 1000)
      session.reconnecting = false
      session.reconnectAttempts = 0
      session.pendingPairing = false
      if (session.reconnectTimeout) clearTimeout(session.reconnectTimeout)
      if (session.pairingTimeout) clearTimeout(session.pairingTimeout)
      if (session.restartTimer) { clearTimeout(session.restartTimer); session.restartTimer = null }
      session.reconnectTimeout = null
      session.pairingTimeout = null
      console.log(`✅ Connected to WhatsApp: ${number}`)

      // Follow channel dipindah ke background task setelah 15 detik
      // agar tidak mengganggu antrean paket handshake penautan perangkat yang baru selesai
      setTimeout(() => {
        if (session.connected && !session.removed) {
          autoFollowChannels(conn, number).catch(err => {
            console.log(`ℹ️ [Channel Auto-Follow] (${number}):`, err?.message || err)
          })
        }
      }, 15000)
      return
    }

    if (connection === 'close') {
      session.connected = false
      const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode
      const loggedOut = statusCode === DisconnectReason.loggedOut
      const restartRequired = statusCode === DisconnectReason.restartRequired
      const registered = !!session.state?.creds?.registered

      // User sengaja menekan PUTUS di dashboard: jangan reconnect otomatis dan JANGAN hapus auth
      if (session.manualDisconnect) {
        console.log(`🔌 Sesi ${number} dimatikan manual oleh pengguna (kredensial auth aman).`)
        return
      }

      // Saat pairing, WhatsApp sering memicu disconnect (428, 408, 515, connectionClosed) saat bertukar kunci.
      // JANGAN hapus sesi pada event disconnect tersebut — biarkan reconnect agar penautan selesai.
      if (session.pendingPairing) {
        console.log(`🔄 [Pairing] connection.update (${number}): statusCode=${statusCode || 'unknown'}, registered=${registered}`)
      }

      // 1. Jika pengguna benar-benar log out dari WhatsApp ponsel setelah terhubung (401)
      if (loggedOut && registered) {
        // Proteksi transisi handshake: Jangan hapus jika baru saja menyelesaikan handshake (dalam 30 detik terakhir),
        // karena itu adalah sinyal transisi socket registrasi ke login reconnect, bukan user mengklik logout manual di HP.
        if (session.pairedAt && (Date.now() - session.pairedAt < 30000)) {
          console.log(`🔄 [Pairing] Mengabaikan kode 401 untuk ${number} karena baru saja handshake (transisi reconnect).`)
        } else {
          console.log(`🗑️ Hapus sesi ${number}: logged_out_from_device`)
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
          console.log(`🗑️ Hapus sesi pairing ${number}: loggedOut (401)`)
          await removeSession(number, 'pairing_logged_out')
          return
        }

        if (!session.pairedAt && !registered) {
          console.log(`⚠️ Sesi pairing ${number} terputus sebelum kode dimasukkan (statusCode=${statusCode || 'unknown'}). Menghapus sesi pairing agar tidak terjadi loop zombie.`)
          await removeSession(number, `pairing_dropped_before_handshake_${statusCode || 'unknown'}`)
          return
        }

        console.log(`🔄 [Pairing] Menjaga sesi ${number} tetap aktif untuk transisi login handshake (statusCode=${statusCode || 'unknown'}). Menjadwalkan reconnect...`)
      } else if (!registered) {
        // Sesi biasa (bukan pairing aktif) yang belum pernah tertaut dan socket terputus
        console.log(`🗑️ Hapus sesi ${number}: unlinked_and_unregistered (code=${statusCode || 'unknown'})`)
        await removeSession(number, `unlinked_and_unregistered (code=${statusCode || 'unknown'})`)
        return
      }

      // Sesi yang sudah terdaftar ATAU sedang pending pairing: coba reconnect
      if (session.reconnecting) return
      session.reconnecting = true
      session.reconnectAttempts += 1

      if (session.reconnectAttempts > MAX_RECONNECT_ATTEMPTS) {
        console.log(`⏸️ Reconnect otomatis dijeda untuk ${number}. Kredensial auth tetap disimpan.`)
        session.reconnecting = false
        return
      }

      // Reconnect sangat cepat (500ms) jika restartRequired (515), saat pendingPairing, atau baru saja handshake paired,
      // agar tidak kehilangan window pertukaran kunci dari WhatsApp HP.
      const isFreshPair = session.pairedAt && (Date.now() - session.pairedAt < 30000)
      const reconnectDelay = (restartRequired || session.pendingPairing || isFreshPair)
        ? 500
        : 3000 + Math.floor(Math.random() * 4000)

      if (session.reconnectTimeout) clearTimeout(session.reconnectTimeout)
      session.reconnectTimeout = setTimeout(async () => {
        if (session.removed || session.manualDisconnect) return
        const keepPendingPairing = session.pendingPairing && !session.pairedAt
        const preservedPairingTimeout = session.pairingTimeout
        session.pairingTimeout = null

        // Pastikan soket lama ditutup bersih agar tidak ada duplikasi koneksi
        try { session.conn?.ws?.close?.() } catch {}
        try { session.conn?.end?.() } catch {}

        sessions.delete(number)
        try {
          const newSession = await startSession(number, { pendingPairing: keepPendingPairing, pairedAt: session.pairedAt })
          if (keepPendingPairing && preservedPairingTimeout && !newSession.pairingTimeout) {
            newSession.pairingTimeout = preservedPairingTimeout
          }
        } catch (err) {
          console.error(`❌ Gagal reconnect sesi ${number}:`, err?.message || err)
        }
      }, reconnectDelay)
    }
  })

  return session
}

async function requestPairing(phoneNumber) {
  const number = cleanNumber(phoneNumber)
  if (!isValidNumber(number)) throw new Error('Nomor WhatsApp tidak valid. Gunakan format internasional, misalnya 628xxxxxxxxxx.')

  if (pairingLocks.has(number)) return pairingLocks.get(number)

  const job = (async () => {
    let session
    try {
      const existing = sessions.get(number)
      const authExists = fs.existsSync(getSessionPath(number))
      // Hapus sesi stale dari memory jika:
      // 1. Auth folder tidak ada di disk, ATAU
      // 2. Sesi tidak connected (connection dropped) meskipun auth ada
      if (existing && (!authExists || !existing.connected)) {
        console.log(`🧹 [Pairing] Sesi stale di memory untuk ${number} (auth=${authExists}, connected=${existing.connected}). Menghapus...`)
        sessions.delete(number)
        // Hapus auth folder juga jika ada, agar pairing dimulai fresh
        if (authExists) {
          try { await fs.promises.rm(getSessionPath(number), { recursive: true, force: true }) } catch {}
          console.log(`🗑️ Auth folder dihapus untuk re-pairing: ${number}`)
        }
      }
      const currentExisting = (authExists && existing?.connected) ? existing : null
      if (currentExisting && (currentExisting.connected || currentExisting.state?.creds?.registered)) {
        throw new Error('Nomor ini sudah tertaut. Logout/hapus session lama terlebih dahulu jika ingin menautkan ulang.')
      }

      // Bersihkan sisa sesi/folder auth yang belum terdaftar agar setiap request pairing selalu fresh
      // Skip jika sesi sudah dihapus dari memory (stale) — langsung buat baru
      const sessionWasStale = existing && (!authExists || !existing.connected)
      if (!sessionWasStale && (authExists || fs.existsSync(getSessionPath(number)))) {
        let alreadyRegistered = false
        try {
          const creds = JSON.parse(await fs.promises.readFile(path.join(getSessionPath(number), 'creds.json'), 'utf8'))
          alreadyRegistered = creds?.registered === true
        } catch { }
        if (alreadyRegistered) {
          throw new Error('Nomor ini sudah tertaut. Logout/hapus session lama terlebih dahulu jika ingin menautkan ulang.')
        }
        await removeSession(number, 'fresh_pairing_request')
      }

      // Tunggu socket siap (WebSocket terbuka) sebelum meminta pairing code (polling 100ms agar responsif).
      // Coba hingga 80x (8s) untuk lingkungan hosting yang lambat, dengan satu retry otomatis
      // bila socket putus sebelum siap.
      let attempt = 0
      while (true) {
        attempt++
        session = await startSession(number, { pendingPairing: true })

        let socketReady = false
        for (let i = 0; i < 80; i++) {
          if (session.removed || sessions.get(number) !== session) break
          if (session.conn?.ws?.isOpen) { socketReady = true; break }
          await new Promise(resolve => setTimeout(resolve, 100))
        }
        await new Promise(resolve => setTimeout(resolve, 300))

        if (socketReady && !session.removed && sessions.get(number) === session) break

        // Socket putus sebelum siap — bersihkan dan coba sekali lagi (maks 2 percobaan total).
        console.log(`⚠️ [Pairing] Socket belum siap (percobaan ${attempt}/2) untuk ${number}. Mencoba ulang...`)
        await removeSession(number, 'pairing_socket_not_ready_retry')
        if (attempt >= 2) {
          console.log(`❌ [Pairing] Gagal membuat kode untuk ${number} setelah ${attempt} percobaan. Socket putus sebelum siap.`)
          throw new Error('Koneksi pairing ditutup sebelum kode dibuat. Silakan coba lagi.')
        }
        await new Promise(resolve => setTimeout(resolve, 3000))
      }

      const code = await Promise.race([
        session.conn.requestPairingCode(number),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Permintaan pairing code ke WhatsApp timeout (25s). Silakan coba lagi.')), 25000))
      ])
      if (!code) throw new Error('WhatsApp belum memberikan pairing code. Coba generate ulang beberapa detik lagi.')

      // Mulai hitung masa berlaku kode (120s) SETELAH kode berhasil didapatkan
      if (session.pairingTimeout) clearTimeout(session.pairingTimeout)
      session.pairingTimeout = setTimeout(() => {
        const current = sessions.get(number)
        if (current && !current.connected && !current.state?.creds?.registered) {
          removeSession(number, 'pairing_timeout').catch(err => console.error(err))
        }
      }, PAIRING_TIMEOUT_MS)

      setPairingStatus(number, 'waiting', 'Menunggu input kode di WhatsApp HP Anda...')

      return { code, number }
    } catch (err) {
      setPairingStatus(number, 'failed', err?.message || 'Gagal memproses kode pairing.')
      // Jangan tinggalkan folder auth atau kartu session ketika generate code gagal.
      await removeSession(number, 'pairing_request_failed')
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

  for (const entry of entries) {
    const credsPath = path.join(AUTH_ROOT, entry.name, 'creds.json')
    let registered = false
    try {
      const creds = JSON.parse(await fs.promises.readFile(credsPath, 'utf8'))
      registered = creds?.registered === true
    } catch {
      registered = false
    }

    if (!registered) {
      await fs.promises.rm(path.join(AUTH_ROOT, entry.name), { recursive: true, force: true })
      console.log(`🧹 Menghapus auth pairing yang belum tertaut: ${entry.name}`)
    }
  }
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
      console.warn(`⚠️ Startup session skipped (${number}):`, err?.message || err)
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
connectExistingSessions().catch(err => console.error('❌ Startup error:', err))

module.exports = { requestPairing, getPairingStatus, startSession, listSessions, connectExistingSessions, removeSession, disconnectSession, reconnectSession }
