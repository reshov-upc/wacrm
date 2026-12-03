import type { SupabaseClient } from '@supabase/supabase-js'
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation'

/**
 * Conversation id for `phone` (digits, country code first) in `accountId`.
 * Fast path: two plain lookups for a number that has been messaged before.
 * Falls back to the full find-or-create (which also handles phone-format
 * variants) the first time a number is seen.
 */
export async function resolveEmbedConversationId(
  db: SupabaseClient,
  accountId: string,
  phone: string,
  name?: string,
): Promise<string | null> {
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
