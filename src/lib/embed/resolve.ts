import type { SupabaseClient } from '@supabase/supabase-js'
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation'

/**
 * Conversation id for `phone` (digits, country code first) in `accountId`,
 * creating the contact and chat the first time a number is seen. The shared
 * find-or-create reads the WhatsApp config and the contact in parallel, so a
 * number messaged before costs two round trips either way; a separate exact
 * lookup first would only add one for a new number.
 */
export async function resolveEmbedConversationId(
  db: SupabaseClient,
  accountId: string,
  phone: string,
  name?: string,
): Promise<string> {
  const resolved = await resolveConversationByPhone(db, accountId, `+${phone}`, name)
  return resolved.conversationId
}
