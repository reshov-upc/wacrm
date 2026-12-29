import { supabaseAdmin } from '@/lib/supabase/admin'

/**
 * Make an agent the owner of a chat nobody owns, when they reply to it or take
 * it over. Only for agents limited to their own chats (an admin answering must
 * not hide the chat from the agents), and only where the AI bot is on, as the
 * other accounts keep owners from the gateway alone. An existing owner is never
 * replaced; a ticket assigned later still replaces this one (/api/embed/owners).
 *
 * Best effort: logs and never throws.
 */
export async function claimUnownedChat(args: {
  accountId: string
  conversationId: string
  userId: string
}): Promise<void> {
  const { accountId, conversationId, userId } = args
  try {
    const db = supabaseAdmin()
    const [{ data: agent }, { data: ai }, { data: conv }] = await Promise.all([
      db.from('profiles').select('email, full_name, inbox_scope').eq('user_id', userId).maybeSingle(),
      db.from('ai_configs').select('is_active, auto_reply_enabled').eq('account_id', accountId).maybeSingle(),
      db
        .from('conversations')
        .select('contact:contacts(phone_normalized)')
        .eq('id', conversationId)
        .eq('account_id', accountId)
        .maybeSingle(),
    ])
    if (!agent?.email || agent.inbox_scope !== 'assigned') return
    if (!ai?.is_active || !ai.auto_reply_enabled) return
    // A to-one embed; the generated types call it a list.
    const contact = Array.isArray(conv?.contact) ? conv.contact[0] : conv?.contact
    const phone = (contact as { phone_normalized?: string | null } | null | undefined)?.phone_normalized
    if (!phone || !/^\d{8,15}$/.test(phone)) return

    // The reminders need the agent's own number, which only the gateway sends.
    const email = String(agent.email).toLowerCase()
    const { data: known } = await db
      .from('phone_owner')
      .select('agent_phone')
      .eq('account_id', accountId)
      .eq('agent_email', email)
      .not('agent_phone', 'is', null)
      .limit(1)
    const { error } = await db.from('phone_owner').upsert(
      {
        account_id: accountId,
        phone,
        agent_email: email,
        agent_name: agent.full_name || null,
        agent_phone: known?.[0]?.agent_phone ?? null,
      },
      { onConflict: 'account_id,phone', ignoreDuplicates: true },
    )
    if (error) console.error('[embed/claim-owner] saving the owner failed:', error.message)
  } catch (err) {
    console.error('[embed/claim-owner] failed:', err instanceof Error ? err.message : err)
  }
}
