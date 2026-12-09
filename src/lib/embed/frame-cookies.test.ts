import { describe, expect, it } from 'vitest'
import { embedCookieAttributes } from './frame-cookies'

describe('embedCookieAttributes', () => {
  it('uses cross-site, partitioned cookies on https', () => {
    expect(embedCookieAttributes('crm.example.com', 'https:')).toEqual({ sameSite: 'none', secure: true, partitioned: true })
  })

  it('treats localhost and *.localhost as secure, port or not', () => {
    expect(embedCookieAttributes('localhost:3003', 'http:').sameSite).toBe('none')
    expect(embedCookieAttributes('nanny.localhost', 'http:').partitioned).toBe(true)
  })

  it('falls back to Lax on other plain-http hosts', () => {
    expect(embedCookieAttributes('192.168.1.5', 'http:')).toEqual({ sameSite: 'lax', secure: false, partitioned: false })
  })
})
