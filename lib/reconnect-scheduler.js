'use strict'

/**
 * Global reconnect scheduler.
 *
 * A deploy or a WhatsApp-wide hiccup can close many sockets at once. Without a
 * global limit every session would start a WebSocket handshake simultaneously
 * and spike CPU, which is exactly the kind of burst that causes new ack
 * timeouts. This scheduler runs at most `maxConcurrent` reconnect jobs and
 * queues the rest, with one job per engine session key.
 */
function createReconnectScheduler(options = {}) {
  const maxConcurrent = Math.max(1, Number(options.maxConcurrent) || 3)
  const logger = options.logger || console

  const queue = []
  const queued = new Set()
  const active = new Set()

  let running = 0
  let stopped = false
  let started = 0
  let completed = 0
  let failed = 0
  let rejected = 0

  function enqueue(key, run, meta = {}) {
    const id = String(key)
    if (stopped) return false
    if (typeof run !== 'function') return false
    if (active.has(id) || queued.has(id)) {
      rejected++
      return false
    }

    queued.add(id)
    queue.push({ key: id, run, meta, enqueuedAt: Date.now() })
    pump()
    return true
  }

  function pump() {
    while (!stopped && running < maxConcurrent && queue.length > 0) {
      const item = queue.shift()
      queued.delete(item.key)
      active.add(item.key)
      running++
      started++

      Promise.resolve()
        .then(() => item.run())
        .catch(err => {
          failed++
          try {
            logger.warn?.(`⚠️ [ReconnectScheduler] job ${item.key} gagal: ${err?.message || err}`)
          } catch { }
        })
        .finally(() => {
          running--
          active.delete(item.key)
          completed++
          pump()
        })
    }
  }

  function cancel(key) {
    const id = String(key)
    if (!queued.has(id)) return false
    queued.delete(id)
    const index = queue.findIndex(item => item.key === id)
    if (index >= 0) queue.splice(index, 1)
    return true
  }

  function isActive(key) {
    const id = String(key)
    return active.has(id) || queued.has(id)
  }

  function stats() {
    return {
      running,
      queued: queue.length,
      active: active.size,
      maxConcurrent,
      started,
      completed,
      failed,
      rejected
    }
  }

  function stop() {
    stopped = true
    queue.length = 0
    queued.clear()
  }

  return { enqueue, cancel, isActive, stats, stop }
}

module.exports = { createReconnectScheduler }
