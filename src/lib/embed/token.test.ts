import crypto from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { verifyEmbedToken } from './token'

const SECRET = 'test-embed-secret'
const NOW = 1_800_000_000

function b64url(input: Buffer | string) {
  return Buffer.from(input).toString('base64url')
}

function sign(claims: object, secret = SECRET, alg = 'HS256') {
  const h = b64url(JSON.stringify({ alg, typ: 'JWT' }))
  const p = b64url(JSON.stringify(claims))
  const s = crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url')
  return `${h}.${p}.${s}`
}

describe('verifyEmbedToken', () => {
  beforeEach(() => {
    process.env.EMBED_SHARED_SECRET = SECRET
  })
  afterEach(() => {
    delete process.env.EMBED_SHARED_SECRET
  })

  it('accepts a valid token and strips a leading +', () => {
    const t = sign({ phone: '+919087134018', name: 'Zealot', exp: NOW + 300 })
    expect(verifyEmbedToken(t, NOW)).toEqual({
      phone: '919087134018',
      name: 'Zealot',
      exp: NOW + 300,
    })
  })

  it('rejects expired, far-future, wrong-secret and malformed tokens', () => {
    expect(verifyEmbedToken(sign({ phone: '919087134018', exp: NOW - 1 }), NOW)).toBeNull()
    expect(verifyEmbedToken(sign({ phone: '919087134018', exp: NOW + 86400 }), NOW)).toBeNull()
    expect(verifyEmbedToken(sign({ phone: '919087134018', exp: NOW + 60 }, 'other'), NOW)).toBeNull()
    expect(verifyEmbedToken(sign({ phone: 'abc', exp: NOW + 60 }), NOW)).toBeNull()
    expect(verifyEmbedToken('nope', NOW)).toBeNull()
    expect(verifyEmbedToken(null, NOW)).toBeNull()
  })

  it('rejects alg other than HS256', () => {
    expect(verifyEmbedToken(sign({ phone: '919087134018', exp: NOW + 60 }, SECRET, 'none'), NOW)).toBeNull()
  })

  it('fails closed when no secret is configured', () => {
    const t = sign({ phone: '919087134018', exp: NOW + 60 })
    delete process.env.EMBED_SHARED_SECRET
    expect(verifyEmbedToken(t, NOW)).toBeNull()
  })
})
