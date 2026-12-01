'use strict'

/**
 * RC-1: pure reconnect policy helpers.
 * Keeping the math in a module makes it testable without a WhatsApp socket.
 */

// WhatsApp/Baileys DisconnectReason values that must NOT trigger an endless
// reconnect loop. 401 is handled separately because it needs the pairing
// handshake grace window.
const TERMINAL_STATUS = Object.freeze({
  403: 'forbidden',
  411: 'multidevice_mismatch',
  440: 'connection_replaced',
  500: 'bad_session'
})

// A connection must stay open this long before the attempt counter is reset.
const STABLE_RESET_MS = 60 * 1000
const MAX_BACKOFF_MS = 30 * 1000
const FAST_RECONNECT_MS = 500

function isTerminalStatus(statusCode) {
  return Object.prototype.hasOwnProperty.call(TERMINAL_STATUS, String(statusCode))
}

function terminalStatusReason(statusCode) {
  return TERMINAL_STATUS[String(statusCode)] || null
}

/**
 * Exponential backoff with bounded jitter.
 * attempt starts at 1 for the first retry.
 */
function computeBackoffMs(attempt, options = {}) {
  const fast = options.fast === true
  if (fast) return FAST_RECONNECT_MS
  const rng = typeof options.rng === 'function' ? options.rng : Math.random
  const safeAttempt = Math.max(1, Math.floor(Number(attempt) || 1))
  const base = Math.min(MAX_BACKOFF_MS, 1000 * Math.pow(2, Math.min(safeAttempt - 1, 5)))
  const jitter = Math.floor(rng() * Math.min(2000, Math.max(250, Math.floor(base * 0.25))))
  return Math.min(MAX_BACKOFF_MS, base + jitter)
}

module.exports = {
  TERMINAL_STATUS,
  STABLE_RESET_MS,
  MAX_BACKOFF_MS,
  FAST_RECONNECT_MS,
  isTerminalStatus,
  terminalStatusReason,
  computeBackoffMs
}
