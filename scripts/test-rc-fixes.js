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
    assert.strictEqual(policy.isTerminalStatus(440), true)
    assert.strictEqual(policy.isTerminalStatus(500), true)
    assert.strictEqual(policy.isTerminalStatus(428), false)
    assert.strictEqual(policy.isTerminalStatus(408), false)
    assert.strictEqual(policy.isTerminalStatus(515), false)
    assert.strictEqual(policy.terminalStatusReason(403), 'forbidden')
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
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
