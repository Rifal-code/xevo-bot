'use strict'

/**
 * PII & secret redaction helpers + console guards.
 *
 * RC-5: the Baileys/libsignal stack writes session key material through
 * console.info ("Closing session: SessionEntry ... rootKey/chainKey/privKey").
 * Those lines must never reach Railway logs. We also keep the noisy
 * decrypt-error suppression that already existed, but count it so the
 * errors remain observable through a periodic summary.
 */

const GUARD_FLAG = Symbol.for('pecado.consoleGuards.installed')

const KEY_MATERIAL_PATTERNS = [
  'Closing session',
  'Opening session',
  'SessionEntry',
  'ephemeralKeyPair',
  'rootKey',
  'chainKey',
  'privKey',
  'curveKeyPair',
  'baseKey'
]

const NOISY_DECRYPT_PATTERNS = [
  'Bad MAC',
  'MessageCounterError',
  'Failed to decrypt message with any known session',
  'Decrypted message with closed session',
  'session_cipher.js',
  'queue_job.js',
  'Session error:'
]

/**
 * Specific counters for the decrypt storm. The aggregate `decrypt_error`
 * counter tells us *how much* noise there is; these keys tell us *what kind*
 * (missing session vs. counter/bad-MAC vs. closed session vs. stack frames).
 * That distinction is what separates "history replay" from "ratchet desync".
 */
const DECRYPT_PATTERN_KEYS = [
  ['Bad MAC', 'decrypt_bad_mac'],
  ['MessageCounterError', 'decrypt_counter'],
  ['Failed to decrypt message with any known session', 'decrypt_no_session'],
  ['Decrypted message with closed session', 'decrypt_closed_session'],
  ['Session error:', 'decrypt_session_error'],
  ['session_cipher.js', 'decrypt_stack_session_cipher'],
  ['queue_job.js', 'decrypt_stack_queue_job']
]

const SUPPRESSED_PATTERNS = [
  'Failed to newsletter follow, unexpected response structure'
]

const suppressedCounts = Object.create(null)

function toMessage(args) {
  return (args || [])
    .map(a => (a && a.stack ? a.stack : String(a === undefined ? '' : a)))
    .join(' ')
}

function isSensitiveLogLine(msg) {
  const text = String(msg || '')
  return KEY_MATERIAL_PATTERNS.some(p => text.includes(p))
}

function isNoisyDecryptLine(msg) {
  const text = String(msg || '')
  return NOISY_DECRYPT_PATTERNS.some(p => text.includes(p))
}

function isSuppressedLine(msg) {
  const text = String(msg || '')
  return SUPPRESSED_PATTERNS.some(p => text.includes(p))
}

function classifyDecryptLine(msg) {
  const text = String(msg || '')
  const key = DECRYPT_PATTERN_KEYS.find(([pattern]) => text.includes(pattern))
  return key ? key[1] : null
}

function bump(counter) {
  suppressedCounts[counter] = (suppressedCounts[counter] || 0) + 1
}

/**
 * Record a suppressed decrypt line both in the aggregate counter (kept for
 * backwards compatibility) and in the specific pattern bucket.
 */
function countDecryptError(msg) {
  bump('decrypt_error')
  const key = classifyDecryptLine(msg)
  if (key) bump(key)
}

/**
 * Mask a phone number / JID for logs.
 * 6281234567890 -> 6281*****890
 */
function maskNumber(value) {
  const digits = String(value == null ? '' : value).replace(/\D/g, '')
  if (!digits) return '****'
  if (digits.length <= 4) return '****'
  if (digits.length <= 7) return `${digits.slice(0, 2)}***${digits.slice(-2)}`
  return `${digits.slice(0, 4)}*****${digits.slice(-3)}`
}

/**
 * Mask every phone-looking digit run inside an arbitrary string.
 * Used for error messages that may embed a number.
 */
function maskText(value) {
  return String(value == null ? '' : value).replace(/\d{8,15}/g, m => maskNumber(m))
}

function installConsoleGuards() {
  if (console[GUARD_FLAG]) return
  console[GUARD_FLAG] = true

  const original = {
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console)
  }

  console.info = function (...args) {
    const msg = toMessage(args)
    if (isSensitiveLogLine(msg)) {
      bump('signal_key_material')
      return
    }
    if (isNoisyDecryptLine(msg)) {
      countDecryptError(msg)
      return
    }
    original.info(...args)
  }

  console.error = function (...args) {
    const msg = toMessage(args)
    if (isSensitiveLogLine(msg)) {
      bump('signal_key_material')
      return
    }
    if (isNoisyDecryptLine(msg)) {
      countDecryptError(msg)
      return
    }
    original.error(...args)
  }

  console.warn = function (...args) {
    const msg = toMessage(args)
    if (isSensitiveLogLine(msg)) {
      bump('signal_key_material')
      return
    }
    if (isNoisyDecryptLine(msg)) {
      countDecryptError(msg)
      return
    }
    if (isSuppressedLine(msg)) {
      bump('suppressed_warning')
      return
    }
    original.warn(...args)
  }
}

function getSuppressedCounts() {
  return { ...suppressedCounts }
}

function flushSuppressedCounts() {
  const snapshot = { ...suppressedCounts }
  for (const key of Object.keys(suppressedCounts)) delete suppressedCounts[key]
  return snapshot
}

module.exports = {
  installConsoleGuards,
  isSensitiveLogLine,
  isNoisyDecryptLine,
  classifyDecryptLine,
  maskNumber,
  maskText,
  getSuppressedCounts,
  flushSuppressedCounts,
  KEY_MATERIAL_PATTERNS,
  NOISY_DECRYPT_PATTERNS,
  DECRYPT_PATTERN_KEYS
}
