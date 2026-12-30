'use strict'

const { maskNumber } = require('./log-redact.js')

/**
 * RC-4: per-session command dispatcher.
 *
 * Two lanes per session:
 *  - light: menu/help/games/group admin -> never waits behind AI/downloads
 *  - heavy: AI, media, downloader        -> limited concurrency
 *
 * Ordering is preserved inside each lane (FIFO), which keeps game sessions
 * and multi-step flows deterministic. Heavy work never blocks light replies.
 */

const HEAVY_COMMANDS = new Set([
  'ai', 'aiimg',
  'ytmp3', 'ytmp4', 'yt', 'play', 'tiktok', 'ig', 'instagram', 'spotify',
  'download', 'downloader',
  's', 'sticker', 'ssound', 'toimg', 'brat', 'qc', 'tts', 'ocr', 'removebg',
  'short', 'jadwalsholat', 'gempa'
])

function normalizeCommand(text) {
  const raw = String(text == null ? '' : text).trim()
  if (!raw) return ''
  // Strip the command prefix (. ! / # etc.) without assuming a fixed prefix.
  const stripped = raw.replace(/^[^\p{L}\p{N}]+/u, '')
  return stripped.split(/\s+/)[0].toLowerCase()
}

function isHeavyCommand(text) {
  return HEAVY_COMMANDS.has(normalizeCommand(text))
}

function createDispatcher(options = {}) {
  const globalLight = Math.max(1, Number(options.globalLight) || 8)
  const globalHeavy = Math.max(1, Number(options.globalHeavy) || 2)
  const defaultTimeoutMs = Math.max(1000, Number(options.defaultTimeoutMs) || 180000)
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {}
  const logger = options.logger || console

  const lanes = new Map()
  let activeLight = 0
  let activeHeavy = 0
  const idleWaiters = []

  function laneFor(key) {
    let lane = lanes.get(key)
    if (!lane) {
      lane = { light: [], heavy: [], activeLight: 0, activeHeavy: 0 }
      lanes.set(key, lane)
    }
    return lane
  }

  function isIdle() {
    if (activeLight > 0 || activeHeavy > 0) return false
    for (const lane of lanes.values()) {
      if (lane.light.length || lane.heavy.length) return false
      if (lane.activeLight || lane.activeHeavy) return false
    }
    return true
  }

  function settleIdleWaiters() {
    if (!isIdle()) return
    while (idleWaiters.length) idleWaiters.shift()()
  }

  function maybeDropLane(key, lane) {
    if (!lane.light.length && !lane.heavy.length && !lane.activeLight && !lane.activeHeavy) {
      lanes.delete(key)
    }
  }

  function startTask(key, lane, priority, task) {
    const queue = priority === 'heavy' ? lane.heavy : lane.light
    const item = queue.shift()
    if (!item) return false

    if (priority === 'heavy') {
      lane.activeHeavy++
      activeHeavy++
    } else {
      lane.activeLight++
      activeLight++
    }

    const startedAt = Date.now()
    const timeoutMs = Number(item.timeoutMs) || defaultTimeoutMs
    const slowTimer = setTimeout(() => {
      onEvent('slow', { key, label: item.label, priority, elapsedMs: Date.now() - startedAt, timeoutMs })
      try {
        logger.warn(`🐢 [Queue] Task lambat (${priority}) ${item.label || '-'} sesi ${maskNumber(key)}: ${Date.now() - startedAt}ms > ${timeoutMs}ms`)
      } catch { }
    }, timeoutMs)
    if (typeof slowTimer.unref === 'function') slowTimer.unref()

    onEvent('start', { key, label: item.label, priority, queued: queue.length })

    Promise.resolve()
      .then(() => item.run())
      .then(
        value => item.resolve(value),
        err => item.reject(err)
      )
      .finally(() => {
        clearTimeout(slowTimer)
        if (priority === 'heavy') {
          lane.activeHeavy--
          activeHeavy--
        } else {
          lane.activeLight--
          activeLight--
        }
        onEvent('finish', { key, label: item.label, priority, durationMs: Date.now() - startedAt })
        maybeDropLane(key, lane)
        pump()
        settleIdleWaiters()
      })
    return true
  }

  function pump() {
    let started = true
    while (started) {
      started = false
      for (const [key, lane] of lanes) {
        if (lane.light.length && lane.activeLight === 0 && activeLight < globalLight) {
          if (startTask(key, lane, 'light')) started = true
        }
        if (lane.heavy.length && lane.activeHeavy === 0 && activeHeavy < globalHeavy) {
          if (startTask(key, lane, 'heavy')) started = true
        }
      }
    }
  }

  /**
   * priority defaults to 'light' so unknown commands stay responsive.
   * vip: true (donor Emas+) places the task ahead of waiting tasks in its lane
   * without preempting anything that is already running.
   */
  function dispatch(key, taskOptions = {}) {
    const priority = taskOptions.priority === 'heavy' ? 'heavy' : 'light'
    const label = String(taskOptions.label || '')
    const run = taskOptions.run
    const vip = taskOptions.vip === true
    if (typeof run !== 'function') {
      return Promise.reject(new TypeError('dispatch(): run must be a function'))
    }
    return new Promise((resolve, reject) => {
      const lane = laneFor(String(key))
      const item = { label, run, resolve, reject, timeoutMs: taskOptions.timeoutMs, vip }
      const queue = priority === 'heavy' ? lane.heavy : lane.light
      if (vip) {
        const firstRegular = queue.findIndex(entry => !entry.vip)
        if (firstRegular === -1) queue.push(item)
        else queue.splice(firstRegular, 0, item)
      } else {
        queue.push(item)
      }
      pump()
    })
  }

  function drain() {
    if (isIdle()) return Promise.resolve()
    return new Promise(resolve => idleWaiters.push(resolve))
  }

  function stats() {
    let queuedLight = 0
    let queuedHeavy = 0
    for (const lane of lanes.values()) {
      queuedLight += lane.light.length
      queuedHeavy += lane.heavy.length
    }
    return { sessions: lanes.size, queuedLight, queuedHeavy, activeLight, activeHeavy }
  }

  return { dispatch, drain, stats, isIdle, HEAVY_COMMANDS }
}

let defaultDispatcher = null

function getDispatcher() {
  if (!defaultDispatcher) {
    defaultDispatcher = createDispatcher({
      globalLight: Number(process.env.LIGHT_CONCURRENCY || 8),
      globalHeavy: Number(process.env.HEAVY_CONCURRENCY || 2),
      defaultTimeoutMs: Number(process.env.COMMAND_SLOW_WARN_MS || 180000)
    })
  }
  return defaultDispatcher
}

module.exports = {
  HEAVY_COMMANDS,
  normalizeCommand,
  isHeavyCommand,
  createDispatcher,
  getDispatcher
}
