import type { SupabaseClient } from '@supabase/supabase-js'
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation'

// The embed user's account never changes, so look it up once per process.
const accountIdByUser = new Map<string, string>()

async function accountIdFor(db: SupabaseClient, userId: string): Promise<string | null> {
  const cached = accountIdByUser.get(userId)
  if (cached) return cached
  const { data } = await db
    .from('profiles')
    .select('account_id')
    .eq('user_id', userId)
    .maybeSingle()
  if (!data?.account_id) return null
  accountIdByUser.set(userId, data.account_id)
  return data.account_id
}

/**
 * Conversation id for `phone` (digits, country code first) in the embed
 * user's account. Fast path: two plain lookups for a number that has been
 * messaged before. Falls back to the full find-or-create (which also
 * handles phone-format variants) the first time a number is seen.
 */
export async function resolveEmbedConversationId(
  db: SupabaseClient,
  userId: string,
  phone: string,
  name?: string,
): Promise<string | null> {
  const accountId = await accountIdFor(db, userId)
  if (!accountId) return null

  const { data: contact } = await db
    .from('contacts')
    .select('id')
    .eq('account_id', accountId)
    .eq('phone', phone)
    .limit(1)
    .maybeSingle()

  if (contact) {
    const { data: conversation } = await db
      .from('conversations')
      .select('id')
      .eq('account_id', accountId)
      .eq('contact_id', contact.id)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle()
    if (conversation) return conversation.id
  }

  const resolved = await resolveConversationByPhone(db, accountId, `+${phone}`, name)
  return resolved.conversationId
}
