'use strict'

const fs = require('fs')
const path = require('path')

const SAFE_NUMBER = /^\d{8,15}$/

function assertSafeNumber(number) {
  if (!SAFE_NUMBER.test(String(number))) {
    const err = new Error('Nomor sesi tidak valid.')
    err.code = 'INVALID_SESSION_NUMBER'
    throw err
  }
}

function authDirFor(authRoot, number) {
  assertSafeNumber(number)
  const root = path.resolve(authRoot)
  const dir = path.resolve(root, String(number))
  if (dir !== path.join(root, String(number))) {
    const err = new Error('Path sesi tidak valid.')
    err.code = 'INVALID_SESSION_PATH'
    throw err
  }
  return dir
}

async function readCreds(authRoot, number) {
  try {
    const raw = await fs.promises.readFile(path.join(authDirFor(authRoot, number), 'creds.json'), 'utf8')
    return JSON.parse(raw)
  } catch {
    return null
  }
}

async function isRegistered(authRoot, number) {
  const creds = await readCreds(authRoot, number)
  return creds?.registered === true
}

function sanitizeReason(reason) {
  return String(reason || 'unknown')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60) || 'unknown'
}

/**
 * RC-2: never permanently delete registered auth state from an automatic
 * path. Instead of rm -rf, move the folder into auth/.trash/<number>-<ts>-<reason>
 * so it can be recovered manually. Registered credentials are refused unless
 * the caller explicitly allows it (user action or logged-out device).
 */
async function quarantineAuthState(authRoot, number, reason, options = {}) {
  const allowRegistered = options.allowRegistered === true
  const now = Number(options.now) || Date.now()
  let dir
  try {
    dir = authDirFor(authRoot, number)
  } catch (err) {
    return { moved: false, reason: err.code || 'invalid_number' }
  }

  let stat
  try {
    stat = await fs.promises.stat(dir)
  } catch {
    return { moved: false, reason: 'missing' }
  }
  if (!stat.isDirectory()) {
    return { moved: false, reason: 'not_a_directory' }
  }

  const creds = await readCreds(authRoot, number)
  if (creds?.registered === true && !allowRegistered) {
    return { moved: false, reason: 'protected_registered' }
  }

  const trashRoot = path.join(path.resolve(authRoot), '.trash')
  await fs.promises.mkdir(trashRoot, { recursive: true })
  const dest = path.join(trashRoot, `${number}-${now}-${sanitizeReason(reason)}`)

  try {
    await fs.promises.rename(dir, dest)
    return { moved: true, path: dest, reason: 'quarantined', registered: creds?.registered === true }
  } catch (err) {
    // Cross-device rename (unlikely: volume is one mount) -> copy+remove.
    try {
      await fs.promises.cp(dir, dest, { recursive: true })
      await fs.promises.rm(dir, { recursive: true, force: true })
      return { moved: true, path: dest, reason: 'quarantined_copy', registered: creds?.registered === true }
    } catch (copyErr) {
      return { moved: false, reason: 'quarantine_failed', error: copyErr?.message || String(copyErr) }
    }
  }
}

/**
 * Remove quarantined folders older than maxAgeMs and/or beyond maxEntries
 * (oldest first). Safe: only touches .trash.
 *
 * Backwards compatible: `cleanupQuarantine(root)` or
 * `cleanupQuarantine(root, maxAgeMs)` keep the old 7-day behaviour, while
 * `cleanupQuarantine(root, { maxAgeMs, maxEntries, now })` adds an entry cap.
 * The cap matters because Railway volumes are inode-limited: each tiny
 * pre-key/sender-key file costs one inode, and a full .trash can exhaust the
 * volume even though its byte size looks small.
 */
async function cleanupQuarantine(authRoot, options = 7 * 24 * 60 * 60 * 1000, now = Date.now()) {
  let maxAgeMs
  let maxEntries
  let nowMs
  if (typeof options === 'number') {
    maxAgeMs = options
    nowMs = Number(now) || Date.now()
  } else {
    maxAgeMs = Number(options?.maxAgeMs)
    maxEntries = Number(options?.maxEntries)
    nowMs = Number(options?.now) || Date.now()
  }
  if (!Number.isFinite(maxAgeMs)) maxAgeMs = 7 * 24 * 60 * 60 * 1000
  if (!Number.isFinite(maxEntries)) maxEntries = Infinity

  const trashRoot = path.join(path.resolve(authRoot), '.trash')
  let entries
  try {
    entries = await fs.promises.readdir(trashRoot, { withFileTypes: true })
  } catch {
    return 0
  }

  const candidates = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const full = path.join(trashRoot, entry.name)
    try {
      const st = await fs.promises.stat(full)
      candidates.push({ full, mtimeMs: st.mtimeMs })
    } catch { }
  }

  let removed = 0
  const survivors = []
  for (const candidate of candidates) {
    if (maxAgeMs > 0 && nowMs - candidate.mtimeMs > maxAgeMs) {
      try {
        await fs.promises.rm(candidate.full, { recursive: true, force: true })
        removed++
      } catch { }
    } else {
      survivors.push(candidate)
    }
  }

  if (Number.isFinite(maxEntries) && survivors.length > maxEntries) {
    survivors.sort((a, b) => a.mtimeMs - b.mtimeMs)
    const excess = survivors.length - Math.max(0, maxEntries)
    for (let i = 0; i < excess; i++) {
      try {
        await fs.promises.rm(survivors[i].full, { recursive: true, force: true })
        removed++
      } catch { }
    }
  }

  return removed
}

/**
 * Serialize auth mutations per number (RC-2 race protection).
 */
function createAuthLocks() {
  const locks = new Map()
  return {
    async withLock(key, fn) {
      const previous = locks.get(key) || Promise.resolve()
      let release
      const current = new Promise(resolve => { release = resolve })
      const chain = previous.then(() => current)
      locks.set(key, chain)
      try {
        await previous
        return await fn()
      } finally {
        release()
        if (locks.get(key) === chain) locks.delete(key)
      }
    },
    get size() {
      return locks.size
    }
  }
}

module.exports = {
  SAFE_NUMBER,
  assertSafeNumber,
  authDirFor,
  readCreds,
  isRegistered,
  quarantineAuthState,
  cleanupQuarantine,
  createAuthLocks,
  sanitizeReason
}
