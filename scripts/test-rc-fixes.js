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

  console.log('\n=== LID/PN media addressing (6.7.24 media fan-out) ===')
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

  await test('media is never re-addressed to the bot own number', () => {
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

  await test('media is re-addressed, text and groups are untouched', () => {
    lidMap.reset()
    lidMap.remember('444444444444444@lid', '628444444444@s.whatsapp.net')

    const audio = lidMap.resolveSendTarget('444444444444444@lid', { audio: Buffer.from('x') })
    assert.strictEqual(audio.switched, true)
    assert.strictEqual(audio.jid, '628444444444@s.whatsapp.net')
    assert.strictEqual(audio.media, 'audio')

    assert.strictEqual(lidMap.resolveSendTarget('444444444444444@lid', { text: 'halo' }).switched, false)
    assert.strictEqual(lidMap.resolveSendTarget('444444444444444@lid', { audio: true }).switched, false)
    assert.strictEqual(lidMap.resolveSendTarget('120363000000000000@g.us', { video: Buffer.from('x') }).switched, false)
    assert.strictEqual(lidMap.resolveSendTarget('status@broadcast', { image: Buffer.from('x') }).switched, false)
    assert.strictEqual(lidMap.resolveSendTarget('555555555555555@lid', { document: Buffer.from('x') }).switched, false, 'unknown LID must keep original target')
    assert.strictEqual(lidMap.resolveSendTarget('628666666666@s.whatsapp.net', { text: 'x' }).switched, false)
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
    assert.ok(src.includes('PECADO PATCH (ws-close-info)'), 'raw ws close info must be preserved')
    const recvPath = path.join(ROOT, 'node_modules', '@whiskeysockets', 'baileys', 'lib', 'Socket', 'messages-recv.js')
    const socketPath = path.join(ROOT, 'node_modules', '@whiskeysockets', 'baileys', 'lib', 'Socket', 'socket.js')
    if (!fs.existsSync(recvPath)) return
    const recvSrc = fs.readFileSync(recvPath, 'utf8')
    assert.ok(recvSrc.includes("ws.on('CB:status'"), 'installed Baileys must ack status stanzas')
    assert.ok(recvSrc.includes("handling retry request"), 'installed Baileys must catch retryMutex rejection')
    assert.ok(recvSrc.includes('PECADO PATCH (pdo-guard)'), 'installed Baileys must guard PDO failure')
    if (fs.existsSync(socketPath)) {
      assert.ok(fs.readFileSync(socketPath, 'utf8').includes('closeCode: code'), 'installed Baileys must record ws close code')
    }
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
  await test('media send path watches ack errors and LID/PN fallback', () => {
    const indexSrc = read('index.js')
    assert.ok(indexSrc.includes("require('./lib/lid-map.js')"), 'index.js must load the LID map')
    assert.ok(indexSrc.includes('resolveSendTarget'), 'sendMessage hook must re-address media')
    assert.ok(indexSrc.includes('withoutCrossNamespaceQuote'), 'cross-namespace quotes must be dropped')
    assert.ok(indexSrc.includes('transientSendError'), 'closed-socket sends must retry once')
    assert.ok(indexSrc.includes("conn.ev.on('messages.update'"), 'ack errors must be observable')
    assert.ok(indexSrc.includes('[Send]'), 're-addressing must be logged (masked)')
    assert.ok(indexSrc.includes('stripAudioAdReply'), 'audio must not ship a thumbnail-less externalAdReply')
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
