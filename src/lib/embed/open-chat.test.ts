import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { findVisibleChat, findVisibleChats, parseOpenChatRequest, parsePrefetchRequest } from './open-chat'

describe('parseOpenChatRequest', () => {
  it('reads a signed link sent with a retry', () => {
    const token = 'eyJhbGciOiJIUzI1NiJ9.eyJlbWFpbCI6ImEifQ.c2ln-_'
    expect(parseOpenChatRequest({ type: 'wacrm-embed:open', phone: '919876543210', requestId: 4, token })).toEqual({
      phone: '919876543210',
      requestId: 4,
      token,
    })
  })

  it('drops a request whose token is not a compact JWT', () => {
    const base = { type: 'wacrm-embed:open', phone: '919876543210', requestId: 4 }
    for (const token of [1, '', 'a.b', 'a.b.c.d', 'a.b.c d', 'a.b.<script>', `${'a'.repeat(4096)}.b.c`]) {
      expect(parseOpenChatRequest({ ...base, token })).toBeNull()
    }
  })

  it('reads the client name for display, trimmed and capped', () => {
    const base = { type: 'wacrm-embed:open', phone: '919876543210', requestId: 5 }
    expect(parseOpenChatRequest({ ...base, name: '  Sunita Devi ' })?.name).toBe('Sunita Devi')
    expect(parseOpenChatRequest({ ...base, name: 'x'.repeat(300) })?.name).toHaveLength(120)
    expect(parseOpenChatRequest({ ...base, name: 42 })).toEqual({ phone: '919876543210', requestId: 5 })
    expect(parseOpenChatRequest({ ...base, name: '   ' })).toEqual({ phone: '919876543210', requestId: 5 })
  })

  it('reads a well-formed request', () => {
    expect(parseOpenChatRequest({ type: 'wacrm-embed:open', phone: '919876543210', requestId: 3 })).toEqual({
      phone: '919876543210',
      requestId: 3,
    })
  })

  it.each([
    ['another message type', { type: 'wacrm-embed:active', phone: '919876543210', requestId: 1 }],
    ['a phone with a plus', { type: 'wacrm-embed:open', phone: '+919876543210', requestId: 1 }],
    ['a phone with letters', { type: 'wacrm-embed:open', phone: '91987654321x', requestId: 1 }],
    ['a too-short phone', { type: 'wacrm-embed:open', phone: '1234567', requestId: 1 }],
    ['a string request id', { type: 'wacrm-embed:open', phone: '919876543210', requestId: '1' }],
    ['a fractional request id', { type: 'wacrm-embed:open', phone: '919876543210', requestId: 1.5 }],
    ['a string payload', 'wacrm-embed:open'],
    ['null', null],
  ])('ignores %s', (_label, data) => {
    expect(parseOpenChatRequest(data)).toBeNull()
  })
})

/** A Supabase stand-in: the awaited query resolves to `rows`, and the query is recorded. */
function fakeDb(rows: Record<string, unknown>[] | null, error: unknown = null) {
  const calls: { table?: string; select?: string; filters: Record<string, unknown>; limits: unknown[][] } = {
    filters: {},
    limits: [],
  }
  const query = {
    select: (columns: string) => {
      calls.select = columns
      return query
    },
    eq: (column: string, value: unknown) => {
      calls.filters[column] = value
      return query
    },
    in: (column: string, values: unknown[]) => {
      calls.filters[column] = values
      return query
    },
    order: () => query,
    limit: (...args: unknown[]) => {
      calls.limits.push(args)
      return query
    },
    then: (resolve: (value: { data: unknown; error: unknown }) => void) => resolve({ data: rows, error }),
  }
  const db = {
    from(table: string) {
      calls.table = table
      return query
    },
  }
  return { db: db as unknown as SupabaseClient, calls }
}

const contactRow = (phone: string, chats: Record<string, unknown>[]) => ({
  id: `contact-${phone}`,
  phone,
  contact_tags: [],
  conversations: chats,
})

describe('findVisibleChat', () => {
  it('reads the contact, its oldest chat and newest messages in one query, filtered by account and exact phone', async () => {
    const { db, calls } = fakeDb([contactRow('919876543210', [{ id: 'chat-1', messages: [{ id: 'm2' }, { id: 'm1' }] }])])
    expect(await findVisibleChat(db, 'account-1', '919876543210')).toEqual({
      conversation: {
        id: 'chat-1',
        contact: { id: 'contact-919876543210', phone: '919876543210', contact_tags: [] },
      },
      messages: [{ id: 'm1' }, { id: 'm2' }],
    })
    expect(calls.table).toBe('contacts')
    expect(calls.filters).toEqual({ account_id: 'account-1', phone: ['919876543210'] })
    expect(calls.limits).toContainEqual([1, { referencedTable: 'conversations' }])
  })

  it('returns null when the session sees no such contact, or no chat of it', async () => {
    expect(await findVisibleChat(fakeDb([]).db, 'account-1', '919876543210')).toBeNull()
    expect(await findVisibleChat(fakeDb([contactRow('919876543210', [])]).db, 'account-1', '919876543210')).toBeNull()
  })

  it('returns null on a query error', async () => {
    expect(await findVisibleChat(fakeDb(null, { message: 'x' }).db, 'account-1', '919876543210')).toBeNull()
  })

  it('handles a chat with no messages', async () => {
    const { db } = fakeDb([contactRow('919876543210', [{ id: 'chat-1' }])])
    expect((await findVisibleChat(db, 'account-1', '919876543210'))?.messages).toEqual([])
  })
})

describe('findVisibleChats', () => {
  it('answers every phone asked for: its chat, or null', async () => {
    const { db } = fakeDb([
      contactRow('919000000001', [{ id: 'chat-1', messages: [] }]),
      contactRow('919000000002', []),
    ])
    const found = await findVisibleChats(db, 'account-1', ['919000000001', '919000000002', '919000000003'])
    expect(found?.get('919000000001')?.conversation.id).toBe('chat-1')
    expect(found?.get('919000000002')).toBeNull()
    expect(found?.get('919000000003')).toBeNull()
    expect(found?.size).toBe(3)
  })

  it('keeps the first contact with a chat when two share a phone', async () => {
    const { db } = fakeDb([
      contactRow('919000000001', []),
      contactRow('919000000001', [{ id: 'chat-2' }]),
      contactRow('919000000001', [{ id: 'chat-3' }]),
    ])
    expect((await findVisibleChats(db, 'account-1', ['919000000001']))?.get('919000000001')?.conversation.id).toBe('chat-2')
  })

  it('knows nothing when the query fails, and skips the query for no phones', async () => {
    expect(await findVisibleChats(fakeDb(null, { message: 'x' }).db, 'account-1', ['919000000001'])).toBeNull()
    const { db, calls } = fakeDb([])
    expect((await findVisibleChats(db, 'account-1', []))?.size).toBe(0)
    expect(calls.table).toBeUndefined()
  })
})

describe('parsePrefetchRequest', () => {
  it('keeps valid, distinct phones up to the cap', () => {
    const phones = Array.from({ length: 60 }, (_, i) => `9190000${String(i).padStart(5, '0')}`)
    expect(
      parsePrefetchRequest({ type: 'wacrm-embed:prefetch', phones: ['919000000001', '919000000001', '+91 bad', 7, ...phones] }),
    ).toHaveLength(50)
    expect(parsePrefetchRequest({ type: 'wacrm-embed:prefetch', phones: ['919000000001', 'x'] })).toEqual(['919000000001'])
  })

  it('ignores other messages', () => {
    expect(parsePrefetchRequest({ type: 'wacrm-embed:open', phones: [] })).toBeNull()
    expect(parsePrefetchRequest({ type: 'wacrm-embed:prefetch', phones: 'x' })).toBeNull()
    expect(parsePrefetchRequest(null)).toBeNull()
  })
})
