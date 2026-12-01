'use strict'

/**
 * Session-scoped message deduplication with bounded memory.
 *
 * The old implementation used one global Set capped at 3000 ids, so with many
 * sessions a busy number could evict another session's ids and cause replay.
 * This store keeps a per-session cap, a global cap and a TTL, while still
 * honouring legacy unscoped ids during a rolling deploy.
 */
function createMessageDedup(options = {}) {
  const perSessionMax = Math.max(1, Number(options.perSessionMax) || 1000)
  const globalMax = Math.max(perSessionMax, Number(options.globalMax) || 20000)
  const ttlMs = Math.max(60 * 1000, Number(options.ttlMs) || 24 * 60 * 60 * 1000)
  const legacyMax = Math.min(globalMax, 3000)

  const entries = new Map() // `${number}:${id}` -> timestamp
  const bySession = new Map() // number -> Set of keys (insertion order)
  const legacy = new Map() // legacy bare id -> timestamp

  function dropEntry(key) {
    if (!entries.delete(key)) return
    const separator = key.indexOf(':')
    if (separator <= 0) return
    const number = key.slice(0, separator)
    const set = bySession.get(number)
    if (!set) return
    set.delete(key)
    if (set.size === 0) bySession.delete(number)
  }

  function add(number, id, timestamp = Date.now()) {
    const session = String(number || '')
    if (!session || !id) return false
    const key = `${session}:${id}`
    entries.set(key, timestamp)

    let set = bySession.get(session)
    if (!set) {
      set = new Set()
      bySession.set(session, set)
    }
    set.add(key)

    while (set.size > perSessionMax) {
      const oldest = set.values().next().value
      set.delete(oldest)
      entries.delete(oldest)
    }
    while (entries.size > globalMax) {
      const oldest = entries.keys().next().value
      dropEntry(oldest)
    }
    return true
  }

  function addKey(key, timestamp = Date.now()) {
    const raw = String(key || '')
    if (!raw) return false
    const separator = raw.indexOf(':')
    if (separator > 0) {
      return add(raw.slice(0, separator), raw.slice(separator + 1), timestamp)
    }
    legacy.set(raw, timestamp)
    while (legacy.size > legacyMax) {
      legacy.delete(legacy.keys().next().value)
    }
    return true
  }

  function has(number, id) {
    if (!id) return false
    return entries.has(`${number}:${id}`) || legacy.has(String(id))
  }

  function sweep(timestamp = Date.now()) {
    let removed = 0
    for (const [key, storedAt] of entries) {
      if (timestamp - storedAt < ttlMs) continue
      dropEntry(key)
      removed++
    }
    for (const [id, storedAt] of legacy) {
      if (timestamp - storedAt < ttlMs) continue
      legacy.delete(id)
      removed++
    }
    return removed
  }

  function snapshot() {
    return [...legacy.keys(), ...entries.keys()]
  }

  function stats() {
    return {
      entries: entries.size,
      sessions: bySession.size,
      legacy: legacy.size,
      perSessionMax,
      globalMax,
      ttlMs
    }
  }

  return { add, addKey, has, sweep, snapshot, stats, entries, legacy, bySession }
}

module.exports = { createMessageDedup }
