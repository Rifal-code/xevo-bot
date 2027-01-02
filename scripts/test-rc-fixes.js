#!/usr/bin/env node
'use strict'

/**
 * RC-1..RC-5 verification harness.
 * Pure Node assertions, no extra dependencies, no WhatsApp connection.
 *
 *   node scripts/test-rc-fixes.js
 */

const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')

let passed = 0
let failed = 0
const failures = []

async function test(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  \x1b[32mPASS\x1b[0m ${name}`)
  } catch (err) {
    failed++
    failures.push({ name, err })
    console.error(`  \x1b[31mFAIL\x1b[0m ${name}\n       ${err?.message || err}`)
  }
}

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8')
}

async function main() {
  console.log('\n=== RC-1 reconnect policy ===')
  const policy = require('../lib/reconnect-policy.js')

  await test('terminal status codes are not retried forever', () => {
    assert.strictEqual(policy.isTerminalStatus(403), true)
    assert.strictEqual(policy.isTerminalStatus(411), true)
    assert.strictEqual(policy.isTerminalStatus(440), true)
    // 500 is ambiguous (Baileys maps unknown stream errors to badSession) and
    // must be retried automatically instead of being treated as terminal.
    assert.strictEqual(policy.isTerminalStatus(500), false)
    assert.strictEqual(policy.isTerminalStatus(428), false)
    assert.strictEqual(policy.isTerminalStatus(408), false)
    assert.strictEqual(policy.isTerminalStatus(515), false)
    assert.strictEqual(policy.terminalStatusReason(403), 'forbidden')
    assert.strictEqual(policy.terminalStatusReason(500), null)
    assert.strictEqual(policy.classifyDisconnect(401), 'logged_out')
    assert.strictEqual(policy.classifyDisconnect(403), 'terminal')
    assert.strictEqual(policy.classifyDisconnect(515), 'restart')
    assert.strictEqual(policy.classifyDisconnect(500), 'transient')
  })

  await test('exponential backoff grows, caps and supports fast path', () => {
    const rng = () => 0
    assert.strictEqual(policy.computeBackoffMs(1, { rng }), 1000)
    assert.strictEqual(policy.computeBackoffMs(2, { rng }), 2000)
    assert.strictEqual(policy.computeBackoffMs(3, { rng }), 4000)
    assert.strictEqual(policy.computeBackoffMs(6, { rng }), 30000)
    assert.strictEqual(policy.computeBackoffMs(20, { rng }), 30000)
    assert.strictEqual(policy.computeBackoffMs(3, { fast: true }), 500)
    assert.ok(policy.computeBackoffMs(3, { rng: () => 0.999 }) > 4000)
  })

  await test('counter resets only after the stability window', () => {
    assert.strictEqual(policy.STABLE_RESET_MS, 60000)
  })

  console.log('\n=== RC-2 auth state safety ===')
  const authState = require('../lib/auth-state.js')

  await test('unregistered auth is quarantined, not deleted', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rc2-'))
    const number = '628111111111'
    const dir = path.join(root, number)
    await fs.promises.mkdir(dir, { recursive: true })
    await fs.promises.writeFile(path.join(dir, 'creds.json'), JSON.stringify({ registered: false }))

    const result = await authState.quarantineAuthState(root, number, 'pairing_cleanup', { allowRegistered: false })
    assert.strictEqual(result.moved, true)
    assert.strictEqual(fs.existsSync(dir), false)
    assert.ok(fs.existsSync(result.path))
    const movedCreds = JSON.parse(await fs.promises.readFile(path.join(result.path, 'creds.json'), 'utf8'))
    assert.strictEqual(movedCreds.registered, false)
    await fs.promises.rm(root, { recursive: true, force: true })
  })

  await test('registered auth is protected from automatic deletion', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rc2-reg-'))
    const number = '628222222222'
    const dir = path.join(root, number)
    await fs.promises.mkdir(dir, { recursive: true })
    await fs.promises.writeFile(path.join(dir, 'creds.json'), JSON.stringify({ registered: true }))

    const refused = await authState.quarantineAuthState(root, number, 'pairing_request_failed', { allowRegistered: false })
    assert.strictEqual(refused.moved, false)
    assert.strictEqual(refused.reason, 'protected_registered')
    assert.strictEqual(fs.existsSync(dir), true)

    const allowed = await authState.quarantineAuthState(root, number, 'user_delete', { allowRegistered: true })
    assert.strictEqual(allowed.moved, true)
    assert.strictEqual(fs.existsSync(dir), false)
    await fs.promises.rm(root, { recursive: true, force: true })
  })

  await test('path traversal input is rejected', async () => {
    const result = await authState.quarantineAuthState(os.tmpdir(), '..\\evil', 'x')
    assert.strictEqual(result.moved, false)
    assert.strictEqual(result.reason, 'INVALID_SESSION_NUMBER')
  })

  await test('auth mutations are serialized per number', async () => {
    const locks = authState.createAuthLocks()
    let running = 0
    let maxRunning = 0
    await Promise.all([1, 2, 3, 4].map(() => locks.withLock('6283', async () => {
      running++
      maxRunning = Math.max(maxRunning, running)
      await new Promise(r => setTimeout(r, 10))
      running--
    })))
    assert.strictEqual(maxRunning, 1)
    assert.strictEqual(locks.size, 0)
  })

  await test('quarantine cleanup only removes old folders', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rc2-trash-'))
    const trash = path.join(root, '.trash')
    await fs.promises.mkdir(path.join(trash, 'old'), { recursive: true })
    await fs.promises.mkdir(path.join(trash, 'new'), { recursive: true })
    const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)
    await fs.promises.utimes(path.join(trash, 'old'), oldTime, oldTime)
    const removed = await authState.cleanupQuarantine(root)
    assert.strictEqual(removed, 1)
    assert.strictEqual(fs.existsSync(path.join(trash, 'old')), false)
    assert.strictEqual(fs.existsSync(path.join(trash, 'new')), true)
    await fs.promises.rm(root, { recursive: true, force: true })
  })

  await test('quarantine cleanup caps entry count (oldest first)', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rc2-trash-cap-'))
    const trash = path.join(root, '.trash')
    const now = Date.now()
    for (let i = 0; i < 6; i++) {
      const dir = path.join(trash, `s${i}`)
      await fs.promises.mkdir(dir, { recursive: true })
      const t = new Date(now - (6 - i) * 60 * 60 * 1000)
      await fs.promises.utimes(dir, t, t)
    }
    const removed = await authState.cleanupQuarantine(root, { maxAgeMs: 7 * 24 * 60 * 60 * 1000, maxEntries: 2, now })
    assert.strictEqual(removed, 4)
    const left = (await fs.promises.readdir(trash)).sort()
    assert.deepStrictEqual(left, ['s4', 's5'])
    await fs.promises.rm(root, { recursive: true, force: true })
  })

  await test('auth trash retention is bounded and retries pairing on ENOSPC', () => {
    const src = read('index.js')
    assert.ok(src.includes('AUTH_TRASH_MAX_AGE_MS'))
    assert.ok(src.includes('AUTH_TRASH_MAX_ENTRIES'))
    assert.ok(src.includes('AUTH_TRASH_SWEEP_MS'))
    assert.ok(src.includes('pruneAuthTrash'))
    assert.ok(src.includes('withAuthSpaceRetry'))
    assert.ok(src.includes("err?.code !== 'ENOSPC'"))
    assert.ok(/const \{ state, saveCreds \} = await withAuthSpaceRetry\(/.test(src))
  })

  console.log('\n=== RC-3 pairing/queue helpers ===')
  const queue = require('../lib/task-queue.js')
  const { createDispatcher, isHeavyCommand } = queue

  await test('heavy command classification', () => {
    assert.strictEqual(isHeavyCommand('.ai halo'), true)
    assert.strictEqual(isHeavyCommand('!ytmp3 https://x'), true)
    assert.strictEqual(isHeavyCommand('.menu'), false)
    assert.strictEqual(isHeavyCommand('jawaban game'), false)
    assert.strictEqual(isHeavyCommand(''), false)
  })

  await test('light command bypasses a blocked heavy task', async () => {
    const dispatcher = createDispatcher({ globalLight: 2, globalHeavy: 1 })
    const order = []
    let releaseHeavy
    const heavyGate = new Promise(resolve => { releaseHeavy = resolve })

    const heavy = dispatcher.dispatch('s1', {
      priority: 'heavy',
      label: 'ai',
      run: async () => { order.push('heavy-start'); await heavyGate; order.push('heavy-end') }
    })
    const light = dispatcher.dispatch('s1', {
      priority: 'light',
      label: 'menu',
      run: async () => { order.push('light') }
    })

    await light
    assert.deepStrictEqual(order, ['heavy-start', 'light'])
    releaseHeavy()
    await heavy
    assert.deepStrictEqual(order, ['heavy-start', 'light', 'heavy-end'])
  })

  await test('heavy tasks in one session are FIFO and never concurrent', async () => {
    const dispatcher = createDispatcher({ globalLight: 4, globalHeavy: 2 })
    const events = []
    let active = 0
    let maxActive = 0
    const make = (n) => dispatcher.dispatch('s2', {
      priority: 'heavy',
      label: `h${n}`,
      run: async () => {
        active++
        maxActive = Math.max(maxActive, active)
        events.push(n)
        await new Promise(r => setTimeout(r, 10))
        active--
      }
    })
    await Promise.all([make(1), make(2), make(3)])
    assert.deepStrictEqual(events, [1, 2, 3])
    assert.strictEqual(maxActive, 1)
  })

  await test('global heavy limit is respected across sessions', async () => {
    const dispatcher = createDispatcher({ globalLight: 4, globalHeavy: 1 })
    let active = 0
    let maxActive = 0
    const run = () => async () => {
      active++
      maxActive = Math.max(maxActive, active)
      await new Promise(r => setTimeout(r, 15))
      active--
    }
    await Promise.all([
      dispatcher.dispatch('a', { priority: 'heavy', label: 'x', run: run() }),
      dispatcher.dispatch('b', { priority: 'heavy', label: 'y', run: run() })
    ])
    assert.strictEqual(maxActive, 1)
  })

  console.log('\n=== RC-5 redaction & authorization ===')
  const redact = require('../lib/log-redact.js')

  await test('phone numbers are masked', () => {
    assert.strictEqual(redact.maskNumber('6281234567890'), '6281*****890')
    assert.strictEqual(redact.maskNumber('6289'), '****')
    assert.strictEqual(redact.maskNumber(''), '****')
    assert.strictEqual(redact.maskText('gagal 6281234567890 ya'), 'gagal 6281*****890 ya')
  })

  await test('signal key material is recognized', () => {
    assert.strictEqual(redact.isSensitiveLogLine('Closing session: SessionEntry rootKey=abc chainKey=def privKey=ghi'), true)
    assert.strictEqual(redact.isSensitiveLogLine('✅ Connected to WhatsApp: 6281*****890'), false)
  })

  await test('installConsoleGuards suppresses key material', () => {
    redact.installConsoleGuards()
    redact.flushSuppressedCounts()
    console.info('Closing session: SessionEntry rootKey=secret chainKey=secret privKey=secret')
    const counts = redact.flushSuppressedCounts()
    assert.ok((counts.signal_key_material || 0) >= 1)
  })

  await test('decrypt storm is classified per pattern', () => {
    assert.strictEqual(redact.classifyDecryptLine('Bad MAC'), 'decrypt_bad_mac')
    assert.strictEqual(redact.classifyDecryptLine('Failed to decrypt message with any known session...'), 'decrypt_no_session')
    assert.strictEqual(redact.classifyDecryptLine('Decrypted message with closed session.'), 'decrypt_closed_session')
    assert.strictEqual(redact.classifyDecryptLine('hello world'), null)
  })

  await test('closed-session warnings are suppressed and counted', () => {
    redact.installConsoleGuards()
    redact.flushSuppressedCounts()
    console.warn('Decrypted message with closed session.')
    const counts = redact.flushSuppressedCounts()
    assert.strictEqual(counts.decrypt_error, 1)
    assert.strictEqual(counts.decrypt_closed_session, 1)
  })

  const authGuard = require('../lib/auth-guard.js')

  await test('secret/user/guest scopes follow least privilege', () => {
    const secret = 'test-secret'
    const tokens = new Map([
      ['user-token', { user: { id: 'u1' }, expires: Date.now() + 10000 }],
      ['guest-token', { user: { id: 'g1' }, expires: Date.now() + 10000, guest: true }]
    ])
    const opts = { secret, tokens }

    const viaHeader = authGuard.identify({ headers: { 'x-engine-secret': secret } }, opts)
    assert.strictEqual(viaHeader.type, 'secret')

    const viaBearer = authGuard.identify({ headers: { authorization: `Bearer ${secret}` } }, opts)
    assert.strictEqual(viaBearer.type, 'secret')

    const user = authGuard.identify({ headers: { cookie: 'xevo_token=user-token' } }, opts)
    assert.strictEqual(user.type, 'user')

    const guest = authGuard.identify({ headers: { cookie: 'xevo_token=guest-token' } }, opts)
    assert.strictEqual(guest.type, 'guest')

    assert.strictEqual(authGuard.canManageSessions(guest), false)
    assert.strictEqual(authGuard.canManageSessions(user), true)
    assert.strictEqual(authGuard.canManageSessions(viaHeader), true)
    assert.strictEqual(authGuard.canSeeRawNumbers(guest), false)
    assert.strictEqual(authGuard.canSeeRawNumbers(user), false)
    assert.strictEqual(authGuard.canSeeRawNumbers(viaHeader), true)
    assert.strictEqual(authGuard.identify({ headers: { cookie: 'xevo_token=nope' } }, opts), null)
  })

  console.log('\n=== Static compatibility checks ===')
  await test('media.js no longer blocks the event loop with execFileSync', () => {
    const src = read('lib/media.js')
    assert.ok(!src.includes('execFileSync'))
    assert.ok(src.includes('execFileAsync'))
  })

  await test('ytdlp.js ffmpeg extraction is async and bounded', () => {
    const src = read('lib/ytdlp.js')
    assert.ok(!src.includes('execSync(`ffmpeg'))
    assert.ok(/execFile\('ffmpeg', \[[^\]]*'-vn'/.test(src))
    assert.ok(src.includes('timeout: 120000'))
  })

  await test('index.js wires single-flight, stable reset, close logging and quarantine', () => {
    const src = read('index.js')
    assert.ok(src.includes('const sessionStarts = new Map()'))
    assert.ok(src.includes('const job = _startSession(number, options)'))
    assert.ok(src.includes('STABLE_RESET_MS'))
    assert.ok(src.includes('[Connection] close'))
    assert.ok(src.includes('quarantineAuthState'))
    assert.ok(!src.includes('fs.promises.rm(authPath'))
    assert.ok(src.includes('isMessageProcessed(number, msgId)'))
    assert.ok(src.includes('pairingDeadline'))
  })

  await test('server.js enforces guest restrictions and session validation', () => {
    const src = read('server.js')
    assert.ok(src.includes('authorizeManage'))
    assert.ok(src.includes('canSeeRawNumbers'))
    assert.ok(src.includes("'/healthz'"))
    assert.ok(src.includes('keepAliveTimeout'))
    assert.ok(src.includes('gracefulShutdown'))
    assert.ok(src.includes("!['reconnect', 'disconnect', 'delete'].includes(action)"))
  })

  await test('allmenu is cached and no longer rebuilt per request', () => {
    const src = read('Xevo.js')
    assert.ok(src.includes('__SENDER__'))
    assert.ok(src.includes('allMenuTemplate'))
    assert.ok(src.includes('getMenuImageBuffer'))
  })

  console.log('\n=== Cross-module contract checks ===')
  await test('pairing error contract exposes machine-readable codes', () => {
    const src = read('index.js')
    assert.ok(src.includes("pairingError('PAIRING_ALREADY_LINKED'"))
    assert.ok(src.includes("pairingError('PAIRING_SOCKET_NOT_READY'"))
    assert.ok(src.includes("pairingError('PAIRING_CODE_TIMEOUT'"))
    const server = read('server.js')
    assert.ok(server.includes('code: err?.code'))
  })

  await test('engine exports graceful shutdown for server.js', () => {
    const src = read('index.js')
    assert.ok(/module\.exports\s*=\s*\{[\s\S]*\bshutdown\b/.test(src))
    assert.ok(src.includes('async function shutdown'))
  })

  console.log(`\nResult: ${passed} passed, ${failed} failed`)
  if (failed > 0) {
    for (const f of failures) {
      console.error(`\n--- ${f.name}\n${f.err?.stack || f.err}`)
    }
    process.exit(1)
  }
  console.log('\n=== Tier 1 auto-recovery helpers ===')
  const scheduler = require('../lib/reconnect-scheduler.js')
  const alerts = require('../lib/admin-alerts.js')
  const dedup = require('../lib/message-dedup.js')

  await test('planReconnect gives up after 30 minutes without a stable connection', () => {
    const start = 1000
    const later = start + 31 * 60 * 1000
    const plan = policy.planReconnect({
      now: later,
      attempts: 8,
      outageStartedAt: start,
      fast: false,
      giveUpMs: policy.GIVEUP_MS
    })
    assert.strictEqual(plan.giveUp, true)
    assert.strictEqual(plan.delayMs, 0)
    assert.strictEqual(plan.nextRetryAt, 0)
  })

  await test('planReconnect switches to the slow phase after the fast budget', () => {
    const plan = policy.planReconnect({
      now: 5000,
      attempts: policy.FAST_ATTEMPTS,
      outageStartedAt: 1000,
      fast: false,
      rng: () => 0.5
    })
    assert.strictEqual(plan.giveUp, false)
    assert.strictEqual(plan.slow, true)
    assert.ok(plan.delayMs >= policy.SLOW_RETRY_MS)
    assert.ok(plan.delayMs <= policy.SLOW_RETRY_MS * 1.2)
  })

  await test('planReconnect uses fast path for restartRequired/pairing', () => {
    const plan = policy.planReconnect({ now: 1000, attempts: 0, fast: true })
    assert.strictEqual(plan.delayMs, policy.FAST_RECONNECT_MS)
    assert.strictEqual(plan.phase, 'fast')
    assert.strictEqual(plan.giveUp, false)
  })

  await test('reconnect scheduler enforces global concurrency', async () => {
    const sched = scheduler.createReconnectScheduler({ maxConcurrent: 2 })
    let active = 0
    let maxActive = 0
    const make = async (delay) => {
      active++
      maxActive = Math.max(maxActive, active)
      await new Promise(r => setTimeout(r, delay))
      active--
    }
    sched.enqueue('a', async () => { await make(30) })
    sched.enqueue('b', async () => { await make(30) })
    sched.enqueue('c', async () => { await make(30) })
    sched.enqueue('d', async () => { await make(30) })
    await new Promise(r => setTimeout(r, 120))
    assert.strictEqual(maxActive, 2)
    assert.strictEqual(sched.stats().started, 4)
    assert.strictEqual(sched.stats().completed, 4)
    sched.stop()
  })

  await test('reconnect scheduler deduplicates by key', () => {
    const sched = scheduler.createReconnectScheduler({ maxConcurrent: 1 })
    let runs = 0
    const first = sched.enqueue('x', async () => { runs++ })
    const second = sched.enqueue('x', async () => { runs++ })
    assert.strictEqual(first, true)
    assert.strictEqual(second, false)
    sched.stop()
  })

  await test('alert manager aggregates and rate-limits per session', async () => {
    const sent = []
    const mgr = alerts.createAlertManager({ send: async (events) => { sent.push(events.length) }, cooldownMs: 1000, flushMs: 10, now: () => 1000 })
    assert.strictEqual(mgr.alert({ type: 'session_needs_action', number: '6281', attempts: 8 }), true)
    assert.strictEqual(mgr.alert({ type: 'session_needs_action', number: '6281', attempts: 8 }), false)
    assert.strictEqual(mgr.alert({ type: 'session_needs_action', number: '6282', attempts: 8 }), true)
    await mgr.flush()
    assert.deepStrictEqual(sent, [2])
    assert.strictEqual(mgr.stats().pending, 0)
    mgr.stop()
  })

  await test('message dedup is bounded per session and globally', () => {
    const store = dedup.createMessageDedup({ perSessionMax: 3, globalMax: 5, ttlMs: 100000 })
    store.add('6281', 'a')
    store.add('6281', 'b')
    store.add('6281', 'c')
    store.add('6281', 'd')
    assert.strictEqual(store.has('6281', 'a'), false)
    assert.strictEqual(store.has('6281', 'd'), true)
    assert.ok(store.stats().entries <= 5)
    store.sweep(Date.now() + 200000)
    assert.strictEqual(store.stats().entries, 0)
  })

  await test('legacy bare ids are still honoured', () => {
    const store = dedup.createMessageDedup({ perSessionMax: 10, globalMax: 10 })
    store.addKey('legacy-id-1')
    assert.strictEqual(store.has('6281', 'legacy-id-1'), true)
    assert.strictEqual(store.has('6282', 'legacy-id-1'), true)
  })

  console.log('\n=== LID/PN delivery addressing (6.7.24 fan-out) ===')
  const lidMap = require('../lib/lid-map.js')

  await test('LID<->PN pairs are remembered in both directions', () => {
    lidMap.reset()
    assert.strictEqual(lidMap.remember('111111111111111@lid', '628111111111@s.whatsapp.net'), '628111111111@s.whatsapp.net')
    assert.deepStrictEqual(lidMap.alternateJid('111111111111111@lid'), { jid: '628111111111@s.whatsapp.net', kind: 'pn' })
    assert.deepStrictEqual(lidMap.alternateJid('628111111111@s.whatsapp.net'), { jid: '111111111111111@lid', kind: 'lid' })
    lidMap.reset()
    assert.strictEqual(lidMap.alternateJid('111111111111111@lid'), null)
  })

  await test('incoming 6.x keys teach direct-chat LID->PN (sender_pn)', () => {
    lidMap.reset()
    const learned = lidMap.rememberKey({
      remoteJid: '222222222222222@lid',
      senderLid: '222222222222222@lid',
      senderPn: '628222222222@s.whatsapp.net'
    })
    assert.ok(learned > 0)
    assert.deepStrictEqual(lidMap.alternateJid('222222222222222@lid'), {
      jid: '628222222222@s.whatsapp.net',
      kind: 'pn'
    })
    lidMap.reset()
    // Some stanzas only carry sender_pn, without sender_lid.
    lidMap.rememberKey({ remoteJid: '333333333333333@lid', senderPn: '628333333333@s.whatsapp.net' })
    assert.deepStrictEqual(lidMap.alternateJid('333333333333333@lid'), {
      jid: '628333333333@s.whatsapp.net',
      kind: 'pn'
    })
    lidMap.reset()
  })

  await test('fromMe keys never map a chat JID to our own number', () => {
    lidMap.reset()
    lidMap.rememberKey({
      remoteJid: '113413510455338@lid',
      fromMe: true,
      senderLid: '999999999999999@lid',
      senderPn: '6281901821027@s.whatsapp.net'
    })
    assert.strictEqual(lidMap.alternateJid('113413510455338@lid'), null, 'the contact must not be mapped to the bot number')
    assert.deepStrictEqual(lidMap.alternateJid('999999999999999@lid'), {
      jid: '6281901821027@s.whatsapp.net',
      kind: 'pn'
    })
    lidMap.reset()
  })

  await test('messages are never re-addressed to the bot own number', () => {
    lidMap.reset()
    lidMap.remember('777777777777777@lid', '6281901821027@s.whatsapp.net')
    const blocked = lidMap.resolveSendTarget(
      '777777777777777@lid',
      { audio: Buffer.from('x') },
      '6281901821027@s.whatsapp.net'
    )
    assert.strictEqual(blocked.switched, false)
    assert.strictEqual(blocked.blockedSelf, true)
    assert.strictEqual(blocked.jid, '777777777777777@lid')
    const other = lidMap.resolveSendTarget(
      '777777777777777@lid',
      { audio: Buffer.from('x') },
      '628111111111@s.whatsapp.net'
    )
    assert.strictEqual(other.switched, true)
    lidMap.reset()
  })

  await test('LID 1:1 replies (text + media) go to the contact PN JID; groups and protocol payloads stay put', () => {
    lidMap.reset()
    lidMap.remember('444444444444444@lid', '628444444444@s.whatsapp.net')

    const audio = lidMap.resolveSendTarget('444444444444444@lid', { audio: Buffer.from('x') })
    assert.strictEqual(audio.switched, true)
    assert.strictEqual(audio.jid, '628444444444@s.whatsapp.net')
    assert.strictEqual(audio.media, 'audio')

    // Regresi centang 1: balasan teks ke chat @lid juga harus lewat PN.
    const text = lidMap.resolveSendTarget('444444444444444@lid', { text: 'halo' })
    assert.strictEqual(text.switched, true)
    assert.strictEqual(text.jid, '628444444444@s.whatsapp.net')
    assert.strictEqual(text.kind, 'pn')

    const image = lidMap.resolveSendTarget('444444444444444@lid', { image: Buffer.from('x'), caption: 'a' })
    assert.strictEqual(image.switched, true)
    assert.strictEqual(image.jid, '628444444444@s.whatsapp.net')

    // PN chats tidak pernah dipindah ke LID (namespace PN yang andal).
    assert.strictEqual(lidMap.resolveSendTarget('628444444444@s.whatsapp.net', { text: 'x' }).switched, false)
    assert.strictEqual(lidMap.resolveSendTarget('628444444444@s.whatsapp.net', { audio: Buffer.from('x') }).switched, false)
    assert.strictEqual(lidMap.resolveSendTarget('628666666666@s.whatsapp.net', { text: 'x' }).switched, false)

    // Protocol payload membawa key pesan asli; jangan dialamatkan ulang.
    assert.strictEqual(lidMap.resolveSendTarget('444444444444444@lid', { delete: { id: 'x' } }).switched, false)
    assert.strictEqual(lidMap.resolveSendTarget('444444444444444@lid', { react: { text: '👍', key: { id: 'x' } } }).switched, false)

    assert.strictEqual(lidMap.resolveSendTarget('120363000000000000@g.us', { video: Buffer.from('x') }).switched, false)
    assert.strictEqual(lidMap.resolveSendTarget('status@broadcast', { image: Buffer.from('x') }).switched, false)
    assert.strictEqual(lidMap.resolveSendTarget('555555555555555@lid', { document: Buffer.from('x') }).switched, false, 'unknown LID must keep original target')

    // relayMessage (mini-app/rich reply) memakai resolver yang sama.
    const relay = lidMap.resolveChatTarget('444444444444444@lid', '6281901821027@s.whatsapp.net')
    assert.strictEqual(relay.switched, true)
    assert.strictEqual(relay.jid, '628444444444@s.whatsapp.net')
    assert.strictEqual(lidMap.resolveChatTarget('444444444444444@lid', '628444444444@s.whatsapp.net').blockedSelf, true)
    lidMap.reset()
  })

  await test('self identities (PN + LID) are never used as a re-addressed target', () => {
    lidMap.reset()
    lidMap.remember('888888888888888@lid', '6281901821027@s.whatsapp.net')
    lidMap.remember('999999999999999@lid', '6281901821027@s.whatsapp.net')
    const selfJids = ['6281901821027:22@s.whatsapp.net', '999999999999999:22@lid']
    const res = lidMap.resolveSendTarget('888888888888888@lid', { text: 'x' }, selfJids)
    assert.strictEqual(res.switched, false)
    assert.strictEqual(res.blockedSelf, true)
    // target is our own LID: also blocked, never bounced to our PN
    const own = lidMap.resolveSendTarget('999999999999999@lid', { text: 'x' }, selfJids)
    assert.strictEqual(own.switched, false)
    assert.strictEqual(own.blockedSelf, true)
    lidMap.reset()
  })

  await test('LID cache stays bounded', () => {
    lidMap.reset()
    for (let i = 0; i < lidMap.MAX_ENTRIES + 25; i++) {
      const n = String(100000000000000 + i)
      lidMap.remember(`${n}@lid`, `628${String(i).padStart(9, '0')}@s.whatsapp.net`)
    }
    assert.ok(lidMap.size() <= lidMap.MAX_ENTRIES, 'cache must not grow unbounded')
    lidMap.reset()
  })

  console.log('\n=== Group admin (LID/PN) and antilink ===')
  const groupAdmin = require('../lib/group-admin.js')

  await test('admin check matches LID participants by phone number (fromMe)', () => {
    const participants = [
      { id: '111111111111111@lid', jid: '628111111111@s.whatsapp.net', lid: '111111111111111@lid', admin: 'admin' },
      { id: '222222222222222@lid', jid: '628222222222@s.whatsapp.net', lid: '222222222222222@lid', admin: null }
    ]
    const fromMe = { sender: '628111111111@s.whatsapp.net', key: { fromMe: true } }
    assert.strictEqual(groupAdmin.isSenderAdmin(participants, fromMe), true)
    assert.strictEqual(groupAdmin.isSenderAdmin(participants, { sender: '222222222222222@lid' }), false)
  })

  await test('admin check matches PN participants by LID and vice versa', () => {
    const pnList = [{ id: '628333333333@s.whatsapp.net', lid: '333333333333333@lid', admin: 'superadmin' }]
    assert.strictEqual(groupAdmin.isSenderAdmin(pnList, { sender: '333333333333333@lid' }), true)
    assert.strictEqual(groupAdmin.isSenderAdmin(pnList, { sender: '628333333333:7@s.whatsapp.net' }), true)
    const lidList = [{ id: '444444444444444@lid', jid: '628444444444@s.whatsapp.net', admin: 'admin' }]
    assert.strictEqual(groupAdmin.isSenderAdmin(lidList, { sender: '628444444444@s.whatsapp.net' }), true)
  })

  await test('bot admin detection uses both conn.user.id and conn.user.lid', () => {
    const participants = [{ id: '999999999999999@lid', admin: 'admin' }]
    const conn = { user: { id: '6281901821027:12@s.whatsapp.net', lid: '999999999999999@lid' } }
    assert.strictEqual(groupAdmin.isBotAdmin(participants, conn), true)
    assert.strictEqual(groupAdmin.isBotAdmin([{ id: '111111111111111@lid', admin: null }], conn), false)
    assert.strictEqual(groupAdmin.jidNumber('6281901821027:12@s.whatsapp.net'), '6281901821027')
  })

  await test('group config is stored on the persistent auth volume', async () => {
    const os = require('os')
    const dbFile = path.join(os.tmpdir(), `pecado-groups-${process.pid}-${Date.now()}.json`)
    process.env.GROUP_DB_PATH = dbFile
    const dbModulePath = require.resolve('../lib/group-db.js')
    delete require.cache[dbModulePath]
    const db = require(dbModulePath)
    db.setGroupConfig('120363000000000001@g.us', { antilink: true })
    delete require.cache[dbModulePath]
    const reloaded = require(dbModulePath)
    assert.strictEqual(reloaded.isAntilinkEnabled('120363000000000001@g.us'), true)
    assert.strictEqual(reloaded.isMemberLockEnabled('120363000000000001@g.us'), false)
    reloaded.setGroupConfig('120363000000000001@g.us', { memberLock: true })
    delete require.cache[dbModulePath]
    const reloadedLock = require(dbModulePath)
    assert.strictEqual(reloadedLock.isMemberLockEnabled('120363000000000001@g.us'), true)
    assert.strictEqual(reloadedLock.isAntilinkEnabled('120363000000000001@g.us'), true, 'settings must not overwrite each other')
    assert.ok(fs.existsSync(dbFile), 'group db file must be written')
    fs.unlinkSync(dbFile)
    delete process.env.GROUP_DB_PATH
    delete require.cache[dbModulePath]
  })

  await test('group member lock lets admins, owner and the bot through only', async () => {
    const groupAccess = require('../lib/group-access.js')
    const participants = [
      { id: '111111111111111@lid', jid: '628111111111@s.whatsapp.net', lid: '111111111111111@lid', admin: 'admin' },
      { id: '222222222222222@lid', jid: '628222222222@s.whatsapp.net', lid: '222222222222222@lid', admin: null }
    ]
    let calls = 0
    const conn = {
      groupMetadata: async () => {
        calls++
        return { participants }
      }
    }
    const config = { ownerNumber: '628999999999' }
    const member = { isGroup: true, chat: '120363000000000001@g.us', sender: '628222222222@s.whatsapp.net' }
    const admin = { ...member, sender: '111111111111111@lid' }
    const owner = { ...member, sender: '628999999999@s.whatsapp.net' }
    const ownerViaPn = { ...member, sender: '333333333333333@lid', key: { participantPn: '628999999999@s.whatsapp.net' } }
    const fromMe = { ...member, fromMe: true, sender: '6281901821027@s.whatsapp.net' }
    const dm = { isGroup: false, chat: '628222222222@s.whatsapp.net', sender: '628222222222@s.whatsapp.net' }

    groupAccess.resetCache()
    assert.strictEqual(await groupAccess.canUseBot({ conn, m: member, config }), false)
    assert.strictEqual(await groupAccess.canUseBot({ conn, m: admin, config }), true)
    assert.strictEqual(await groupAccess.canUseBot({ conn, m: owner, config }), true)
    assert.strictEqual(await groupAccess.canUseBot({ conn, m: ownerViaPn, config }), true)
    assert.strictEqual(await groupAccess.canUseBot({ conn, m: fromMe, config }), true)
    assert.strictEqual(await groupAccess.canUseBot({ conn, m: dm, config }), true)
    assert.strictEqual(calls, 1, 'group metadata must be cached across checks')
    groupAccess.resetCache()
  })

  await test('violation strikes persist per group, cap at 3 and keep other settings', async () => {
    const os = require('os')
    const dbFile = path.join(os.tmpdir(), `pecado-strikes-${process.pid}-${Date.now()}.json`)
    process.env.GROUP_DB_PATH = dbFile
    const dbPath = require.resolve('../lib/group-db.js')
    const strikesPath = require.resolve('../lib/group-strikes.js')
    delete require.cache[dbPath]
    delete require.cache[strikesPath]
    const db = require(dbPath)
    const chat = '120363000000000010@g.us'
    const key = 'lid:222222222222222'

    db.setGroupConfig(chat, { antilink: true, memberLock: true })
    assert.strictEqual(db.getStrike(chat, key), null)
    assert.strictEqual(db.addStrike(chat, key, 'link').count, 1)
    assert.strictEqual(db.addStrike(chat, key, 'link').count, 2)
    assert.strictEqual(db.addStrike(chat, key, 'toxic').count, 3)
    assert.strictEqual(db.addStrike(chat, key, 'extra').count, 3, 'strikes must cap at 3')
    assert.strictEqual(db.getStrike(chat, key).reasons.length, 4)

    delete require.cache[dbPath]
    const reloaded = require(dbPath)
    assert.strictEqual(reloaded.getStrike(chat, key).count, 3)
    assert.strictEqual(reloaded.isAntilinkEnabled(chat), true)
    assert.strictEqual(reloaded.isMemberLockEnabled(chat), true, 'strikes must not overwrite settings')
    assert.strictEqual(reloaded.resetStrike(chat, key), true)
    assert.strictEqual(reloaded.getStrike(chat, key), null)
    assert.strictEqual(reloaded.resetStrike(chat, key), false)

    fs.unlinkSync(dbFile)
    delete process.env.GROUP_DB_PATH
    delete require.cache[dbPath]
    delete require.cache[strikesPath]
  })

  await test('third violation auto-kicks member only when the bot is admin', async () => {
    const os = require('os')
    const dbFile = path.join(os.tmpdir(), `pecado-autokick-${process.pid}-${Date.now()}.json`)
    process.env.GROUP_DB_PATH = dbFile
    const dbPath = require.resolve('../lib/group-db.js')
    const strikesPath = require.resolve('../lib/group-strikes.js')
    delete require.cache[dbPath]
    delete require.cache[strikesPath]
    require(dbPath)
    const strikes = require(strikesPath)
    const chat = '120363000000000011@g.us'
    const participants = [
      { id: '999999999999999@lid', jid: '628999999999@s.whatsapp.net', admin: 'admin' },
      { id: '111111111111111@lid', jid: '628111111111@s.whatsapp.net', admin: 'admin' },
      { id: '222222222222222@lid', jid: '628222222222@s.whatsapp.net', admin: null },
      { id: '333333333333333@lid', jid: '628333333333@s.whatsapp.net', admin: null }
    ]
    const conn = {
      user: { id: '628999999999:12@s.whatsapp.net', lid: '999999999999999@lid' },
      removed: [],
      groupParticipantsUpdate: async (jid, ids, action) => {
        conn.removed.push({ jid, ids, action })
        return [{ status: '200' }]
      }
    }
    const admin = participants[1]
    const member = participants[2]
    const otherMember = participants[3]

    assert.strictEqual(strikes.senderParticipant(participants, { sender: member.jid }).id, member.id, 'PN sender must resolve to LID participant')
    const adminViolation = strikes.recordViolation({ groupId: chat, participants, participant: admin, reason: 'x', conn })
    assert.strictEqual(adminViolation.ok, false)
    assert.strictEqual(adminViolation.reason, 'admin_exempt')

    assert.strictEqual(strikes.recordViolation({ groupId: chat, participants, participant: member, reason: 'link', conn }).count, 1)
    assert.strictEqual(strikes.recordViolation({ groupId: chat, participants, participant: member, reason: 'link', conn }).count, 2)
    assert.strictEqual(conn.removed.length, 0, 'must not kick before 3 violations')
    assert.strictEqual(strikes.recordViolation({ groupId: chat, participants, participant: member, reason: 'link', conn }).count, 3)

    const kicked = await strikes.tryAutoKick({ conn, chat, participants, participant: member })
    assert.strictEqual(kicked.kicked, true)
    assert.deepStrictEqual(conn.removed, [{ jid: chat, ids: [member.id], action: 'remove' }])
    assert.strictEqual(strikes.getViolation(chat, member), null, 'strikes reset after successful kick')

    const botNotAdmin = participants.map(p => p.id === conn.user.lid ? { ...p, admin: null } : p)
    for (let i = 0; i < 3; i++) {
      strikes.recordViolation({ groupId: chat, participants: botNotAdmin, participant: otherMember, reason: 'link', conn })
    }
    const noKick = await strikes.tryAutoKick({ conn, chat, participants: botNotAdmin, participant: otherMember })
    assert.strictEqual(noKick.kicked, false)
    assert.strictEqual(noKick.reason, 'bot_not_admin')
    assert.strictEqual(conn.removed.length, 1, 'non-admin bot must not call remove')

    fs.unlinkSync(dbFile)
    delete process.env.GROUP_DB_PATH
    delete require.cache[dbPath]
    delete require.cache[strikesPath]
  })

  console.log('\n=== Static compatibility checks (Tier 1) ===')
  await test('index.js wires auto-recovery, scheduler, alerts and metrics', () => {
    const src = read('index.js')
    assert.ok(src.includes('createReconnectScheduler'))
    assert.ok(src.includes('createAlertManager'))
    assert.ok(src.includes('createMessageDedup'))
    assert.ok(src.includes('planReconnect'))
    assert.ok(src.includes('classifyDisconnect'))
    assert.ok(src.includes('getRuntimeStats'))
    assert.ok(src.includes('safeStreamErrorInfo'))
    assert.ok(src.includes('needs_action'))
    assert.ok(src.includes('monitorEventLoopDelay'))
  })
  await test('index.js disables history sync and yields during big batches', () => {
    const src = read('index.js')
    assert.ok(src.includes('shouldSyncHistoryMessage: () => false'), 'history sync must be disabled')
    assert.ok(src.includes('batchProcessed'), 'upsert loop must yield to the event loop')
    assert.ok(src.includes('EventLoop] Lag maksimum'), 'event loop stall must be logged')
  })
  await test('patch-baileys bounds the decrypt storm in libsignal', () => {
    const src = read('scripts/patch-baileys.js')
    assert.ok(src.includes('cheap-bad-mac'), 'Bad MAC must not capture stacks')
    assert.ok(src.includes('MAX_SESSION_CANDIDATES = 8'), 'candidate sessions must be capped')
    assert.ok(src.includes('CLOSED_SESSIONS_MAX = 10'), 'archived sessions must stay bounded')
  })
  await test('patch-baileys acks status stanzas and guards retry/PDO failures', () => {
    const src = read('scripts/patch-baileys.js')
    assert.ok(src.includes('PECADO PATCH (status-ack)'), 'missing CB:status ack patch')
    assert.ok(src.includes('ws.on(\'CB:status\''), 'status handler must be registered')
    assert.ok(src.includes("onUnexpectedError(error, 'handling retry request')"), 'retryMutex rejection must be caught')
    assert.ok(src.includes('PECADO PATCH (pdo-guard)'), 'PDO failure must not abort retry receipt')
    assert.ok(src.includes('PECADO PATCH (rvo-unavailable)'), 'unavailable view-once placeholders must be logged/guarded')
    assert.ok(src.includes('PECADO PATCH (ws-close-info)'), 'raw ws close info must be preserved')
    const recvPath = path.join(ROOT, 'node_modules', '@whiskeysockets', 'baileys', 'lib', 'Socket', 'messages-recv.js')
    const socketPath = path.join(ROOT, 'node_modules', '@whiskeysockets', 'baileys', 'lib', 'Socket', 'socket.js')
    if (!fs.existsSync(recvPath)) return
    const recvSrc = fs.readFileSync(recvPath, 'utf8')
    assert.ok(recvSrc.includes("ws.on('CB:status'"), 'installed Baileys must ack status stanzas')
    assert.ok(recvSrc.includes("handling retry request"), 'installed Baileys must catch retryMutex rejection')
    assert.ok(recvSrc.includes('PECADO PATCH (pdo-guard)'), 'installed Baileys must guard PDO failure')
    assert.ok(recvSrc.includes('PECADO PATCH (rvo-unavailable)'), 'installed Baileys must log unavailable placeholders')
    if (fs.existsSync(socketPath)) {
      assert.ok(fs.readFileSync(socketPath, 'utf8').includes('closeCode: code'), 'installed Baileys must record ws close code')
    }
  })
  await test('patch-baileys registers sessions as Android companion for view-once fanout', async () => {
    const src = read('scripts/patch-baileys.js')
    assert.ok(src.includes('PECADO PATCH (android-companion-browsers)'), 'androidPhone preset patch missing')
    assert.ok(src.includes('PECADO PATCH (android-companion-ua)'), 'Android UserAgent patch missing')
    assert.ok(src.includes('PECADO PATCH (android-companion-webinfo)'), 'Android webInfo omission patch missing')
    assert.ok(src.includes('PECADO PATCH (android-companion-platform)'), 'ANDROID_PHONE platform patch missing')
    assert.ok(src.includes('PECADO PATCH (android-companion-reg)'), 'Android registration version patch missing')
    assert.ok(src.includes('PECADO PATCH (android-companion-pairing)'), 'Android pairing display patch missing')
    const indexSrc = read('index.js')
    assert.ok(indexSrc.includes("androidPhone: (name = 'Chrome') => [name, 'Android', '15']"), 'fallback androidPhone preset missing')
    assert.ok(indexSrc.includes('browser: SESSION_BROWSER'), 'socket must use the Android companion browser')
    assert.ok(!indexSrc.includes("browser: Browsers.ubuntu('Chrome')"), 'old Ubuntu browser must not remain')

    const baileysLib = path.join(ROOT, 'node_modules', '@whiskeysockets', 'baileys', 'lib')
    const validatePath = path.join(baileysLib, 'Utils', 'validate-connection.js')
    const socketPath = path.join(baileysLib, 'Socket', 'socket.js')
    const genericsPath = path.join(baileysLib, 'Utils', 'generics.js')
    const protoPath = path.join(ROOT, 'node_modules', '@whiskeysockets', 'baileys', 'WAProto', 'index.js')
    if (!fs.existsSync(validatePath)) return // dependencies not installed
    const genericsSrc = fs.readFileSync(genericsPath, 'utf8')
    assert.ok(genericsSrc.includes("androidPhone: browser => [browser, 'Android', '15']"), 'installed Browsers.androidPhone missing')
    const validateSrc = fs.readFileSync(validatePath, 'utf8')
    assert.ok(validateSrc.includes('PECADO PATCH (android-companion-ua)'), 'installed Android UserAgent patch missing')
    assert.ok(validateSrc.includes('proto.ClientPayload.UserAgent.Platform.ANDROID'), 'installed UserAgent must use ANDROID')
    assert.ok(validateSrc.includes('PECADO PATCH (android-companion-reg)'), 'installed Android registration patch missing')
    const socketSrc = fs.readFileSync(socketPath, 'utf8')
    assert.ok(socketSrc.includes('PECADO PATCH (android-companion-pairing)'), 'installed Android pairing patch missing')
    assert.ok(socketSrc.includes('${browser[0]} (${browser[1]})'), 'installed pairing display must be Browser (OS) for Android')

    const { pathToFileURL } = require('url')
    const validate = await import(pathToFileURL(validatePath).href)
    const { proto } = await import(pathToFileURL(protoPath).href)
    const config = {
      version: [2, 3000, 1056449320],
      browser: ['Chrome', 'Android', '15'],
      syncFullHistory: false,
      countryCode: 'ID'
    }
    const login = validate.generateLoginNode('628123456789:4@s.whatsapp.net', config)
    assert.strictEqual(login.userAgent.platform, proto.ClientPayload.UserAgent.Platform.ANDROID)
    assert.strictEqual(login.userAgent.device, 'Android')
    assert.ok(!login.webInfo, 'Android login payload must omit webInfo')
    const reg = validate.generateRegistrationNode({
      registrationId: 1,
      signedPreKey: { keyId: 1, keyPair: { public: Buffer.alloc(32) }, signature: Buffer.alloc(64) },
      signedIdentityKey: { public: Buffer.alloc(32) }
    }, config)
    assert.strictEqual(reg.userAgent.platform, proto.ClientPayload.UserAgent.Platform.ANDROID)
    assert.ok(!reg.webInfo, 'Android registration payload must omit webInfo')
    const props = proto.DeviceProps.decode(reg.devicePairingData.deviceProps)
    assert.strictEqual(props.platformType, proto.DeviceProps.PlatformType.ANDROID_PHONE)
    assert.strictEqual(props.version.primary, 10)
    assert.strictEqual(props.version.secondary, 15)
    assert.strictEqual(props.version.tertiary, 7)
  })
  await test('offline reconnect messages are processed while stale backlog stays dropped', () => {
    const src = read('index.js')
    assert.ok(src.includes("chatUpdate.type !== 'notify' && chatUpdate.type !== 'append'"), 'offline append messages must be accepted')
    assert.ok(src.includes('msgTimestamp < session.connectedAt - 30'), 'stale backlog filter must stay')
    assert.ok(src.includes('isMessageProcessed(number, msgId)'), 'dedup must stay')
    assert.ok(src.includes('closeCode') && src.includes('childClass'), 'close diagnostics must expose ws code and stream child class')
  })
  await test('applied libsignal patches are active and cheap', () => {
    const cryptoPath = path.join(ROOT, 'node_modules', 'libsignal', 'src', 'crypto.js')
    const cipherPath = path.join(ROOT, 'node_modules', 'libsignal', 'src', 'session_cipher.js')
    const recordPath = path.join(ROOT, 'node_modules', 'libsignal', 'src', 'session_record.js')
    if (!fs.existsSync(cryptoPath)) return // dependencies not installed
    assert.ok(fs.readFileSync(cipherPath, 'utf8').includes('MAX_SESSION_CANDIDATES = 8'))
    assert.ok(fs.readFileSync(recordPath, 'utf8').includes('CLOSED_SESSIONS_MAX = 10'))
    const crypto = require(cryptoPath)
    let err
    try {
      crypto.verifyMAC(Buffer.alloc(8), Buffer.alloc(32), Buffer.alloc(8), 8)
    } catch (e) { err = e }
    assert.ok(err, 'verifyMAC must throw on a bad MAC')
    assert.strictEqual(err.message, 'Bad MAC')
    assert.ok(String(err.stack).length < 40, 'Bad MAC must not materialize a stack')
  })
  await test('send path re-addresses LID text/media/relay and watches ack errors', () => {
    const indexSrc = read('index.js')
    assert.ok(indexSrc.includes("require('./lib/lid-map.js')"), 'index.js must load the LID map')
    assert.ok(indexSrc.includes('resolveSendTarget'), 'sendMessage hook must resolve the delivery namespace')
    assert.ok(indexSrc.includes('resolveChatTarget'), 'relayMessage hook must resolve the delivery namespace')
    assert.ok(indexSrc.includes('selfJids'), 'self PN and LID must both be blocked as targets')
    assert.ok(indexSrc.includes('withoutCrossNamespaceQuote'), 'cross-namespace quotes must be dropped')
    assert.ok(indexSrc.includes('transientSendError'), 'closed-socket sends must retry once')
    assert.ok(indexSrc.includes("conn.ev.on('chats.phoneNumberShare'"), 'phone-number share events should teach LID<->PN')
    assert.ok(indexSrc.includes("conn.ev.on('messages.update'"), 'ack errors must be observable')
    assert.ok(indexSrc.includes('[Send]'), 're-addressing must be logged (masked)')
    assert.ok(indexSrc.includes('stripAudioAdReply'), 'audio must not ship a thumbnail-less externalAdReply')
    const lidSrc = read('lib/lid-map.js')
    assert.ok(lidSrc.includes('isProtocolContent'), 'protocol payloads must not be re-addressed')
    const msgSrc = read('lib/msg.js')
    assert.ok(msgSrc.includes('lidMap.rememberKey'), 'inbound stanzas must teach LID<->PN')
    assert.ok(!msgSrc.includes('LID_PN_CACHE_MAX'), 'ad-hoc LID map must live in lid-map.js')
  })
  await test('antilink and Xevo use LID/PN-aware admin checks', () => {
    const xevoSrc = read('Xevo.js')
    assert.ok(xevoSrc.includes("require('./lib/group-admin.js')"))
    assert.ok(xevoSrc.includes('isSenderAdmin(participants, m)'))
    assert.ok(xevoSrc.includes('isBotAdmin(participants, conn)'))
    assert.ok(!xevoSrc.includes("p.id.split('@')[0] === senderNum"), 'old PN-only admin check must be gone')
    assert.ok(xevoSrc.includes('[AntiLink] link grup dihapus'), 'deletions must be observable')
    const pluginSrc = read('plugins/group/antilink.js')
    assert.ok(pluginSrc.includes("require('../../lib/group-admin.js')"))
    assert.ok(pluginSrc.includes('isSenderAdmin(participants, m)'))
    assert.ok(!pluginSrc.includes("p.id.split('@')[0] === senderNumber"))
    const dbSrc = read('lib/group-db.js')
    assert.ok(dbSrc.includes("path.join(AUTH_ROOT, 'groups.json')"), 'group db must live on the auth volume')
    assert.ok(dbSrc.includes('migrateLegacyDb'), 'legacy data/groups.json must be migrated once')
  })
  await test('kick and warn commands are LID/PN-safe and anti-link feeds strikes', () => {
    const kickSrc = read('plugins/group/admin.js')
    assert.ok(kickSrc.includes("name: 'kick'"))
    assert.ok(kickSrc.includes('isSenderAdmin(participants, m)'))
    assert.ok(kickSrc.includes('findParticipant(participants'))
    assert.ok(kickSrc.includes("'remove'"))
    assert.ok(!kickSrc.includes("p.id.split('@')[0] === senderNumber"))
    const warnSrc = read('plugins/group/warn.js')
    assert.ok(warnSrc.includes("name: 'warn'"))
    assert.ok(warnSrc.includes('isSenderAdmin(participants, m)'))
    assert.ok(warnSrc.includes('groupStrikes.tryAutoKick'))
    assert.ok(warnSrc.includes('groupStrikes.recordViolation'))
    const xevoSrc = read('Xevo.js')
    assert.ok(xevoSrc.includes('*.warn* @tag [alasan]'), 'warn must be listed in .allmenu')
    assert.ok(xevoSrc.includes('*.kick* @tag'), 'kick must be listed in .allmenu')
    assert.ok(xevoSrc.includes('groupStrikes.recordViolation'), 'anti-link must add strikes')
    assert.ok(xevoSrc.includes('groupStrikes.tryAutoKick'), 'anti-link must trigger auto-kick')
    const dbSrc = read('lib/group-db.js')
    assert.ok(dbSrc.includes('MAX_STRIKES = 3'))
    assert.ok(dbSrc.includes('function addStrike'))
    assert.ok(dbSrc.includes('function resetStrike'))
  })
  await test('botlock gates member commands and is documented in the menu', () => {
    const xevoSrc = read('Xevo.js')
    assert.ok(xevoSrc.includes('isMemberLockEnabled(m.chat)'), 'command dispatch must honour the member lock')
    assert.ok(xevoSrc.includes('groupAccess.canUseBot'), 'gate must use the LID/PN-aware access helper')
    assert.ok(xevoSrc.includes('*.botlock* on/off'), 'botlock must be listed in .allmenu')
    const pluginSrc = read('plugins/group/member-lock.js')
    assert.ok(pluginSrc.includes("name: 'botlock'"))
    assert.ok(pluginSrc.includes('isSenderAdmin(participants, m)'), 'only admins may toggle the lock')
    assert.ok(pluginSrc.includes('isOwnerMessage(m)'), 'owner must be able to unlock')
    assert.ok(pluginSrc.includes('memberLock: enabled'))
    const lockSrc = read('lib/group-access.js')
    assert.ok(lockSrc.includes('CACHE_TTL_MS'), 'metadata lookups must be cached')
    assert.ok(lockSrc.includes("require('./group-admin.js')"))
  })
  await test('pclock locks private chats per contact and is documented in the menu', async () => {
    const storeFile = path.join(os.tmpdir(), `pecado-pclock-${process.pid}-${Date.now()}.json`)
    process.env.PRIVATE_LOCK_PATH = storeFile
    const lockPath = require.resolve('../lib/private-lock.js')
    const pluginPath = require.resolve('../plugins/tools/private-lock.js')
    delete require.cache[lockPath]
    delete require.cache[pluginPath]
    const lock = require(lockPath)

    const contactMsg = { isGroup: false, chat: '628123456789@s.whatsapp.net', sender: '628123456789@s.whatsapp.net', fromMe: false, key: {} }
    const otherMsg = { isGroup: false, chat: '628777777777@s.whatsapp.net', sender: '628777777777@s.whatsapp.net', fromMe: false, key: {} }
    const groupMsg = { isGroup: true, chat: '120363000000000001@g.us', sender: '628123456789@s.whatsapp.net' }

    assert.strictEqual(lock.isLocked(contactMsg), false)
    lock.lockIdentities(lock.identitiesForMessage(contactMsg))
    assert.strictEqual(lock.isLocked(contactMsg), true)
    assert.strictEqual(lock.isLocked(otherMsg), false)
    assert.strictEqual(lock.isLocked(groupMsg), false, 'group chats are governed by botlock, not pclock')
    assert.strictEqual(
      lock.isLocked({ isGroup: false, chat: '999999999999999@lid', fromMe: false, key: { senderPn: '628123456789@s.whatsapp.net' } }),
      true,
      'LID-addressed DM must match the stored PN entry'
    )
    assert.strictEqual(
      lock.isLocked({ isGroup: false, chat: '628123456789@s.whatsapp.net', sender: '628000000000@s.whatsapp.net', fromMe: true, key: {} }),
      true,
      'fromMe messages resolve the contact from the chat, not the bot account'
    )

    delete require.cache[lockPath]
    const reloaded = require(lockPath)
    assert.strictEqual(reloaded.isLocked(contactMsg), true, 'lock must survive restart')
    assert.strictEqual(reloaded.listContacts().length, 1)

    assert.strictEqual(reloaded.unlockIdentities(reloaded.identitiesForJids(['628123456789@s.whatsapp.net'])), true)
    assert.strictEqual(reloaded.isLocked(contactMsg), false)
    assert.strictEqual(reloaded.unlockIdentities(reloaded.identitiesForJids(['628123456789@s.whatsapp.net'])), false)

    reloaded.setGlobal(true)
    assert.strictEqual(reloaded.isLocked(otherMsg), true)
    assert.strictEqual(reloaded.isLocked(groupMsg), false)
    reloaded.setGlobal(false)
    assert.strictEqual(reloaded.isLocked(otherMsg), false)

    // Plugin behaviour: owner-only, toggles current DM, unlocks by number from a group.
    delete require.cache[lockPath]
    delete require.cache[pluginPath]
    const plugin = require(pluginPath)
    const privateLock = require(lockPath)
    const replies = []
    const reply = (text) => { replies.push(String(text)) }
    const conn = { user: { id: '628000000000:5@s.whatsapp.net', lid: '555555555555555@lid' } }
    const ownerDm = { isGroup: false, chat: contactMsg.chat, sender: '628000000000@s.whatsapp.net', fromMe: true, key: {} }
    const ownerGroup = { isGroup: true, chat: '120363000000000001@g.us', sender: '628000000000@s.whatsapp.net', fromMe: true, key: {} }

    await plugin.run({ conn, m: contactMsg, args: ['on'], reply })
    assert.ok(replies.pop().includes('Owner Bot'), 'non-owner must be rejected')
    assert.strictEqual(privateLock.isLocked(contactMsg), false)

    await plugin.run({ conn, m: ownerDm, args: ['on'], reply })
    assert.ok(replies.pop().includes('DIKUNCI'))
    assert.strictEqual(privateLock.isLocked(contactMsg), true)

    await plugin.run({ conn, m: ownerGroup, args: ['off', '628123456789'], reply })
    assert.ok(replies.pop().includes('DIBUKA'))
    assert.strictEqual(privateLock.isLocked(contactMsg), false)

    await plugin.run({ conn, m: ownerGroup, args: ['all', 'on'], reply })
    assert.ok(replies.pop().includes('KUNCI GLOBAL AKTIF'))
    assert.strictEqual(privateLock.isGlobal(), true)
    await plugin.run({ conn, m: ownerGroup, args: ['all', 'off'], reply })
    assert.ok(replies.pop().includes('KUNCI GLOBAL NONAKTIF'))
    assert.strictEqual(privateLock.isGlobal(), false)

    if (fs.existsSync(storeFile)) fs.unlinkSync(storeFile)
    delete process.env.PRIVATE_LOCK_PATH
    delete require.cache[lockPath]
    delete require.cache[pluginPath]

    const xevoSrc = read('Xevo.js')
    assert.ok(xevoSrc.includes("require('./lib/private-lock.js')"))
    assert.ok(xevoSrc.includes('privateLock.isLocked(m)'), 'command dispatch must honour the private lock')
    assert.ok(xevoSrc.includes('*.pclock* on/off'), 'pclock must be listed in .allmenu')
    const pluginSrc = read('plugins/tools/private-lock.js')
    assert.ok(pluginSrc.includes("name: 'pclock'"))
    assert.ok(pluginSrc.includes('isOwnerMessage(m)'), 'only the owner may toggle the lock')
    const libSrc = read('lib/private-lock.js')
    assert.ok(libSrc.includes("path.join(AUTH_ROOT, 'private-lock.json')"), 'lock store must live on the auth volume')
  })
  await test('server.js exposes runtime metrics on /healthz', () => {
    const src = read('server.js')
    assert.ok(src.includes('getRuntimeStats'))
    assert.ok(src.includes('eventLoopLagMs'))
    assert.ok(src.includes('reconnect:'))
  })

  console.log('\n=== Saweria donatur & badge ===')
  const crypto = require('crypto')
  const TEST_SAWERIA_KEY = 'saweria-stream-key-test'
  const saweriaStore = path.join(os.tmpdir(), `pecado-saweria-${process.pid}-${Date.now()}.json`)
  process.env.SAWERIA_DB_PATH = saweriaStore
  const saweriaPath = require.resolve('../lib/saweria.js')
  const donorBadgePath = require.resolve('../lib/donor-badge.js')
  const donasiPluginPath = require.resolve('../plugins/tools/donasi.js')
  const saweriaPluginPath = require.resolve('../plugins/tools/saweria.js')
  for (const p of [saweriaPath, donorBadgePath, donasiPluginPath, saweriaPluginPath]) delete require.cache[p]
  const donorBadge = require(donorBadgePath)
  const saweria = require(saweriaPath)
  const donasiPlugins = require(donasiPluginPath)
  const donasiPlugin = donasiPlugins.find(p => p.name === 'donasi')
  const profilPlugin = donasiPlugins.find(p => p.name === 'profil')
  const topDonaturPlugin = donasiPlugins.find(p => p.name === 'topdonatur')
  const saweriaAdmin = require(saweriaPluginPath)

  const sent = []
  const ownerNotes = []
  let transportFail = false

  function resetTransport() {
    sent.length = 0
    ownerNotes.length = 0
    transportFail = false
    saweria.setTransport({
      send: async (target, text) => {
        if (transportFail) return { ok: false, error: 'simulasi gagal' }
        sent.push({ target, text })
        return { ok: true }
      },
      notifyOwner: async (text) => {
        ownerNotes.push(String(text))
        return { ok: true }
      },
      retryDelaysMs: []
    })
  }

  function resetSaweriaStore() {
    try {
      if (fs.existsSync(saweriaStore)) fs.unlinkSync(saweriaStore)
    } catch { }
    resetTransport()
    saweria.getSummary()
    // Tes memakai store bersih tanpa target default dari config.json.
    saweria.updateSettings({
      link: saweria.defaultLink(),
      announce: true,
      announcerNumber: '',
      announceTargets: []
    })
  }

  const dmMessage = (number, extra = {}) => Object.assign({
    isGroup: false,
    chat: `${number}@s.whatsapp.net`,
    sender: `${number}@s.whatsapp.net`,
    fromMe: false,
    pushName: 'Pengguna',
    key: {
      remoteJid: `${number}@s.whatsapp.net`,
      senderPn: `${number}@s.whatsapp.net`
    }
  }, extra)

  const createDonor = (number) => {
    const msg = dmMessage(number)
    const donor = saweria.resolveDonor(msg, { create: true })
    return { msg, ...donor }
  }

  const postDonation = (opts = {}) => {
    const now = opts.now || Date.now()
    const payload = {
      version: 'v1.0',
      id: opts.id || `tx-${crypto.randomBytes(4).toString('hex')}`,
      type: opts.type || 'donation',
      amount_raw: opts.amount,
      donator_name: opts.name || '',
      donator_email: opts.email || '',
      message: opts.message || '',
      created_at: new Date(now).toISOString()
    }
    const signature = opts.signature || saweria.computeSignature(TEST_SAWERIA_KEY, payload)
    const result = saweria.handleWebhook({
      rawBody: opts.rawBody || JSON.stringify(payload),
      signature,
      streamKey: opts.streamKey === undefined ? TEST_SAWERIA_KEY : opts.streamKey,
      now
    })
    return { payload, ...result }
  }

  const runPlugin = async (plugin, m, args = []) => {
    const replies = []
    await plugin.run({
      conn: {},
      m,
      args,
      text: args.join(' '),
      reply: async (text) => { replies.push(String(text)) }
    })
    return replies.join('\n')
  }

  resetTransport()

  await test('Saweria: default settings mengikuti config.json', () => {
    const appCfg = JSON.parse(read('config.json'))
    const defaults = saweria.getSettings()
    assert.strictEqual(defaults.link, appCfg.supportUrl)
    assert.strictEqual(defaults.announcerNumber, saweria.normalizeNumber(appCfg.saweriaAnnouncerNumber || ''))
    if (appCfg.saweriaChannelJid) {
      const target = defaults.announceTargets.find(t => t.type === 'channel' && t.jid === appCfg.saweriaChannelJid)
      assert.ok(target, 'channel default dari config harus terdaftar')
      assert.strictEqual(target.session, saweria.normalizeNumber(appCfg.saweriaAnnouncerNumber))
    }
  })

  await test('Saweria: header badge, sultan, anti-dobel & sanitizer', () => {
    assert.strictEqual(donorBadge.HEADER_RULE.length, 20)
    const emas = saweria.TIERS.find(t => t.id === 'emas')
    const header = donorBadge.replyHeader({ tier: emas, sultan: true })
    assert.strictEqual(header, '✦ 🥇 *DONATUR EMAS* ✦\n✨ *SULTAN*\n────────────────────')
    const once = donorBadge.decorateReply('Halo', { tier: emas, sultan: false })
    assert.ok(once.startsWith('✦ 🥇 *DONATUR EMAS* ✦\n────────────────────\nHalo'))
    assert.strictEqual(donorBadge.decorateReply(once, { tier: emas, sultan: false }), once, 'header tidak boleh dobel')
    assert.strictEqual(donorBadge.decorateReply('Halo', null), 'Halo')
    assert.strictEqual(donorBadge.decorateReply('Halo', { tier: null, sultan: false }), 'Halo')
    assert.strictEqual(
      donorBadge.decorateReply('Halo', { tier: null, sultan: true }),
      '✨ *SULTAN*\n────────────────────\nHalo'
    )
    assert.strictEqual(donorBadge.sanitizeText(' *Budi*\n_Anak_ ~x~ `y`\u200B\u0007 ', 32), 'Budi Anak x y')
    assert.strictEqual(donorBadge.sanitizeText('x'.repeat(200), 32).length, 32)
    assert.strictEqual(donorBadge.sanitizeText('a'.repeat(500), 160).length, 160)
    assert.strictEqual(donorBadge.sanitizeText(null), '')
    assert.strictEqual(donorBadge.formatRupiah(1250000), 'Rp1.250.000')
    assert.strictEqual(donorBadge.formatRupiah(9999), 'Rp9.999')
  })

  await test('Saweria: HMAC valid/invalid/tampered, payload guard & dedupe id', async () => {
    resetSaweriaStore()
    const base = {
      version: 'v1.0',
      id: 'hmac-base',
      type: 'donation',
      amount_raw: 15000,
      donator_name: 'Budi',
      donator_email: 'budi@mail.com',
      message: 'halo',
      created_at: new Date().toISOString()
    }
    const sig = saweria.computeSignature(TEST_SAWERIA_KEY, base)
    assert.strictEqual(saweria.verifySignature(TEST_SAWERIA_KEY, base, sig), true)
    assert.strictEqual(saweria.verifySignature(TEST_SAWERIA_KEY, base, `sha256=${sig}`), true)
    assert.strictEqual(saweria.verifySignature(TEST_SAWERIA_KEY, base, 'deadbeef'), false)
    assert.strictEqual(saweria.verifySignature('kunci-salah', base, sig), false)
    assert.strictEqual(
      saweria.verifySignature(TEST_SAWERIA_KEY, { ...base, amount_raw: 999999 }, sig),
      false,
      'payload yang diubah harus ditolak'
    )

    assert.strictEqual(postDonation({ id: 'hmac-bad', amount: 10000, signature: 'bad' }).status, 401)
    assert.strictEqual(postDonation({ id: 'hmac-nokey', amount: 10000, streamKey: '' }).status, 503)
    assert.strictEqual(postDonation({ rawBody: '{bukan json', signature: sig }).status, 400)
    assert.strictEqual(postDonation({ id: 'hmac-bad-amount', amount: -5 }).status, 400)
    const ignored = postDonation({ id: 'hmac-ignored', type: 'subscription', amount: 1000 })
    assert.strictEqual(ignored.status, 200)
    assert.strictEqual(ignored.body.ignored, true)
    const huge = 'x'.repeat(saweria.WEBHOOK_MAX_BODY + 1)
    assert.strictEqual(postDonation({ rawBody: huge, signature: sig }).status, 413)

    const valid = postDonation({ id: 'hmac-valid-1', amount: 15000, name: 'Hmac', message: 'halo' })
    assert.strictEqual(valid.status, 200)
    assert.deepStrictEqual(valid.body, { ok: true })
    const duplicate = postDonation({ id: 'hmac-valid-1', amount: 15000, name: 'Hmac', message: 'halo' })
    assert.strictEqual(duplicate.status, 200)
    assert.strictEqual(duplicate.body.duplicate, true)
    await saweria.flushProcessing()
    const tx = saweria.findTx(JSON.parse(fs.readFileSync(saweriaStore, 'utf8')), 'hmac-valid-1')
    assert.ok(tx, 'transaksi valid harus tercatat')
  })

  await test('Saweria: tautan kode (case-insensitive), gifting, email hash & anti-plaintext', async () => {
    resetSaweriaStore()
    const budi = createDonor('628111111111')
    assert.ok(/^DON-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/.test(budi.user.code), 'format kode unik')
    const store = JSON.parse(fs.readFileSync(saweriaStore, 'utf8'))
    assert.strictEqual(store.codeIndex[budi.user.code], budi.key)

    const first = postDonation({
      id: 'code-1',
      amount: 50000,
      name: 'Budi',
      email: 'budi@mail.com',
      message: `sawer ${budi.user.code.toLowerCase().replace('-', ' ')} semangat`,
      now: Date.parse('2026-12-01T05:00:00Z')
    })
    assert.strictEqual(first.status, 200)
    await saweria.flushProcessing()
    let donor = saweria.resolveDonor(budi.msg)
    assert.strictEqual(donor.user.total, 50000)
    assert.strictEqual(donor.badge.tier.label, 'PATRON')
    assert.strictEqual(donor.badge.sultan, false)
    const tx1 = saweria.findTx(JSON.parse(fs.readFileSync(saweriaStore, 'utf8')), 'code-1')
    assert.strictEqual(tx1.status, 'matched')
    assert.strictEqual(tx1.matchedBy, 'code')
    assert.strictEqual(tx1.announced, true)
    assert.ok(ownerNotes.some(t => t.includes('DONASI COCOK') && t.includes('Kode')))

    // Gifting: donasi memakai kode milik Budi masuk ke Budi walau nama donatur berbeda.
    postDonation({
      id: 'code-gift-1',
      amount: 10000,
      name: 'Teman',
      message: `buat ${budi.user.code}`,
      now: Date.parse('2026-12-02T05:00:00Z')
    })
    await saweria.flushProcessing()
    donor = saweria.resolveDonor(budi.msg)
    assert.strictEqual(donor.user.total, 60000, 'gifting kode menambah total pemilik kode')
    assert.strictEqual(donor.badge.tier.label, 'PATRON')

    // Email: di-hash SHA-256, masked di kartu, tidak pernah plaintext di file.
    const siti = createDonor('628222222222')
    const linked = saweria.linkDonationEmail(siti.msg, 'Siti@Mail.com')
    assert.strictEqual(linked.ok, true)
    assert.strictEqual(linked.emailMask, 's***@mail.com')
    const clash = saweria.linkDonationEmail(budi.msg, 'siti@mail.com')
    assert.strictEqual(clash.ok, false, 'email tidak boleh tertaut ke dua user')
    postDonation({
      id: 'email-1',
      amount: 10000,
      name: 'Siti',
      email: 'siti@mail.com',
      message: 'tanpa kode',
      now: Date.parse('2026-12-03T05:00:00Z')
    })
    await saweria.flushProcessing()
    const sitiDonor = saweria.resolveDonor(siti.msg)
    assert.strictEqual(sitiDonor.user.total, 10000)
    assert.strictEqual(sitiDonor.badge.tier.label, 'SUPPORTER')
    assert.strictEqual(sitiDonor.user.emailMask, 's***@mail.com')
    assert.ok(!fs.readFileSync(saweriaStore, 'utf8').toLowerCase().includes('siti@mail.com'), 'email plaintext tidak boleh tersimpan')
    const tx2 = saweria.findTx(JSON.parse(fs.readFileSync(saweriaStore, 'utf8')), 'email-1')
    assert.strictEqual(tx2.matchedBy, 'email')
    assert.strictEqual(sitiDonor.user.emailMask, 's***@mail.com')
    // Donasi berikutnya dengan email sama (beda kapitalisasi, tanpa kode) tetap otomatis kecatat.
    postDonation({
      id: 'email-2',
      amount: 15000,
      name: 'Siti',
      email: 'SITI@MAIL.COM',
      message: 'donasi kedua tanpa kode',
      now: Date.parse('2026-12-03T06:00:00Z')
    })
    await saweria.flushProcessing()
    const sitiDonor2 = saweria.resolveDonor(siti.msg)
    assert.strictEqual(sitiDonor2.user.total, 25000, 'email tertaut harus mencocokkan donasi berkali-kali')
    assert.strictEqual(sitiDonor2.badge.tier.label, 'SUPPORTER')
    const tx3 = saweria.findTx(JSON.parse(fs.readFileSync(saweriaStore, 'utf8')), 'email-2')
    assert.strictEqual(tx3.status, 'matched')
    assert.strictEqual(tx3.matchedBy, 'email')
    assert.strictEqual(saweria.clearDonationEmail(siti.msg).ok, true)
    assert.strictEqual(saweria.resolveDonor(siti.msg).user.emailMask, '')
  })

  await test('Saweria: pending -> klaim manual, pengumuman target, retry fallback & dedupe', async () => {
    resetSaweriaStore()
    const added = saweria.addAnnounceTarget({ type: 'channel', jid: '120363000000000001@newsletter', session: '628000000000' })
    assert.strictEqual(added.ok, true)
    postDonation({
      id: 'pending-1',
      amount: 20000,
      name: 'Pending Guy',
      email: 'pending@mail.com',
      message: 'semangat',
      now: Date.parse('2026-12-04T05:00:00Z')
    })
    await saweria.flushProcessing()
    const pending = saweria.getPendingTransactions()
    assert.strictEqual(pending.length, 1)
    assert.strictEqual(pending[0].shortId.length, 8)
    assert.strictEqual(pending[0].announced, false)
    assert.ok(ownerNotes.some(t => t.includes('BELUM TERHUBUNG') && t.includes(pending[0].shortId)))
    assert.strictEqual(ownerNotes.some(t => t.includes('628333333333')), false)

    const claim = saweria.claimTransaction('pending-1', '628333333333')
    assert.strictEqual(claim.ok, true)
    await saweria.flushProcessing()
    const claimedUser = saweria.resolveDonor(dmMessage('628333333333'))
    assert.strictEqual(claimedUser.user.total, 20000)
    assert.strictEqual(claimedUser.badge.tier.id, 'supporter')
    const tx = saweria.findTx(JSON.parse(fs.readFileSync(saweriaStore, 'utf8')), 'pending-1')
    assert.strictEqual(tx.status, 'claimed')
    assert.strictEqual(tx.matchedBy, 'manual')
    assert.strictEqual(tx.announced, true)
    assert.strictEqual(sent.length, 1)
    assert.strictEqual(sent[0].target.jid, '120363000000000001@newsletter')
    assert.ok(sent[0].text.includes('💸 *DONASI MASUK!*'))
    assert.ok(sent[0].text.includes('TOP 5 DONATUR'))
    assert.ok(sent[0].text.includes('Total terkumpul: Rp20.000'))
    assert.ok(sent[0].text.includes('Pending Guy'))
    assert.ok(ownerNotes.some(t => t.includes('DONASI COCOK') && t.includes('Klaim manual')))
    assert.strictEqual(ownerNotes.some(t => t.includes('628333333333')), false, 'nomor owner notice harus ter-mask')
    assert.strictEqual(saweria.claimTransaction('pending-1', '628333333333').ok, false)

    const dup = postDonation({ id: 'pending-1', amount: 20000, name: 'Pending Guy', message: 'semangat' })
    assert.strictEqual(dup.status, 200)
    assert.strictEqual(dup.body.duplicate, true)
    await saweria.flushProcessing()
    assert.strictEqual(saweria.resolveDonor(dmMessage('628333333333')).user.total, 20000, 'duplikat tidak boleh menambah saldo')
    assert.strictEqual(sent.length, 1)

    // Semua target gagal -> fallback ke DM owner dengan pesan pengumuman.
    resetSaweriaStore()
    saweria.addAnnounceTarget({ type: 'channel', jid: '120363000000000009@newsletter' })
    const fallbackDonor = createDonor('628444555666')
    transportFail = true
    postDonation({ id: 'fail-1', amount: 10000, name: 'Fallback', message: fallbackDonor.user.code })
    await saweria.flushProcessing()
    assert.ok(ownerNotes.some(t => t.includes('Pengumuman donasi gagal terkirim') && t.includes('DONASI MASUK')))
    const failTx = saweria.findTx(JSON.parse(fs.readFileSync(saweriaStore, 'utf8')), 'fail-1')
    assert.strictEqual(failTx.announced, true)
    resetTransport()
  })

  await test('Saweria: batas tier kumulatif (maks Rp100rb), Sultan permanen & prioritas Emas', async () => {
    resetSaweriaStore()
    const cases = [
      [4999, null], [5000, 'supporter'], [49999, 'supporter'],
      [50000, 'patron'], [99999, 'patron'],
      [100000, 'emas'], [249999, 'emas'],
      [500000, 'emas']
    ]
    for (const [total, expected] of cases) {
      const tier = saweria.tierForTotal(total)
      assert.strictEqual(tier ? tier.id : null, expected, `tier total ${total}`)
    }
    assert.strictEqual(saweria.TIERS.length, 3, 'tier maksimal Donatur Emas (Rp100.000)')
    assert.strictEqual(saweria.TIERS[saweria.TIERS.length - 1].min, 100000)

    const kumulatif = createDonor('628444444444')
    for (const [i, amount] of [9999, 1, 40000, 50000, 150000, 250000].entries()) {
      postDonation({ id: `kumulatif-${i}`, amount, name: 'Kumulatif', message: `kode ${kumulatif.user.code}`, now: Date.parse('2026-12-05T05:00:00Z') + i * 1000 })
    }
    await saweria.flushProcessing()
    const kumulatifDonor = saweria.resolveDonor(kumulatif.msg)
    assert.strictEqual(kumulatifDonor.user.total, 500000)
    assert.strictEqual(kumulatifDonor.badge.tier.id, 'emas')
    assert.strictEqual(kumulatifDonor.badge.sultan, true, 'donasi tunggal 150rb/250rb memicu Sultan')

    // Sultan hanya dari satu donasi >= Rp100.000, bukan akumulasi.
    const bukanSultan = createDonor('628555555555')
    postDonation({ id: 'non-sultan-1', amount: 99999, name: 'Non Sultan', message: bukanSultan.user.code })
    await saweria.flushProcessing()
    assert.strictEqual(saweria.resolveDonor(bukanSultan.msg).badge.sultan, false)
    postDonation({ id: 'non-sultan-2', amount: 50000, name: 'Non Sultan', message: bukanSultan.user.code })
    await saweria.flushProcessing()
    let nonSultan = saweria.resolveDonor(bukanSultan.msg)
    assert.strictEqual(nonSultan.user.total, 149999)
    assert.strictEqual(nonSultan.badge.tier.id, 'emas')
    assert.strictEqual(nonSultan.badge.sultan, false, 'akumulasi bukan donasi tunggal')

    const sultanUser = createDonor('628666666666')
    postDonation({ id: 'sultan-1', amount: 100000, name: 'Sultan', message: sultanUser.user.code })
    await saweria.flushProcessing()
    let sultanDonor = saweria.resolveDonor(sultanUser.msg)
    assert.strictEqual(sultanDonor.badge.tier.id, 'emas')
    assert.strictEqual(sultanDonor.badge.sultan, true)
    postDonation({ id: 'sultan-2', amount: 10000, name: 'Sultan', message: sultanUser.user.code })
    await saweria.flushProcessing()
    sultanDonor = saweria.resolveDonor(sultanUser.msg)
    assert.strictEqual(sultanDonor.user.total, 110000)
    assert.strictEqual(sultanDonor.badge.sultan, true, 'Sultan harus permanen')
    assert.strictEqual(saweria.effectiveBadge({ total: 0, sultan: true }).sultan, true)

    const emasUser = createDonor('628777777777')
    assert.strictEqual(saweria.isPriorityMessage(emasUser.msg), false)
    postDonation({ id: 'prio-1', amount: 100000, name: 'Emas', message: emasUser.user.code })
    await saweria.flushProcessing()
    assert.strictEqual(saweria.isPriorityMessage(emasUser.msg), true, 'Donatur Emas harus dapat prioritas antrean')
    const supporter = createDonor('628888888888')
    postDonation({ id: 'prio-2', amount: 10000, name: 'Supporter', message: supporter.user.code })
    await saweria.flushProcessing()
    assert.strictEqual(saweria.isPriorityMessage(supporter.msg), false)
  })

  await test('Saweria: leaderboard urutan, seri, bulanan Asia/Jakarta & format', async () => {
    resetSaweriaStore()
    const andi = createDonor('628111000001')
    const siti = createDonor('628111000002')
    const rudi = createDonor('628111000003')
    const dec10 = Date.parse('2026-12-10T10:00:00Z')
    const dec11 = Date.parse('2026-12-11T10:00:00Z')
    const dec12 = Date.parse('2026-12-12T10:00:00Z')
    const jan5 = Date.parse('2027-01-05T10:00:00Z')
    postDonation({ id: 'lb-a', amount: 100000, name: 'Andi', message: andi.user.code, now: dec10 })
    postDonation({ id: 'lb-s', amount: 100000, name: 'Siti', message: siti.user.code, now: dec11 })
    postDonation({ id: 'lb-r1', amount: 50000, name: 'Rudi', message: rudi.user.code, now: dec12 })
    postDonation({ id: 'lb-r2', amount: 50000, name: 'Rudi', message: rudi.user.code, now: jan5 })
    await saweria.flushProcessing()

    const lbDec = saweria.getLeaderboard({ limit: 10, month: '2026-12' })
    assert.deepStrictEqual(lbDec.monthly.map(e => e.name), ['Siti', 'Andi', 'Rudi'], 'bulanan Desember urut total lalu terbaru')
    assert.deepStrictEqual(lbDec.allTime.map(e => e.name), ['Rudi', 'Siti', 'Andi'], 'all-time seri 100rb diurut donasi terbaru')
    assert.strictEqual(lbDec.totals.allTime, 300000)
    assert.strictEqual(lbDec.totals.month, 250000)
    assert.strictEqual(lbDec.allTime[0].sultan, false)
    assert.strictEqual(lbDec.allTime[1].sultan, true)
    assert.strictEqual(lbDec.allTime[2].sultan, true)

    const lbJan = saweria.getLeaderboard({ limit: 10, month: '2027-01' })
    assert.deepStrictEqual(lbJan.monthly.map(e => e.name), ['Rudi'])
    assert.strictEqual(lbJan.totals.month, 50000)
    assert.strictEqual(lbJan.totals.allTime, 300000)
    const rankAndi = saweria.getUserRank(andi.key, '2026-12')
    assert.strictEqual(rankAndi.allTime, 3)
    assert.strictEqual(rankAndi.monthly, 2)

    assert.strictEqual(saweria.monthKey(new Date('2026-12-31T18:30:00Z')), '2027-01', 'reset bulan mengikuti Asia/Jakarta')
    assert.ok(saweria.monthLabel('2027-01').toLowerCase().includes('januari'))
    const text = donorBadge.leaderboardText({
      view: 'both',
      monthLabel: saweria.monthLabel('2026-12'),
      allTime: lbDec.allTime,
      monthly: lbDec.monthly,
      totalAll: lbDec.totals.allTime,
      totalMonth: lbDec.totals.month
    })
    assert.ok(text.includes('TOP DONATUR PECADO BOT'))
    assert.ok(text.includes('BULAN INI'))
    assert.ok(text.includes('SEPANJANG MASA'))
    assert.ok(text.includes('🥇 Siti ✨ — Rp100.000'))
    assert.ok(text.includes('🥇 Andi ✨ — Rp100.000'))
    assert.ok(text.includes('🥇 Rudi — Rp100.000'))
    assert.ok(text.includes('Total bulan ini: Rp250.000'))
    assert.ok(text.includes('Total donasi: Rp300.000'))
    assert.ok(!text.includes(andi.key.split('@')[0]), 'nomor WA tidak ditampilkan di leaderboard')
  })

  await test('Saweria: antrean VIP (Emas+) didahulukan tanpa memotong task berjalan', async () => {
    const { createDispatcher } = require('../lib/task-queue.js')
    const dispatcher = createDispatcher({ globalLight: 1, globalHeavy: 1 })
    const order = []
    let releaseBlocker
    const blocker = dispatcher.dispatch('628000000000', {
      priority: 'light',
      label: 'block',
      run: () => new Promise(resolve => {
        order.push('block')
        releaseBlocker = resolve
      })
    })
    const normal1 = dispatcher.dispatch('628000000000', { priority: 'light', label: 'n1', run: async () => { order.push('normal1') } })
    const normal2 = dispatcher.dispatch('628000000000', { priority: 'light', label: 'n2', run: async () => { order.push('normal2') } })
    const vip1 = dispatcher.dispatch('628000000000', { priority: 'light', vip: true, label: 'v1', run: async () => { order.push('vip1') } })
    const vip2 = dispatcher.dispatch('628000000000', { priority: 'light', vip: true, label: 'v2', run: async () => { order.push('vip2') } })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepStrictEqual(order, ['block'], 'VIP tidak boleh memotong task yang sedang berjalan')
    assert.strictEqual(typeof releaseBlocker, 'function')
    releaseBlocker()
    await Promise.all([blocker, normal1, normal2, vip1, vip2])
    assert.deepStrictEqual(order, ['block', 'vip1', 'vip2', 'normal1', 'normal2'])
  })

  await test('Saweria: integrasi plugin, admin owner & menu/static wiring', async () => {
    resetSaweriaStore()
    const warga = dmMessage('628777777777', { pushName: 'Warga' })
    const donasiReply = await runPlugin(donasiPlugin, warga, [])
    assert.ok(donasiReply.includes('DONASI & BADGE'))
    assert.ok(/DON-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}/.test(donasiReply))
    assert.ok(donasiReply.includes('Cara sawer'))
    assert.ok(donasiReply.includes('belum tertaut'))
    assert.ok(donasiReply.includes('.donasi email nama@email.com'))

    const emailHelpReply = await runPlugin(donasiPlugin, warga, ['email'])
    assert.ok(emailHelpReply.includes('sekali saja'))

    const emailReply = await runPlugin(donasiPlugin, warga, ['email', 'warga@mail.com'])
    assert.ok(emailReply.includes('w***@mail.com'))
    assert.ok(emailReply.includes('berhasil ditautkan'))
    assert.ok(emailReply.includes('Kolom pesan boleh dikosongkan'))
    assert.ok(emailReply.includes(saweria.getSettings().link))
    const wargaDonor = saweria.resolveDonor(warga)
    assert.strictEqual(wargaDonor.user.emailHash.length, 64)

    const linkedDonasiReply = await runPlugin(donasiPlugin, warga, [])
    assert.ok(linkedDonasiReply.includes('w***@mail.com ✅'))
    assert.ok(linkedDonasiReply.includes('Siap!'))
    assert.ok(linkedDonasiReply.includes('Kolom pesan boleh dikosongkan'))
    assert.ok(linkedDonasiReply.includes('Kode gifting opsional'))
    assert.ok(!linkedDonasiReply.includes('belum tertaut'))
    assert.ok(!linkedDonasiReply.includes('Tulis kode'))

    const linkedProfilReply = await runPlugin(profilPlugin, warga, [])
    assert.ok(linkedProfilReply.includes('w***@mail.com ✅'))

    const badEmailReply = await runPlugin(donasiPlugin, warga, ['email', 'bukan-email'])
    assert.ok(badEmailReply.includes('tidak valid'))
    const unlinkReply = await runPlugin(donasiPlugin, warga, ['email', 'hapus'])
    assert.ok(unlinkReply.includes('dilepas'))
    assert.ok(unlinkReply.includes('DON-XXXX'))
    assert.strictEqual(saweria.resolveDonor(warga).user.emailMask, '')

    const profilReply = await runPlugin(profilPlugin, warga, [])
    assert.ok(profilReply.includes('PROFIL PENGGUNA'))
    assert.ok(profilReply.includes('Warga'))
    assert.ok(profilReply.includes('6287*****777'))
    assert.ok(!profilReply.includes('628777777777'))
    assert.ok(profilReply.includes('Email Saweria: -'))

    const topAll = await runPlugin(topDonaturPlugin, warga, [])
    assert.ok(topAll.includes('TOP DONATUR PECADO BOT'))
    assert.ok(topAll.includes('BULAN INI'))
    assert.ok(topAll.includes('SEPANJANG MASA'))
    const topMonth = await runPlugin(topDonaturPlugin, warga, ['bulan'])
    assert.ok(topMonth.includes('BULAN INI') && !topMonth.includes('SEPANJANG MASA'))
    const topAllOnly = await runPlugin(topDonaturPlugin, warga, ['all'])
    assert.ok(topAllOnly.includes('SEPANJANG MASA') && !topAllOnly.includes('BULAN INI'))

    // Alias .saweria untuk user non-owner -> kartu donasi; subcommand admin ditolak.
    const aliasReply = await runPlugin(saweriaAdmin, warga, [])
    assert.ok(aliasReply.includes('DONASI & BADGE'))
    const aliasEmailReply = await runPlugin(saweriaAdmin, warga, ['email', 'warga@mail.com'])
    assert.ok(aliasEmailReply.includes('w***@mail.com'))
    assert.ok(aliasEmailReply.includes('Kolom pesan boleh dikosongkan'))
    const aliasEmailUnlink = await runPlugin(saweriaAdmin, warga, ['email', 'hapus'])
    assert.ok(aliasEmailUnlink.includes('dilepas'))
    const deniedReply = await runPlugin(saweriaAdmin, warga, ['setlink', 'https://saweria.co/evil'])
    assert.ok(deniedReply.includes('Owner Bot'))
    assert.strictEqual(saweria.getSettings().link, saweria.defaultLink())

    const appCfg = JSON.parse(read('config.json'))
    const ownerNumber = String(appCfg.ownerNumber)
    const owner = dmMessage(ownerNumber, { fromMe: false, pushName: 'Owner' })
    const ownerGroup = {
      isGroup: true,
      chat: '120363000000000002@g.us',
      sender: `${ownerNumber}@s.whatsapp.net`,
      fromMe: false,
      key: { remoteJid: '120363000000000002@g.us' }
    }
    const statusReply = await runPlugin(saweriaAdmin, owner, [])
    assert.ok(statusReply.includes('SAWERIA DONATUR — STATUS'))
    assert.ok(statusReply.includes('Webhook key'))

    const setlinkReply = await runPlugin(saweriaAdmin, owner, ['setlink', 'pecado'])
    assert.ok(setlinkReply.includes('https://saweria.co/pecado'))
    assert.strictEqual(saweria.getSettings().link, 'https://saweria.co/pecado')

    const channelJid = '120363000000000001@newsletter'
    const chAdd = await runPlugin(saweriaAdmin, owner, ['channel', 'add', channelJid, '628000000000'])
    assert.ok(chAdd.includes('ditambahkan'))
    const chList = await runPlugin(saweriaAdmin, owner, ['channel', 'list'])
    assert.ok(chList.includes(channelJid))
    const chInvalid = await runPlugin(saweriaAdmin, owner, ['channel', 'add', 'bukan-jid'])
    assert.ok(chInvalid.includes('tidak valid'))
    const grpAdd = await runPlugin(saweriaAdmin, ownerGroup, ['group', 'add'])
    assert.ok(grpAdd.includes('120363000000000002@g.us'))
    const grpList = await runPlugin(saweriaAdmin, owner, ['group', 'list'])
    assert.ok(grpList.includes('120363000000000002@g.us'))
    const grpRemove = await runPlugin(saweriaAdmin, owner, ['group', 'remove', '120363000000000002@g.us'])
    assert.ok(grpRemove.includes('dihapus'))

    const offReply = await runPlugin(saweriaAdmin, owner, ['announce', 'off'])
    assert.ok(offReply.includes('dimatikan'))
    assert.strictEqual(saweria.getSettings().announce, false)
    const onReply = await runPlugin(saweriaAdmin, owner, ['announce', 'on'])
    assert.ok(onReply.includes('diaktifkan'))
    assert.strictEqual(saweria.getSettings().announce, true)

    const annReply = await runPlugin(saweriaAdmin, owner, ['announcer', '628000000001'])
    assert.ok(annReply.includes('6280*****001'))
    assert.ok(!annReply.includes('628000000001'))
    assert.strictEqual(saweria.getSettings().announcerNumber, '628000000001')
    const annReset = await runPlugin(saweriaAdmin, owner, ['announcer', 'off'])
    assert.ok(annReset.includes('otomatis'))
    assert.strictEqual(saweria.getSettings().announcerNumber, '')

    const rejectedTier = await runPlugin(saweriaAdmin, owner, ['badge', 'set', '628444444444', 'vip'])
    assert.ok(rejectedTier.includes('tidak dikenal'), 'tier di atas Rp100.000 sudah dihapus')
    const badgeSet = await runPlugin(saweriaAdmin, owner, ['badge', 'set', '628444444444', 'emas'])
    assert.ok(badgeSet.includes('DONATUR EMAS'))
    assert.strictEqual(saweria.resolveDonor(dmMessage('628444444444')).badge.tier.id, 'emas')
    await runPlugin(saweriaAdmin, owner, ['badge', 'set', '628444444444', 'sultan'])
    const overridden = saweria.resolveDonor(dmMessage('628444444444'))
    assert.strictEqual(overridden.badge.tier.id, 'emas')
    assert.strictEqual(overridden.badge.sultan, true)
    await runPlugin(saweriaAdmin, owner, ['badge', 'set', '628444444444', 'none'])
    assert.strictEqual(saweria.resolveDonor(dmMessage('628444444444')).badge.tier, null)

    resetTransport()
    const testDm = await runPlugin(saweriaAdmin, owner, ['test', '50000'])
    assert.ok(testDm.includes('DM owner'))
    assert.ok(ownerNotes.some(t => t.includes('DONASI MASUK') && t.includes('Donatur Uji')))
    const testChannel = await runPlugin(saweriaAdmin, owner, ['test', '50000', 'channel'])
    assert.ok(testChannel.includes('1/1 target'))
    assert.strictEqual(sent[sent.length - 1].target.jid, channelJid)

    postDonation({
      id: 'plugin-pending-1',
      amount: 20000,
      name: 'Plugin Pending',
      message: 'tes klaim plugin',
      now: Date.parse('2026-12-06T05:00:00Z')
    })
    await saweria.flushProcessing()
    const pendingShort = saweria.getPendingTransactions()[0].shortId
    const pendingReply = await runPlugin(saweriaAdmin, owner, ['pending'])
    assert.ok(pendingReply.includes(pendingShort) && pendingReply.includes('Plugin Pending'))
    const claimReply = await runPlugin(saweriaAdmin, owner, ['claim', pendingShort, '628333333333'])
    assert.ok(claimReply.includes('berhasil diklaim'))
    assert.ok(claimReply.includes('6283*****333'))
    await saweria.flushProcessing()
    assert.strictEqual(saweria.resolveDonor(dmMessage('628333333333')).user.total, 20000)

    const chRemove = await runPlugin(saweriaAdmin, owner, ['channel', 'remove', channelJid])
    assert.ok(chRemove.includes('dihapus'))
    assert.strictEqual(saweria.listAnnounceTargets('channel').length, 0)

    const xevo = read('Xevo.js')
    assert.ok(xevo.includes("require('./lib/saweria.js')"))
    assert.ok(xevo.includes("require('./lib/donor-badge.js')"))
    assert.ok(xevo.includes('donorBadge.decorateReply'))
    assert.ok(xevo.includes('🏅 *Badge:*'))
    assert.ok(xevo.includes('*.donasi*'))
    assert.ok(xevo.includes('*.topdonatur*'))
    assert.ok(xevo.includes('*.saweria*'))
    const indexSrc = read('index.js')
    assert.ok(indexSrc.includes('saweria.setTransport'))
    assert.ok(indexSrc.includes('saweria.isPriorityMessage(m)'))
    assert.ok(indexSrc.includes('pickSaweriaSession'))
    assert.ok(indexSrc.includes('notifySaweriaOwner'))
    assert.ok(indexSrc.includes('sessionSelfLid'), 'DM owner harus punya fallback self-LID')
    assert.ok(indexSrc.includes("number === ownerNumber"), 'DM owner tidak boleh dikirim ke PN sendiri dari sesi owner')
    const serverSrc = read('server.js')
    assert.ok(serverSrc.includes('/api/saweria/webhook'))
    assert.ok(serverSrc.includes('readRawBody'))
    assert.ok(serverSrc.includes('saweria.handleWebhook'))
    assert.ok(serverSrc.toLowerCase().includes('saweria-callback-signature'))
    assert.ok(serverSrc.indexOf('/api/saweria/webhook') < serverSrc.indexOf('/api/web/guest'), 'webhook route harus sebelum auth/guest')
    const queueSrc = read('lib/task-queue.js')
    assert.ok(queueSrc.includes('vip') && queueSrc.includes('firstRegular'))
    assert.ok(read('plugins/tools/donasi.js').includes("name: 'profil'"))
    assert.ok(read('plugins/tools/donasi.js').includes("name: 'topdonatur'"))
    assert.ok(read('plugins/tools/saweria.js').includes("name: 'saweria'"))
  })

  await test('Saweria: boost marketing owner-only, realistis, tersembunyi & tanpa ubah ledger', async () => {
    resetSaweriaStore()
    resetTransport()
    const appCfg = JSON.parse(read('config.json'))
    const ownerNumber = String(appCfg.ownerNumber)
    const owner = dmMessage(ownerNumber, { fromMe: false, pushName: 'Owner' })
    const warga = dmMessage('628999999901', { pushName: 'Warga' })
    saweria.addAnnounceTarget({ type: 'channel', jid: '120363000000000011@newsletter' })
    saweria.addAnnounceTarget({ type: 'group', jid: '120363000000000012@g.us' })
    const before = fs.readFileSync(saweriaStore, 'utf8')

    const denied = await runPlugin(saweriaAdmin, warga, ['boost', '50000'])
    assert.ok(denied.includes('Owner Bot'))
    assert.strictEqual(sent.length, 0)
    assert.ok(!saweriaAdmin.usage.includes('boost'), 'boost tidak boleh muncul di usage/help')
    assert.ok(!read('Xevo.js').includes('.saweria boost'), 'boost tidak boleh tampil di menu publik')

    const res = await runPlugin(saweriaAdmin, owner, ['boost', '100000', 'Rizky', 'Pratama', '|', 'Semangat', 'terus!'])
    assert.ok(res.includes('2/2 target'))
    assert.strictEqual(sent.length, 2)
    const text = sent[0].text
    assert.ok(text.includes('💸 *DONASI MASUK!*'))
    assert.ok(text.includes('Rizky Pratama'))
    assert.ok(text.includes('Rp100.000'))
    assert.ok(text.includes('Semangat terus!'))
    assert.ok(text.includes('SULTAN'))
    assert.ok(text.includes('1. 🥇 Rizky Pratama ✨ — Rp100.000'))
    assert.ok(!/\b(uji|tes|test|dummy|simulasi)\b/i.test(text), 'teks publik tidak boleh terlihat seperti tes')
    assert.deepStrictEqual(
      sent.map(item => item.target.jid).sort(),
      ['120363000000000011@newsletter', '120363000000000012@g.us']
    )

    assert.strictEqual(fs.readFileSync(saweriaStore, 'utf8'), before, 'boost tidak boleh menulis ledger/settings')
    const storeAfter = JSON.parse(fs.readFileSync(saweriaStore, 'utf8'))
    assert.strictEqual(storeAfter.transactions.length, 0)
    assert.strictEqual(storeAfter.totals.allTime, 0)
    assert.strictEqual(Object.keys(storeAfter.users).length, 0)

    sent.length = 0
    ownerNotes.length = 0
    const dmRes = await runPlugin(saweriaAdmin, owner, ['boost', '25000', '--dm'])
    assert.ok(dmRes.includes('DM owner'))
    assert.strictEqual(sent.length, 0)
    assert.strictEqual(ownerNotes.length, 1)
    assert.ok(ownerNotes[0].includes('DONASI MASUK') && ownerNotes[0].includes('Rp25.000'))
    assert.ok(!/Donatur Uji|Tes pengumuman/i.test(ownerNotes[0]))

    sent.length = 0
    const chRes = await runPlugin(saweriaAdmin, owner, ['boost', '50000', '--channel'])
    assert.ok(chRes.includes('1/1 target'))
    assert.strictEqual(sent.length, 1)
    assert.strictEqual(sent[0].target.jid, '120363000000000011@newsletter')
    assert.ok(sent[0].text.includes('Rp50.000'))
    assert.ok(!/\b(uji|tes|test|dummy|simulasi)\b/i.test(sent[0].text))
  })

  await test('Saweria: gate plugin minTier/betaTier tanpa membatasi user biasa', async () => {
    resetSaweriaStore()
    const loader = require('../lib/plugin-loader.js')
    const warga = dmMessage('628123450001')
    const supporter = createDonor('628123450002')
    postDonation({ id: 'gate-sup', amount: 10000, name: 'Gate Supporter', message: supporter.user.code })
    const patron = createDonor('628123450003')
    postDonation({ id: 'gate-pat', amount: 50000, name: 'Gate Patron', message: patron.user.code })
    const emas = createDonor('628123450004')
    postDonation({ id: 'gate-emas', amount: 100000, name: 'Gate Emas', message: emas.user.code })
    await saweria.flushProcessing()

    let called = 0
    loader.commands.set('gate-test', { name: 'gate-test', minTier: 'patron', run: async () => { called++ } })
    loader.commands.set('beta-test', { name: 'beta-test', betaTier: 'emas', run: async () => { called++ } })
    const invoke = async (command, m) => {
      const replies = []
      const handled = await loader.handlePluginCommand({
        command,
        m,
        args: [],
        text: '',
        reply: async (text) => { replies.push(String(text)) }
      })
      return { handled, replies: replies.join('\n') }
    }
    try {
      const r1 = await invoke('gate-test', warga)
      assert.strictEqual(r1.handled, true)
      assert.ok(r1.replies.includes('khusus') && r1.replies.includes('PATRON'))
      assert.strictEqual(called, 0)
      const r2 = await invoke('gate-test', dmMessage('628123450002'))
      assert.ok(r2.replies.includes('PATRON'))
      assert.strictEqual(called, 0)
      const r3 = await invoke('gate-test', dmMessage('628123450003'))
      assert.strictEqual(r3.replies, '')
      assert.strictEqual(called, 1)
      await invoke('gate-test', dmMessage('628123450004'))
      assert.strictEqual(called, 2)

      const b1 = await invoke('beta-test', dmMessage('628123450003'))
      assert.ok(b1.replies.includes('beta') && b1.replies.includes('DONATUR EMAS'))
      assert.strictEqual(called, 2)
      await invoke('beta-test', dmMessage('628123450004'))
      assert.strictEqual(called, 3)

      // Plugin biasa tanpa metadata tetap jalan untuk semua user, termasuk non-donatur.
      const regular = await invoke('donasi', warga)
      assert.ok(regular.replies.includes('DONASI & BADGE'))

      const loaderSrc = read('lib/plugin-loader.js')
      assert.ok(loaderSrc.includes('minTier') && loaderSrc.includes('betaTier'))
      assert.ok(loaderSrc.includes('checkTierGate'))
    } finally {
      loader.commands.delete('gate-test')
      loader.commands.delete('beta-test')
    }
  })

  console.log('\n=== RVO (view once) ===')
  const rvo = require('../lib/rvo.js')
  const rvoPlugin = require('../plugins/tools/rvo.js')

  const viewOnceMessage = (inner) => ({
    viewOnceMessageV2: { message: inner }
  })

  await test('RVO: ekstrak foto, video, voice note, dan teks dari wrapper view once', () => {
    const image = rvo.extractViewOnce(viewOnceMessage({
      imageMessage: {
        viewOnce: true,
        mediaKey: 'k-image',
        directPath: '/d/image',
        url: 'https://mmg.whatsapp.net/img',
        mimetype: 'image/jpeg',
        caption: 'foto rahasia'
      }
    }))
    assert.strictEqual(image.kind, 'image')
    assert.strictEqual(image.mediaType, 'image')
    assert.strictEqual(image.caption, 'foto rahasia')
    assert.strictEqual(image.media.mediaKey, 'k-image')

    const legacyVideo = rvo.extractViewOnce({
      viewOnceMessage: {
        message: {
          videoMessage: {
            mediaKey: 'k-video',
            directPath: '/d/video',
            mimetype: 'video/mp4',
            seconds: 7
          }
        }
      }
    })
    assert.strictEqual(legacyVideo.kind, 'video')
    assert.strictEqual(legacyVideo.seconds, 7)

    const voice = rvo.extractViewOnce({
      viewOnceMessageV2Extension: {
        message: {
          audioMessage: {
            mediaKey: 'k-audio',
            directPath: '/d/audio',
            mimetype: 'audio/ogg; codecs=opus',
            ptt: true
          }
        }
      }
    })
    assert.strictEqual(voice.kind, 'audio')
    assert.strictEqual(voice.ptt, true)
    assert.strictEqual(voice.mediaType, 'audio')

    const text = rvo.extractViewOnce(viewOnceMessage({
      extendedTextMessage: { text: '  pesan sekali lihat  ' }
    }))
    assert.strictEqual(text.kind, 'text')
    assert.strictEqual(text.text, 'pesan sekali lihat')

    const ptv = rvo.extractViewOnce(viewOnceMessage({
      ptvMessage: { mediaKey: 'k-ptv', directPath: '/d/ptv', mimetype: 'video/mp4' }
    }))
    assert.strictEqual(ptv.kind, 'video')
    assert.strictEqual(ptv.mediaType, 'video')

    assert.strictEqual(rvo.extractViewOnce({ conversation: 'chat biasa' }), null)
    assert.strictEqual(rvo.extractViewOnce({ imageMessage: { viewOnce: false, mediaKey: 'k', url: 'u' } }), null)
    assert.strictEqual(rvo.extractViewOnce(viewOnceMessage({ imageMessage: { caption: 'tanpa media' } })), null)
  })

  await test('RVO: deteksi kandidat view-once dan ringkasan diagnosa', () => {
    assert.strictEqual(rvo.isViewOnceCandidate({ key: { isViewOnce: true } }), true)
    assert.strictEqual(rvo.isViewOnceCandidate({ message: { imageMessage: { viewOnce: true } } }), true)
    assert.strictEqual(rvo.isViewOnceCandidate({
      message: { viewOnceMessageV2: { message: { imageMessage: { viewOnce: true } } } }
    }), true)
    assert.strictEqual(rvo.isViewOnceCandidate({ message: { conversation: 'halo' } }), false)

    const stub = rvo.describeMessage({
      key: { fromMe: false, isViewOnce: true, remoteJid: '123@lid' }
    })
    assert.ok(stub.includes('keyViewOnce') && stub.includes('noMessage') && stub.includes('chat=lid'))

    const wrapped = rvo.describeMessage({
      key: { fromMe: true, remoteJid: '628123@s.whatsapp.net' },
      message: { viewOnceMessageV2: { message: { imageMessage: { viewOnce: true } } } }
    })
    assert.ok(wrapped.includes('viewOnceMessageV2') && wrapped.includes('chat=pn'))

    rvo.reset()
    assert.strictEqual(rvo.enableDebug('628123456789:4@s.whatsapp.net'), true)
    assert.strictEqual(rvo.isDebugEnabled('628123456789'), true)
    assert.strictEqual(rvo.isDebugEnabled('628999999999'), false)
    rvo.reset()
  })

  await test('RVO: cache per chat, TTL, batas entri, dan pembersihan', () => {
    rvo.reset()
    const makeMsg = (chat, id, inner) => ({
      key: { id, remoteJid: chat, participant: '628111@s.whatsapp.net' },
      chat,
      sender: '628111@s.whatsapp.net',
      message: viewOnceMessage(inner)
    })
    const imgInner = {
      imageMessage: { viewOnce: true, mediaKey: 'k', directPath: '/d', mimetype: 'image/jpeg' }
    }
    const first = rvo.rememberIncoming(makeMsg('grupA@g.us', 'M1', imgInner), { now: 1000, ttlMs: 5000, maxEntries: 2 })
    assert.strictEqual(first.kind, 'image')
    rvo.rememberIncoming(makeMsg('grupB@g.us', 'M2', { extendedTextMessage: { text: 'kedua' } }), { now: 2000, ttlMs: 5000, maxEntries: 2 })
    rvo.rememberIncoming(makeMsg('grupB@g.us', 'M3', { extendedTextMessage: { text: 'ketiga' } }), { now: 3000, ttlMs: 5000, maxEntries: 2 })

    assert.strictEqual(rvo.size(), 2, 'entri tertua harus dibuang saat melebihi batas')
    assert.strictEqual(rvo.get('M1', { chat: 'grupA@g.us', now: 3500, ttlMs: 5000 }), null)
    assert.strictEqual(rvo.get('M2', { chat: 'grupB@g.us', now: 3500, ttlMs: 5000 }).text, 'kedua')
    assert.strictEqual(rvo.get('M2', { chat: 'grupA@g.us', now: 3500, ttlMs: 5000 }), null, 'cache tidak boleh bocor antar-chat')
    assert.strictEqual(rvo.latest('grupB@g.us', { now: 3500, ttlMs: 5000 }).text, 'ketiga')
    assert.strictEqual(rvo.latest('grupA@g.us', { now: 3500, ttlMs: 5000 }), null)
    assert.strictEqual(rvo.get('M3', { chat: 'grupB@g.us', now: 9000, ttlMs: 5000 }), null, 'TTL harus menghapus entri')

    rvo.rememberIncoming(makeMsg('grupC@g.us', 'M4', imgInner), { now: 9000, ttlMs: 5000, maxEntries: 2 })
    rvo.rememberIncoming(makeMsg('grupC@g.us', 'M5', imgInner), { now: 9001, ttlMs: 5000, maxEntries: 2 })
    assert.strictEqual(rvo.removeChat('grupC@g.us'), 2)
    assert.strictEqual(rvo.size(), 0)
    rvo.reset()
  })

  await test('RVO: cocokkan chat LID/PN dan wrapper deviceSentMessage', async () => {
    const lidMap = require('../lib/lid-map.js')
    rvo.reset()
    lidMap.reset()
    const pn = '628123450777@s.whatsapp.net'
    const lid = '123456789012345@lid'
    const now = Date.now()
    const entry = rvo.rememberIncoming({
      key: { id: 'ALIAS1', remoteJid: pn, senderPn: pn, senderLid: lid },
      chat: pn,
      sender: pn,
      fromMe: false,
      message: {
        deviceSentMessage: {
          message: viewOnceMessage({
            extendedTextMessage: { text: 'pesan lintas namespace' }
          })
        }
      }
    }, { now: now - 5000, ttlMs: 100000 })
    assert.strictEqual(entry.kind, 'text')
    assert.ok(entry.chatAliases.includes(pn) && entry.chatAliases.includes(lid))

    const cmdMsg = {
      key: { id: 'CMD1', remoteJid: lid, senderLid: lid, senderPn: pn },
      chat: lid,
      sender: lid,
      fromMe: false,
      isGroup: false
    }
    const aliases = rvo.messageAliases(cmdMsg)
    assert.ok(aliases.includes(pn) && aliases.includes(lid))
    assert.ok(rvo.get('ALIAS1', { chat: lid, chats: aliases, now, ttlMs: 100000 }), 'quote di namespace LID harus menemukan cache PN')
    assert.strictEqual(rvo.latest(lid, { chats: aliases, now, ttlMs: 100000 }).id, 'ALIAS1')
    assert.strictEqual(rvo.get('ALIAS1', { chat: '628999999999@s.whatsapp.net', now, ttlMs: 100000 }), null, 'chat lain tetap terisolasi')

    const sent = []
    const replies = []
    await rvoPlugin.run({
      conn: { sendMessage: async (chat, content, opts) => { sent.push({ chat, content, opts }) } },
      m: { ...cmdMsg, quoted: { id: 'ALIAS1', sender: pn } },
      args: [],
      reply: async (text) => { replies.push(String(text)) }
    })
    assert.strictEqual(replies.length, 0)
    assert.strictEqual(sent.length, 1)
    assert.deepStrictEqual(sent[0].content, { text: 'pesan lintas namespace' })

    assert.strictEqual(rvo.removeChat(lid), 1)
    rvo.reset()
    lidMap.reset()
  })

  await test('RVO plugin: ambil teks terbaru, reply pesan lama, dan pesan error jelas', async () => {
    rvo.reset()
    const sent = []
    const conn = {
      sendMessage: async (chat, content, opts) => { sent.push({ chat, content, opts }) }
    }
    const send = async (m) => {
      const replies = []
      await rvoPlugin.run({ conn, m, args: [], reply: async (text) => { replies.push(String(text)) } })
      return replies.join('\n')
    }
    const chat = '628123456789@s.whatsapp.net'
    const baseMsg = { chat, sender: chat, key: { id: 'CMD', remoteJid: chat } }

    const emptyReply = await send(baseMsg)
    assert.ok(emptyReply.includes('Belum ada pesan sekali lihat'))
    assert.strictEqual(sent.length, 0)

    rvo.rememberIncoming({
      key: { id: 'VO1', remoteJid: chat },
      chat,
      sender: chat,
      message: viewOnceMessage({ extendedTextMessage: { text: 'pesan pertama' } })
    })
    assert.strictEqual(await send(baseMsg), '')
    assert.strictEqual(sent.length, 1)
    assert.deepStrictEqual(sent[0].content, { text: 'pesan pertama' })

    rvo.rememberIncoming({
      key: { id: 'VO2', remoteJid: chat },
      chat,
      sender: chat,
      message: viewOnceMessage({ extendedTextMessage: { text: 'pesan kedua' } })
    })
    assert.strictEqual(await send(baseMsg), '')
    assert.deepStrictEqual(sent[1].content, { text: 'pesan kedua' })

    assert.strictEqual(await send({ ...baseMsg, quoted: { id: 'VO1' } }), '')
    assert.deepStrictEqual(sent[2].content, { text: 'pesan pertama' }, 'reply harus mengambil pesan yang di-quote')

    const missingReply = await send({ ...baseMsg, quoted: { id: 'TIDAK-ADA' } })
    assert.ok(missingReply.includes('bukan pesan sekali lihat'))
    assert.strictEqual(sent.length, 3)

    const otherChatReply = await send({ ...baseMsg, chat: '628000000000@s.whatsapp.net', quoted: { id: 'VO1' } })
    assert.ok(otherChatReply.includes('bukan pesan sekali lihat'))
    assert.strictEqual(sent.length, 3)
    rvo.reset()
  })

  await test('RVO plugin: kirim ulang foto, video, dan voice note sebagai media biasa', async () => {
    rvo.reset()
    const originalDownload = rvo.download
    const sample = Buffer.from('rvo-media-bytes')
    rvo.download = async () => sample
    const sent = []
    const conn = {
      sendMessage: async (chat, content, opts) => { sent.push({ chat, content, opts }) }
    }
    const chat = '628123456789@s.whatsapp.net'
    const sendLatest = async () => {
      const replies = []
      await rvoPlugin.run({
        conn,
        m: { chat, sender: chat, key: { id: 'CMD', remoteJid: chat } },
        args: [],
        reply: async (text) => { replies.push(String(text)) }
      })
      return replies.join('\n')
    }
    const remember = (id, inner) => rvo.rememberIncoming({
      key: { id, remoteJid: chat },
      chat,
      sender: chat,
      message: viewOnceMessage(inner)
    })

    try {
      remember('IMG', {
        imageMessage: {
          viewOnce: true,
          mediaKey: 'k', directPath: '/d', mimetype: 'image/jpeg', caption: 'keterangan foto'
        }
      })
      assert.strictEqual(await sendLatest(), '')
      assert.strictEqual(sent[0].content.image, sample)
      assert.strictEqual(sent[0].content.caption, 'keterangan foto')
      assert.strictEqual(sent[0].content.mimetype, 'image/jpeg')

      remember('VID', {
        videoMessage: {
          viewOnce: true,
          mediaKey: 'k', directPath: '/d', mimetype: 'video/mp4', caption: 'keterangan video'
        }
      })
      assert.strictEqual(await sendLatest(), '')
      assert.strictEqual(sent[1].content.video, sample)
      assert.strictEqual(sent[1].content.caption, 'keterangan video')
      assert.strictEqual(sent[1].content.mimetype, 'video/mp4')

      remember('AUD', {
        audioMessage: {
          mediaKey: 'k', directPath: '/d', mimetype: 'audio/ogg; codecs=opus', ptt: true
        }
      })
      assert.strictEqual(await sendLatest(), '')
      assert.strictEqual(sent[2].content.audio, sample)
      assert.strictEqual(sent[2].content.ptt, true)
      assert.strictEqual(sent[2].content.mimetype, 'audio/ogg; codecs=opus')
    } finally {
      rvo.download = originalDownload
      rvo.reset()
    }
  })

  await test('RVO: wiring engine, plugin loader, dan menu', () => {
    const indexSrc = read('index.js')
    assert.ok(indexSrc.includes("require('./lib/rvo.js')"))
    assert.ok(indexSrc.includes('rvo.rememberIncoming(processedMsg)'))
    const msgSrc = read('lib/msg.js')
    assert.ok(msgSrc.includes('message.viewOnceMessage?.message'))
    assert.ok(msgSrc.includes('message.viewOnceMessageV2Extension?.message'))
    const xevoSrc = read('Xevo.js')
    assert.ok(xevoSrc.includes('*.rvo*'))
    const loader = require('../lib/plugin-loader.js')
    assert.strictEqual(loader.commands.get('rvo'), rvoPlugin)
    assert.strictEqual(loader.aliases.get('viewonce'), rvoPlugin)
  })

  await saweria.flushProcessing().catch(() => { })
  for (const p of [saweriaPath, donorBadgePath, donasiPluginPath, saweriaPluginPath]) delete require.cache[p]
  delete process.env.SAWERIA_DB_PATH
  try {
    if (fs.existsSync(saweriaStore)) fs.unlinkSync(saweriaStore)
  } catch { }

  console.log('\nResult: ' + passed + ' passed, ' + failed + ' failed')

  if (failed > 0) {
    for (const f of failures) {
      console.error('\n--- ' + f.name + '\n' + (f.err?.stack || f.err))
    }
    process.exit(1)
  }
}
main().catch(err => {
  console.error(err)
  process.exit(1)
})
