import crypto from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const getUser = vi.fn()
const resolve = vi.fn()
vi.mock('@/lib/supabase/admin', () => ({ adminClientForSchema: () => ({}) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser } }) }))
vi.mock('@/lib/embed/agents', async (orig) => ({
  ...(await orig<typeof import('@/lib/embed/agents')>()),
  sharedAccountId: async () => 'acc-1',
}))
vi.mock('@/lib/embed/resolve', () => ({ resolveEmbedConversationId: (...args: unknown[]) => resolve(...args) }))

import { POST } from './route'
import { SendMessageError } from '@/lib/whatsapp/send-message'

const SECRET = 'open-chat-secret'
const NOW = Math.floor(Date.now() / 1000)
const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url')

function token(claims: Record<string, unknown>, secret = SECRET) {
  const head = b64({ alg: 'HS256', typ: 'JWT' })
  const body = b64({ email: 'agent@x.com', scope: 'assigned', phone: '919876543210', exp: NOW + 300, ...claims })
  const sig = crypto.createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url')
  return `${head}.${body}.${sig}`
}

const PHONE = '919876543210'
const call = (body: unknown) =>
  POST(
    new Request('http://x/api/embed/open-chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
  )

describe('POST /api/embed/open-chat', () => {
  beforeEach(() => {
    process.env.EMBED_SHARED_SECRET = SECRET
    getUser.mockReset().mockResolvedValue({ data: { user: { email: 'Agent@x.com' } } })
    resolve.mockReset().mockResolvedValue('conv-1')
  })

  it('returns the chat for the phone in the token, for the agent it was minted for', async () => {
    const res = await call({ token: token({ contactName: 'Sunita' }), phone: PHONE })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ conversationId: 'conv-1' })
    expect(resolve).toHaveBeenCalledWith(expect.anything(), 'acc-1', '919876543210', 'Sunita')
    expect(res.headers.get('cache-control')).toBe('no-store')
  })

  it('rejects a missing, forged or expired token without touching the database', async () => {
    expect((await call({})).status).toBe(401)
    expect((await call('not json')).status).toBe(400)
    expect((await call({ token: token({}, 'wrong-secret'), phone: PHONE })).status).toBe(401)
    expect((await call({ token: token({ exp: NOW - 5 }), phone: PHONE })).status).toBe(401)
    expect(resolve).not.toHaveBeenCalled()
  })

  it('needs a phone in the token', async () => {
    expect((await call({ token: token({ phone: undefined }), phone: PHONE })).status).toBe(400)
    expect(resolve).not.toHaveBeenCalled()
  })

  it('refuses a link for a different client than the one asked for', async () => {
    expect((await call({ token: token({}), phone: '919800000000' })).status).toBe(400)
    expect((await call({ token: token({}) })).status).toBe(400)
    expect(resolve).not.toHaveBeenCalled()
  })

  it('refuses a caller who is not signed in as that agent', async () => {
    getUser.mockResolvedValue({ data: { user: { email: 'someone@x.com' } } })
    expect((await call({ token: token({}), phone: PHONE })).status).toBe(403)
    getUser.mockResolvedValue({ data: { user: null } })
    const res = await call({ token: token({}), phone: PHONE })
    expect(res.status).toBe(403)
    expect(await res.json()).not.toHaveProperty('conversationId')
  })

  it('passes on find-or-create errors', async () => {
    resolve.mockRejectedValue(new SendMessageError('whatsapp_not_configured', 'WhatsApp not configured.', 400))
    expect((await call({ token: token({}), phone: PHONE })).status).toBe(400)
    resolve.mockRejectedValue(new Error('boom'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await call({ token: token({}), phone: PHONE })).status).toBe(500)
  })
})
