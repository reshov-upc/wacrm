import crypto from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const upsert = vi.fn()
const del = { eq: vi.fn(), in: vi.fn() }
vi.mock('@/lib/supabase/admin', () => ({
  adminClientForSchema: () => ({
    from: () => ({
      upsert,
      delete: () => ({ eq: del.eq.mockReturnValue({ in: del.in }) }),
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { account_id: 'acc-1' } }) }) }),
    }),
  }),
}))

import { POST } from './route'

const SECRET = 'owners-secret'
const NOW = Math.floor(Date.now() / 1000)

function call(body: unknown, secret = SECRET, rawOverride?: string) {
  const raw = rawOverride ?? JSON.stringify(body)
  const sig = crypto.createHmac('sha256', secret).update(raw).digest('hex')
  return POST(
    new Request('http://x/api/embed/owners', {
      method: 'POST',
      headers: { 'x-embed-signature': sig },
      body: raw,
    }) as never,
  )
}

describe('POST /api/embed/owners', () => {
  beforeEach(() => {
    process.env.EMBED_SHARED_SECRET = SECRET
    process.env.EMBED_USER_EMAIL = 'anchor@example.com'
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://supabase'
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'key'
    upsert.mockReset().mockResolvedValue({ error: null })
    del.in.mockReset().mockResolvedValue({ error: null })
  })

  it('rejects a bad signature and an expired body', async () => {
    expect((await call({ exp: NOW + 60, items: [] }, 'wrong')).status).toBe(401)
    expect((await call({ exp: NOW - 5, items: [] })).status).toBe(401)
  })

  it('upserts owners (normalizing phone and email), removes nulls, skips bad items', async () => {
    const res = await call({
      exp: NOW + 60,
      items: [
        { phone: '+91 98765 43210', agentEmail: 'Agent@Example.com' },
        { phone: '919876500000', agentEmail: null },
        { phone: '919876511111', agentEmail: 'a@x.com' },
        { phone: '919876511111', agentEmail: 'b@x.com' }, // last one wins
        { phone: '12', agentEmail: 'a@x.com' }, // bad phone
        { phone: '919876522222', agentEmail: 'nope' }, // bad email
        { phone: '919876533333' }, // missing agentEmail is not a removal
      ],
    })
    expect(await res.json()).toEqual({ upserted: 2, removed: 1, skipped: 3 })
    const rows = upsert.mock.calls[0][0]
    expect(rows.map((r: { phone: string; agent_email: string }) => [r.phone, r.agent_email])).toEqual([
      ['919876543210', 'agent@example.com'],
      ['919876511111', 'b@x.com'],
    ])
    expect(del.in).toHaveBeenCalledWith('phone', ['919876500000'])
  })
})
