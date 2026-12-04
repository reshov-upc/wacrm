import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ensureAgent, EmbedAgentError } from './agents'
import type { Tenant } from '@/lib/tenant/config'

const PUBLIC_TENANT: Tenant = { id: 'default', schema: 'public', hosts: [], default: true }
const PARENTS_TENANT: Tenant = { id: 'parents', schema: 'parents_wacrm', hosts: [] }

const SHARED = 'acct-shared'
const ANCHOR = 'anchor@example.com'

// A tiny fake of the supabase calls ensureAgent makes. `profiles` maps email -> row.
function fakeDb(profiles: Record<string, { user_id: string; account_id: string }>) {
  const calls = { createUser: vi.fn(), updateUserById: vi.fn(), rpc: vi.fn(), setScope: vi.fn() }
  let metadata: Record<string, unknown> = {}
  const db = {
    from: () => ({
      select: () => ({
        eq: (_col: string, email: string) => ({ maybeSingle: async () => ({ data: profiles[email] ?? null }) }),
      }),
      update: (values: { inbox_scope: string }) => ({
        eq: async (_col: string, userId: string) => {
          calls.setScope(userId, values.inbox_scope)
          return { error: null }
        },
      }),
    }),
    auth: {
      admin: {
        createUser: calls.createUser.mockImplementation(async ({ email }: { email: string }) => {
          profiles[email] = { user_id: `uid-${email}`, account_id: 'personal' } // handle_new_user
          return { error: null }
        }),
        getUserById: async () => ({ data: { user: { app_metadata: metadata } } }),
        updateUserById: calls.updateUserById.mockImplementation(async (_id: string, v: { app_metadata: Record<string, unknown> }) => {
          metadata = v.app_metadata
          return {}
        }),
      },
    },
    rpc: calls.rpc.mockImplementation(async (_fn: string, args: { p_user_id: string }) => {
      const email = Object.keys(profiles).find((e) => profiles[e].user_id === args.p_user_id)!
      profiles[email].account_id = SHARED
      return { error: null }
    }),
  }
  return { db: db as never, calls, setMetadata: (m: Record<string, unknown>) => (metadata = m) }
}

describe('ensureAgent', () => {
  beforeEach(() => {
    process.env.EMBED_USER_EMAIL = ANCHOR
  })

  const anchor = () => ({ [ANCHOR]: { user_id: 'uid-anchor', account_id: SHARED } })

  it('creates a new agent with their scope and joins them to the shared account', async () => {
    const { db, calls } = fakeDb(anchor())
    const result = await ensureAgent(db, { email: 'new@x.com', name: 'New', scope: 'assigned' }, PUBLIC_TENANT)
    expect(result).toEqual({ userId: 'uid-new@x.com', accountId: SHARED })
    expect(calls.createUser).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'new@x.com', email_confirm: true, app_metadata: { source: 'upc-gateway', inbox_scope: 'assigned' } }),
    )
    expect(calls.rpc).toHaveBeenCalledWith('embed_join_account', { p_user_id: 'uid-new@x.com', p_account_id: SHARED })
    // the database rules read the scope from the profile
    expect(calls.setScope).toHaveBeenCalledWith('uid-new@x.com', 'assigned')
  })

  it('reuses a member of the shared account and only updates a changed scope', async () => {
    const { db, calls, setMetadata } = fakeDb({ ...anchor(), 'm@x.com': { user_id: 'uid-m', account_id: SHARED } })
    setMetadata({ inbox_scope: 'assigned', other: 1 })
    await ensureAgent(db, { email: 'm@x.com', scope: 'assigned' }, PUBLIC_TENANT)
    expect(calls.createUser).not.toHaveBeenCalled()
    expect(calls.updateUserById).not.toHaveBeenCalled()
    await ensureAgent(db, { email: 'm@x.com', scope: 'all' }, PUBLIC_TENANT)
    expect(calls.updateUserById).toHaveBeenCalledWith('uid-m', { app_metadata: { inbox_scope: 'all', other: 1 } })
    expect(calls.setScope).toHaveBeenLastCalledWith('uid-m', 'all')
  })

  it('refuses an email that belongs to another account', async () => {
    const { db, calls } = fakeDb({ ...anchor(), 'other@x.com': { user_id: 'uid-o', account_id: 'someone-elses' } })
    await expect(ensureAgent(db, { email: 'other@x.com', scope: 'assigned' }, PUBLIC_TENANT)).rejects.toMatchObject({ status: 409 })
    expect(calls.createUser).not.toHaveBeenCalled()
    expect(calls.updateUserById).not.toHaveBeenCalled()
  })

  it('maps a failed join to 409', async () => {
    const { db, calls } = fakeDb(anchor())
    calls.rpc.mockResolvedValueOnce({ error: { message: 'User account already has data' } })
    await expect(ensureAgent(db, { email: 'new@x.com', scope: 'assigned' }, PUBLIC_TENANT)).rejects.toBeInstanceOf(EmbedAgentError)
  })

  it('in a tenant schema (no signup trigger) inserts the profile directly instead of joining', async () => {
    const insert = vi.fn(async () => ({ error: null }))
    const setScope = vi.fn()
    const profiles: Record<string, { user_id: string; account_id: string }> = {
      [ANCHOR]: { user_id: 'uid-anchor', account_id: SHARED },
    }
    const rpc = vi.fn()
    const db = {
      from: () => ({
        select: () => ({
          eq: (_c: string, email: string) => ({ maybeSingle: async () => ({ data: profiles[email] ?? null }) }),
        }),
        insert,
        update: (values: { inbox_scope: string }) => ({
          eq: async (_c: string, userId: string) => {
            setScope(userId, values.inbox_scope)
            return { error: null }
          },
        }),
      }),
      auth: {
        admin: {
          createUser: vi.fn(async () => ({ data: { user: { id: 'uid-new' } }, error: null })),
        },
      },
      rpc,
    }
    const result = await ensureAgent(
      db as never,
      { email: 'new@x.com', name: 'New', scope: 'assigned' },
      { ...PARENTS_TENANT, embedUser: ANCHOR },
    )
    expect(result).toEqual({ userId: 'uid-new', accountId: SHARED })
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({ user_id: 'uid-new', email: 'new@x.com', account_id: SHARED, account_role: 'agent' }),
    )
    expect(rpc).not.toHaveBeenCalled()
    expect(setScope).toHaveBeenCalledWith('uid-new', 'assigned')
  })

  it('refuses to let a scoped agent in when the scope cannot be saved', async () => {
    const { db } = fakeDb({ ...anchor(), 'm@x.com': { user_id: 'uid-m', account_id: SHARED } })
    ;(db as never as { from: () => unknown }).from = () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { user_id: 'uid-m', account_id: SHARED } }) }) }),
      update: () => ({ eq: async () => ({ error: { message: 'boom' } }) }),
    })
    await expect(ensureAgent(db, { email: 'm@x.com', scope: 'assigned' }, PUBLIC_TENANT)).rejects.toMatchObject({ status: 500 })
  })
})
