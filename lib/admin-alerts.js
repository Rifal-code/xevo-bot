'use strict'

const { maskNumber, maskText } = require('./log-redact.js')

/**
 * Aggregated operator alerts.
 *
 * Alerts are batched (default: every 30s) and rate-limited per
 * `type + session` (default: once per hour) so a WhatsApp-wide outage cannot
 * produce one message per session. The payload uses masked numbers; the
 * webhook is admin-owned.
 */

function defaultSender(webhookUrl, logger) {
  if (!webhookUrl) {
    return async (events) => {
      for (const event of events) {
        const number = maskNumber(event.numberMasked || event.number)
        logger.warn?.(
          `🚨 [Alert] ${event.type} ${number} code=${event.code || '-'} reason=${maskText(event.reason || '-')} attempts=${event.attempts || 0} outage=${Math.round((event.outageMs || 0) / 1000)}s`
        )
      }
    }
  }

  return async (events) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8000)
    try {
      const lines = events.map(event => {
        const number = maskNumber(event.numberMasked || event.number)
        return `- ${number}: ${event.reason || event.type} (attempt ${event.attempts || 0}, outage ${Math.round((event.outageMs || 0) / 60000)}m)`
      })
      await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text: `🚨 [Pecado] ${events.length} sesi perlu tindakan\n${lines.join('\n')}`,
          events
        }),
        signal: controller.signal
      })
    } finally {
      clearTimeout(timer)
    }
  }
}

function createAlertManager(options = {}) {
  const webhookUrl = String(options.webhookUrl || process.env.ADMIN_ALERT_WEBHOOK || '').trim()
  const cooldownMs = Math.max(1000, Number(options.cooldownMs || process.env.ADMIN_ALERT_COOLDOWN_MS || 60 * 60 * 1000))
  const flushMs = Math.max(1000, Number(options.flushMs || process.env.ADMIN_ALERT_FLUSH_MS || 30 * 1000))
  const now = typeof options.now === 'function' ? options.now : Date.now
  const logger = options.logger || console
  const send = typeof options.send === 'function' ? options.send : defaultSender(webhookUrl, logger)

  const lastSentAt = new Map()
  const pending = new Map()
  let timer = null
  let sentBatches = 0
  let sentEvents = 0
  let dropped = 0

  function schedule() {
    if (timer) return
    timer = setTimeout(() => {
      timer = null
      flush().catch(() => { })
    }, flushMs)
    if (typeof timer.unref === 'function') timer.unref()
  }

  function alert(event) {
    if (!event || !event.number) return false
    const key = `${event.type || 'alert'}:${event.number}`
    const timestamp = now()
    if (timestamp - (lastSentAt.get(key) || 0) < cooldownMs) {
      dropped++
      return false
    }
    lastSentAt.set(key, timestamp)
    pending.set(key, {
      ...event,
      numberMasked: maskNumber(event.number),
      at: new Date(timestamp).toISOString()
    })
    schedule()
    return true
  }

  async function flush() {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (pending.size === 0) return 0
    const events = [...pending.values()]
    pending.clear()
    sentBatches++
    sentEvents += events.length
    try {
      await send(events)
    } catch (err) {
      logger.warn?.(`⚠️ [Alert] gagal mengirim notifikasi: ${maskText(err?.message || err)}`)
    }
    return events.length
  }

  function stats() {
    return {
      pending: pending.size,
      sentBatches,
      sentEvents,
      dropped,
      webhookEnabled: !!webhookUrl
    }
  }

  function stop() {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }

  return { alert, flush, stats, stop }
}

module.exports = { createAlertManager }
