import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Switching the admin app's chat panel to another client without reloading it.
 *
 * The admin app keeps one chat frame per account and, once it is signed in,
 * posts `{ type: 'wacrm-embed:open', phone, requestId }` to open another
 * client's chat. The frame answers `wacrm-embed:opened` or
 * `wacrm-embed:open-failed` with the same `requestId`.
 *
 * The lookup runs with the frame's own session, so the database rules decide
 * what it finds: an agent limited to their own chats only finds those. The
 * message adds no access the signed-in agent does not already have.
 *
 * A number never messaged before has no chat to find. The frame shows the
 * client's empty chat window at once and answers `wacrm-embed:needs-link`;
 * the admin app then asks again with `token`, the gateway-signed link it would otherwise load the
 * frame with, and the frame has /api/embed/open-chat create the chat from it
 * (the same thing /embed/start does, without reloading the page). If that
 * fails too, the admin app reloads the frame through /embed/start.
 */
export const OPEN_CHAT_MESSAGE = 'wacrm-embed:open'
export const OPENED_CHAT_MESSAGE = 'wacrm-embed:opened'
export const OPEN_CHAT_FAILED_MESSAGE = 'wacrm-embed:open-failed'
/**
 * The client has no chat yet: the frame already shows their (empty) chat window
 * and needs the signed link to create the chat behind it. Answered with the
 * same `requestId`; the admin app then sends the link without a skeleton.
 */
export const NEEDS_LINK_MESSAGE = 'wacrm-embed:needs-link'
/** `{ type, phones }`: the clients whose WhatsApp buttons are on screen, to have their chats ready. */
export const PREFETCH_CHATS_MESSAGE = 'wacrm-embed:prefetch'
/** At most this many phones per prefetch request (and per query). */
export const MAX_PREFETCH_PHONES = 50

export interface OpenChatRequest {
  /** Digits, country code first (e.g. 919876543210), as the gateway's token carries it. */
  phone: string
  /** Counter from the admin app; replies carry it back so it can drop stale ones. */
  requestId: number
  /** The gateway-signed link for this client, sent only when a lookup found no chat. */
  token?: string
  /** The client's name in the admin app, shown while their new chat is created. */
  name?: string
}

// A compact JWT, no longer than the links the gateway mints.
const TOKEN_RE = /^[\w-]+\.[\w-]+\.[\w-]+$/
const MAX_TOKEN_LENGTH = 4096

/** The open request in a postMessage payload, or null when it is anything else or malformed. */
export function parseOpenChatRequest(data: unknown): OpenChatRequest | null {
  if (!data || typeof data !== 'object') return null
  const { type, phone, requestId, token, name } = data as Record<string, unknown>
  if (type !== OPEN_CHAT_MESSAGE) return null
  if (typeof phone !== 'string' || !/^\d{8,15}$/.test(phone)) return null
  if (typeof requestId !== 'number' || !Number.isSafeInteger(requestId)) return null
  const request: OpenChatRequest = { phone, requestId }
  // Display only (rendered as text); anything but a short string is dropped.
  const shownName = typeof name === 'string' ? name.trim().slice(0, 120) : ''
  if (shownName) request.name = shownName
  if (token === undefined) return request
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH || !TOKEN_RE.test(token)) return null
  return { ...request, token }
}

/** The phones in a prefetch request (digits, deduplicated, at most MAX_PREFETCH_PHONES), or null when it is anything else. */
export function parsePrefetchRequest(data: unknown): string[] | null {
  if (!data || typeof data !== 'object') return null
  const { type, phones } = data as Record<string, unknown>
  if (type !== PREFETCH_CHATS_MESSAGE || !Array.isArray(phones)) return null
  const valid = phones.filter((phone): phone is string => typeof phone === 'string' && /^\d{8,15}$/.test(phone))
  return [...new Set(valid)].slice(0, MAX_PREFETCH_PHONES)
}

/**
 * Has the server find or create the chat named by a gateway-signed link
 * (POST /api/embed/open-chat). `phone` is the client the admin app asked for;
 * the server refuses a link for anyone else. The chat's id, or null when the
 * link is refused or the request fails.
 */
export async function createChatFromLink(token: string, phone: string): Promise<string | null> {
  try {
    const res = await fetch('/api/embed/open-chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, phone }),
      cache: 'no-store',
    })
    if (!res.ok) return null
    const body = (await res.json()) as { conversationId?: unknown }
    return typeof body.conversationId === 'string' ? body.conversationId : null
  } catch {
    return null
  }
}

/** Newest messages read along with a chat, enough to fill the screen until the thread's own fetch lands. */
export const OPEN_CHAT_MESSAGES = 50

// Starts from the contact (indexed by phone) and embeds its oldest chat with that chat's newest
// messages. Starting from conversations and filtering on the embedded contact's phone makes the
// database walk every chat in the account (about 2 s); this stays on indexes.
const OPEN_CHAT_SELECT = '*, contact_tags(tags(*)), conversations(*, messages(*))'

/** A chat as findVisibleChat returns it: the raw conversation row (with its contact) and its newest messages, oldest first. */
export interface VisibleChat<C = Record<string, unknown>, M = Record<string, unknown>> {
  conversation: C
  messages: M[]
}

type ContactRow = Record<string, unknown> & {
  conversations?: (Record<string, unknown> & { messages?: Record<string, unknown>[] })[]
}

/**
 * The oldest chat of the contact with exactly this `phone` in `accountId` that
 * this session can see, with its contact and newest messages, in one round
 * trip; or null. Read through the session instead of the service role, so the
 * database rules decide what it finds (contact, chat and messages each), and
 * it never creates anything. The conversation comes back in the inbox's
 * CONVERSATION_SELECT shape: the row with `contact` (and its `contact_tags`).
 */
export async function findVisibleChat(db: SupabaseClient, accountId: string, phone: string): Promise<VisibleChat | null> {
  const found = await findVisibleChats(db, accountId, [phone])
  return found?.get(phone) ?? null
}

/**
 * findVisibleChat for several phones in one round trip. Every requested phone
 * is in the result: its chat, or null when this session sees none. Null
 * altogether when the query fails (nothing is known then).
 */
export async function findVisibleChats(
  db: SupabaseClient,
  accountId: string,
  phones: string[],
): Promise<Map<string, VisibleChat | null> | null> {
  const wanted = phones.slice(0, MAX_PREFETCH_PHONES)
  if (!wanted.length) return new Map()
  // The nested limits apply per contact and per chat.
  const { data, error } = await db
    .from('contacts')
    .select(OPEN_CHAT_SELECT)
    .eq('account_id', accountId)
    .in('phone', wanted)
    .order('created_at', { referencedTable: 'conversations', ascending: true })
    .limit(1, { referencedTable: 'conversations' })
    .order('created_at', { referencedTable: 'conversations.messages', ascending: false })
    .order('id', { referencedTable: 'conversations.messages', ascending: false })
    .limit(OPEN_CHAT_MESSAGES, { referencedTable: 'conversations.messages' })
  if (error || !data) return null
  const found = new Map<string, VisibleChat | null>(wanted.map((phone) => [phone, null]))
  for (const row of data as ContactRow[]) {
    const { conversations, ...contact } = row
    const phone = contact.phone as string
    const chat = conversations?.[0]
    // Two contacts with the same phone: the first one with a chat wins.
    if (!chat || found.get(phone)) continue
    const { messages, ...conversation } = chat
    found.set(phone, { conversation: { ...conversation, contact }, messages: (messages ?? []).slice().reverse() })
  }
  return found
}
