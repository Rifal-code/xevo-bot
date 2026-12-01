'use strict'

/**
 * Reconnect policy helpers.
 *
 * Kept as a pure module so the decision logic can be unit-tested without a
 * WhatsApp socket. Two important rules from production evidence:
 *
 *  - 403 / 411 / 440 are genuinely unrecoverable: retrying them just burns CPU
 *    and can fight another instance.
 *  - 500 is NOT a literal WhatsApp code. Baileys maps any unknown
 *    <stream:error> (e.g. <ack/>) to DisconnectReason.badSession (500), so it
 *    must be treated as transient and retried with backoff.
 */

// Disconnect reasons that must NOT trigger an endless reconnect loop.
const TERMINAL_STATUS = Object.freeze({
  403: 'forbidden',
  411: 'multidevice_mismatch',
  440: 'connection_replaced'
})

// Transient reasons we explicitly know about. Anything else is also treated as
// transient so a new/unknown server close still recovers automatically.
const RETRYABLE_STATUS = Object.freeze({
  408: 'connection_lost',
  428: 'connection_closed',
  500: 'bad_session_or_stream_error',
  503: 'service_unavailable'
})

// A connection must stay open this long before the attempt counter is reset.
const STABLE_RESET_MS = 60 * 1000
const MAX_BACKOFF_MS = 30 * 1000
const FAST_RECONNECT_MS = 500

// After this many fast attempts we switch to a slow, low-cost retry cadence.
const FAST_ATTEMPTS = 8
// Slow phase cadence (5 minutes by default).
const SLOW_RETRY_MS = 5 * 60 * 1000
// After this long without a stable connection we stop and ask an operator.
const GIVEUP_MS = 30 * 60 * 1000

function isTerminalStatus(statusCode) {
  return Object.prototype.hasOwnProperty.call(TERMINAL_STATUS, String(statusCode))
}

function terminalStatusReason(statusCode) {
  return TERMINAL_STATUS[String(statusCode)] || null
}

function isRetryableStatus(statusCode) {
  if (statusCode === undefined || statusCode === null || statusCode === '') return true
  return !isTerminalStatus(statusCode) && Number(statusCode) !== 401
}

/**
 * Classify a disconnect for the caller.
 *  - logged_out: user removed the linked device -> quarantine credentials
 *  - terminal:   403 / 411 / 440 -> stop, keep auth, alert operator
 *  - restart:    515 -> reconnect immediately
 *  - transient:  everything else (including 500) -> retry with backoff
 */
function classifyDisconnect(statusCode) {
  const code = Number(statusCode)
  if (code === 401) return 'logged_out'
  if (isTerminalStatus(code)) return 'terminal'
  if (code === 515) return 'restart'
  return 'transient'
}

/**
 * Exponential backoff with bounded jitter.
 * attempt starts at 1 for the first retry.
 */
function computeBackoffMs(attempt, options = {}) {
  const fast = options.fast === true
  if (fast) return FAST_RECONNECT_MS
  const rng = typeof options.rng === 'function' ? options.rng : Math.random
  const maxBackoff = Math.max(1000, Number(options.maxBackoffMs) || MAX_BACKOFF_MS)
  const safeAttempt = Math.max(1, Math.floor(Number(attempt) || 1))
  const base = Math.min(maxBackoff, 1000 * Math.pow(2, Math.min(safeAttempt - 1, 5)))
  const jitter = Math.floor(rng() * Math.min(2000, Math.max(250, Math.floor(base * 0.25))))
  return Math.min(maxBackoff, base + jitter)
}

/**
 * Slow-phase delay: roughly 5 minutes with +/-10% jitter so a redeploy does not
 * make every session retry at the exact same second.
 */
function computeSlowRetryMs(attempt, options = {}) {
  const rng = typeof options.rng === 'function' ? options.rng : Math.random
  const base = Math.max(1000, Number(options.slowRetryMs) || SLOW_RETRY_MS)
  const factor = 0.9 + rng() * 0.2
  return Math.floor(base * factor)
}

/**
 * Decide what to do after a disconnect.
 *
 * @returns {{
 *   giveUp: boolean,
 *   attempts: number,
 *   delayMs: number,
 *   slow: boolean,
 *   outageMs: number,
 *   nextRetryAt: number,
 *   phase: 'fast'|'backoff'|'slow'|'giveup'
 * }}
 */
function planReconnect(input = {}) {
  const now = Number(input.now) || Date.now()
  const fast = input.fast === true
  const attempts = Math.max(0, Math.floor(Number(input.attempts) || 0))
  const outageStartedAt = Number(input.outageStartedAt) || 0
  const giveUpMs = Math.max(1000, Number(input.giveUpMs) || GIVEUP_MS)
  const fastAttempts = Math.max(1, Number(input.fastAttempts) || FAST_ATTEMPTS)
  const slowRetryMs = Math.max(1000, Number(input.slowRetryMs) || SLOW_RETRY_MS)
  const rng = typeof input.rng === 'function' ? input.rng : Math.random

  const nextAttempts = attempts + 1
  const outageMs = outageStartedAt ? Math.max(0, now - outageStartedAt) : 0

  // Pairing handshakes use the fast path and are never given up this way; they
  // have their own code timeout.
  if (!fast && outageStartedAt && outageMs >= giveUpMs) {
    return {
      giveUp: true,
      attempts: nextAttempts,
      delayMs: 0,
      slow: false,
      outageMs,
      nextRetryAt: 0,
      phase: 'giveup'
    }
  }

  let delayMs
  let slow = false
  let phase = 'backoff'

  if (fast) {
    delayMs = FAST_RECONNECT_MS
    phase = 'fast'
  } else if (nextAttempts > fastAttempts) {
    slow = true
    phase = 'slow'
    delayMs = computeSlowRetryMs(nextAttempts, { rng, slowRetryMs })
  } else {
    delayMs = computeBackoffMs(nextAttempts, { rng })
  }

  return {
    giveUp: false,
    attempts: nextAttempts,
    delayMs,
    slow,
    outageMs,
    nextRetryAt: now + delayMs,
    phase
  }
}

module.exports = {
  TERMINAL_STATUS,
  RETRYABLE_STATUS,
  STABLE_RESET_MS,
  MAX_BACKOFF_MS,
  FAST_RECONNECT_MS,
  FAST_ATTEMPTS,
  SLOW_RETRY_MS,
  GIVEUP_MS,
  isTerminalStatus,
  terminalStatusReason,
  isRetryableStatus,
  classifyDisconnect,
  computeBackoffMs,
  computeSlowRetryMs,
  planReconnect
}
