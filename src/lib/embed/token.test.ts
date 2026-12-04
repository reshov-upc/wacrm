import crypto from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { verifyBodySignature, verifyEmbedToken } from './token'

const SECRET = 'test-embed-secret'
const NOW = 1_800_000_000
const EMAIL = 'Agent.One@Example.com'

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

  it('accepts a valid token, lowercases the email and strips a leading +', () => {
    const t = sign({ email: EMAIL, name: 'Zealot', contactName: 'Tushar Kumar', scope: 'all', phone: '+919087134018', exp: NOW + 60 })
    // the agent's name and the client's name stay separate
    expect(verifyEmbedToken(t, NOW)).toEqual({
      email: 'agent.one@example.com',
      name: 'Zealot',
      contactName: 'Tushar Kumar',
      scope: 'all',
      phone: '919087134018',
      exp: NOW + 60,
    })
  })

  it('phone is optional, and any scope except an explicit "all" is limited', () => {
    expect(verifyEmbedToken(sign({ email: EMAIL, exp: NOW + 60 }), NOW)).toMatchObject({ scope: 'assigned', phone: undefined })
    expect(verifyEmbedToken(sign({ email: EMAIL, scope: 'admin', exp: NOW + 60 }), NOW)?.scope).toBe('assigned')
    expect(verifyEmbedToken(sign({ email: EMAIL, scope: 'assigned', exp: NOW + 60 }), NOW)?.scope).toBe('assigned')
  })

  it('requires an email', () => {
    expect(verifyEmbedToken(sign({ phone: '919087134018', exp: NOW + 60 }), NOW)).toBeNull()
    expect(verifyEmbedToken(sign({ email: 'not-an-email', exp: NOW + 60 }), NOW)).toBeNull()
  })

  it('rejects expired, far-future, wrong-secret and malformed tokens', () => {
    expect(verifyEmbedToken(sign({ email: EMAIL, exp: NOW - 1 }), NOW)).toBeNull()
    expect(verifyEmbedToken(sign({ email: EMAIL, exp: NOW + 86400 }), NOW)).toBeNull()
    expect(verifyEmbedToken(sign({ email: EMAIL, exp: NOW + 60 }, 'other'), NOW)).toBeNull()
    expect(verifyEmbedToken(sign({ email: EMAIL, phone: 'abc', exp: NOW + 60 }), NOW)).toBeNull()
    expect(verifyEmbedToken('nope', NOW)).toBeNull()
    expect(verifyEmbedToken(null, NOW)).toBeNull()
  })

  it('rejects alg other than HS256', () => {
    expect(verifyEmbedToken(sign({ email: EMAIL, exp: NOW + 60 }, SECRET, 'none'), NOW)).toBeNull()
  })

  it('fails closed when no secret is configured', () => {
    const t = sign({ email: EMAIL, exp: NOW + 60 })
    delete process.env.EMBED_SHARED_SECRET
    expect(verifyEmbedToken(t, NOW)).toBeNull()
  })
})

describe('verifyBodySignature', () => {
  const body = JSON.stringify({ exp: NOW, items: [] })
  const hmac = (b: string, secret = SECRET) => crypto.createHmac('sha256', secret).update(b).digest('hex')

  beforeEach(() => {
    process.env.EMBED_SHARED_SECRET = SECRET
  })
  afterEach(() => {
    delete process.env.EMBED_SHARED_SECRET
  })

  it('accepts the right signature only', () => {
    expect(verifyBodySignature(body, hmac(body))).toBe(true)
    expect(verifyBodySignature(body + ' ', hmac(body))).toBe(false)
    expect(verifyBodySignature(body, hmac(body, 'other'))).toBe(false)
    expect(verifyBodySignature(body, 'abc')).toBe(false)
    expect(verifyBodySignature(body, null)).toBe(false)
  })

  it('fails closed when no secret is configured', () => {
    const sig = hmac(body)
    delete process.env.EMBED_SHARED_SECRET
    expect(verifyBodySignature(body, sig)).toBe(false)
  })
})
