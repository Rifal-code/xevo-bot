'use strict'

const crypto = require('crypto')

/**
 * RC-5: least-privilege Engine authorization.
 *
 * Contexts:
 *  - secret: internal Web/API service token        -> full access
 *  - user:   legacy dashboard login (web-users)    -> read, pair, manage
 *  - guest:  public guest token (/api/web/guest)   -> read (masked), pair, status
 *
 * Guest tokens must never delete/disconnect/reconnect sessions.
 */

function sha256(value) {
  return crypto.createHash('sha256').update(String(value == null ? '' : value)).digest()
}

function safeEqual(a, b) {
  return crypto.timingSafeEqual(sha256(a), sha256(b))
}

function getBearerOrCookieToken(req) {
  const auth = String(req.headers?.authorization || '')
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim()
  const cookie = String(req.headers?.cookie || '')
  const m = cookie.match(/(?:^|;\s*)xevo_token=([^;]+)/)
  return m ? decodeURIComponent(m[1]) : ''
}

/**
 * @param {object} req
 * @param {{secret: string, tokens: Map<string, {user:object, expires:number, guest?:boolean}>}} options
 * @returns {{type:'secret'|'user'|'guest', user:object|null, token?:string}|null}
 */
function identify(req, options) {
  const secret = options?.secret
  const tokens = options?.tokens

  if (secret) {
    const header = req.headers?.['x-engine-secret']
    if (header && safeEqual(header, secret)) return { type: 'secret', user: null }

    const bearerToken = getBearerOrCookieToken(req)
    if (bearerToken && safeEqual(bearerToken, secret)) return { type: 'secret', user: null }
  }

  if (tokens instanceof Map) {
    const token = getBearerOrCookieToken(req)
    if (!token) return null
    const item = tokens.get(token)
    if (!item || !item.expires || item.expires < Date.now()) {
      if (item) tokens.delete(token)
      return null
    }
    return { type: item.guest ? 'guest' : 'user', user: item.user || null, token }
  }

  return null
}

function canRead(ctx) {
  return !!ctx
}

function canPair(ctx) {
  return !!ctx
}

function canManageSessions(ctx) {
  return !!ctx && ctx.type !== 'guest'
}

function canSeeRawNumbers(ctx) {
  return !!ctx && ctx.type === 'secret'
}

module.exports = {
  safeEqual,
  identify,
  canRead,
  canPair,
  canManageSessions,
  canSeeRawNumbers
}
