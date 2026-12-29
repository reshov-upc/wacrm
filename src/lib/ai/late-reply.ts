import { supabaseAdmin } from './admin-client'
import { dispatchInboundToAiReply, lastPersonMessage } from './auto-reply'
import { currentTenant, forEachTenant, runInTenant } from '@/lib/tenant/context'

// ============================================================
// One look at a chat when its quiet time is over.
//
// The bot stays out for a set time after a person's message
// (ai_configs.person_quiet_minutes). If the
// customer asked something in that time and nobody answered, no new message
// arrives to wake the bot, so the question would stay open. A timer per chat
// (no polling) checks once: anything unanswered is answered, else nothing is
// sent.
//
// Timers live in this process: production runs a single one. A restart loses
// them, so `restoreLateReplyChecks` sets them again at startup.
// ============================================================

// A little after the quiet time, so the row's own timestamp has passed it too.
const MARGIN_MS = 30_000
/** WhatsApp takes free-form replies for 24 h after the customer's message. */
const WINDOW_MS = 24 * 60 * 60 * 1000
const MEDIA_TYPES = ['image', 'audio', 'video', 'document']

// Messages made only of these words need no answer. The model decides the rest
// (it now and then says "you're welcome" to a plain thanks, hours late).
const THANKS_WORDS = new Set(
  'ok okay okk k thanks thank thankyou thx you u so very much a lot great good night noted theek thik hai ji shukriya dhanyavaad dhanyawad'.split(' '),
)

function isOnlyThanks(text: string | null): boolean {
  if (!text || text.includes('?')) return false
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  return words.every((w) => THANKS_WORDS.has(w))
}

const timers = new Map<string, NodeJS.Timeout>()

/** Call when a person has sent a message. Their next message moves the check. */
export async function scheduleLateReplyCheck(accountId: string, conversationId: string): Promise<void> {
  try {
    const quietMs = await loadQuietMs(accountId)
    if (quietMs !== null) setTimer(conversationId, quietMs + MARGIN_MS)
  } catch (err) {
    console.error('[ai late-reply] scheduling failed:', err)
  }
}

/** The account's quiet time, or null when it has no AI set up. */
async function loadQuietMs(accountId: string): Promise<number | null> {
  const { data, error } = await supabaseAdmin()
    .from('ai_configs')
    .select('person_quiet_minutes')
    .eq('account_id', accountId)
    .maybeSingle()
  if (error) throw error
  return data ? data.person_quiet_minutes * 60_000 : null
}

function setTimer(conversationId: string, delayMs: number): void {
  const tenant = currentTenant()
  const key = `${tenant.schema}:${conversationId}`
  clearTimeout(timers.get(key))
  const timer = setTimeout(() => {
    timers.delete(key)
    void runInTenant(tenant, () => answerIfUnanswered(conversationId))
  }, delayMs)
  timer.unref()
  timers.set(key, timer)
}

async function answerIfUnanswered(conversationId: string): Promise<void> {
  try {
    const db = supabaseAdmin()
    const { data: conv } = await db
      .from('conversations')
      .select('account_id, contact_id, ai_autoreply_disabled, ai_handoff_summary')
      .eq('id', conversationId)
      .maybeSingle()
    // Already back with the bot, or waiting for a person: not ours to answer.
    if (!conv || !conv.ai_autoreply_disabled || conv.ai_handoff_summary) return

    const person = await lastPersonMessage(db, conversationId)
    const quietMs = await loadQuietMs(conv.account_id)
    if (!person || quietMs === null) return
    // Too early: the quiet time was made longer, or a restart set this timer.
    const left = person.at + quietMs - Date.now()
    if (left > 0) {
      setTimer(conversationId, left + MARGIN_MS)
      return
    }
    const since = Math.max(person.at, Date.now() - WINDOW_MS)
    const { data: unanswered, error } = await db
      .from('messages')
      .select('message_id, content_type, content_text')
      .eq('conversation_id', conversationId)
      .eq('sender_type', 'customer')
      .gt('created_at', new Date(since).toISOString())
      .order('created_at', { ascending: false })
      .limit(20)
    if (error) throw error
    if (!unanswered || unanswered.every((m) => m.content_type === 'text' && isOnlyThanks(m.content_text))) return

    const { data: whatsapp } = await db
      .from('whatsapp_config')
      .select('user_id')
      .eq('account_id', conv.account_id)
      .maybeSingle()
    if (!whatsapp) return

    await dispatchInboundToAiReply({
      accountId: conv.account_id,
      conversationId,
      contactId: conv.contact_id,
      configOwnerUserId: whatsapp.user_id,
      inboundMessageId: unanswered[0].message_id,
      isMedia: unanswered.some((m) => MEDIA_TYPES.includes(m.content_type)),
      isLate: true,
    })
  } catch (err) {
    console.error('[ai late-reply] check failed:', err)
  }
}

/** Set the timers a restart lost: chats a person is handling where the customer wrote in the last day. */
export async function restoreLateReplyChecks(): Promise<void> {
  await forEachTenant(async (tenant) => {
    try {
      const db = supabaseAdmin()
      const { data, error } = await db
        .from('conversations')
        .select('id')
        .eq('ai_autoreply_disabled', true)
        .is('ai_handoff_summary', null)
        .gt('last_inbound_at', new Date(Date.now() - WINDOW_MS).toISOString())
        .limit(500)
      if (error) throw error
      // Each check works out what is left of its chat's quiet time. Spread
      // out, so a restart doesn't ask the provider for many replies at once.
      data?.forEach(({ id }, i) => setTimer(id, MARGIN_MS + i * 3_000))
    } catch (err) {
      console.error(`[ai late-reply] restoring checks failed for ${tenant.schema}:`, err)
    }
  })
}
