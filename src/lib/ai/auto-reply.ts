import { supabaseAdmin } from './admin-client'
import { loadAiConfig } from './config'
import { buildConversationContext } from './context'
import { retrieveKnowledge } from './knowledge'
import { generateReply } from './generate'
import { HANDOFF_SENTINEL, buildSystemPrompt } from './defaults'
import { DEFAULT_QUIET_MINUTES } from './person-quiet'
import { buildHandoffSummary } from './handoff'
import { logAiUsage } from './usage'
import { latestUserMessage } from './query'
import type { ChatMessage, GenerateResult } from './types'
import {
  engineSendText,
  loadAccountMetaCredentials,
} from '@/lib/flows/meta-send'
import { sendTypingIndicator } from '@/lib/whatsapp/meta-api'
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit'
import { getT } from '@/lib/i18n/translate'

interface DispatchArgs {
  /** Tenancy key — drives config, contact, and whatsapp_config lookups. */
  accountId: string
  conversationId: string
  contactId: string
  /** The account's WhatsApp config owner, used for the outbound send's
   *  audit columns (mirrors how the flow runner passes it through). */
  configOwnerUserId: string
  /** Meta's wamid of the customer message we're replying to. When set,
   *  a typing indicator (which also marks it read) is shown while the
   *  reply is generated. Optional so older callers keep working. */
  inboundMessageId?: string
  /** The message is a photo, voice note, video or file. The bot can't see
   *  it, so a person has to. */
  isMedia?: boolean
  /** A check after the quiet time (late-reply.ts), not a message that just
   *  arrived: the bot may find there is nothing to answer. */
  isLate?: boolean
}

/** What the model outputs in a late check when no answer is needed. */
const SILENT_SENTINEL = '[[SILENT]]'

/** Goes last in the prompt: placed earlier, "thanks" still got a "you're welcome" hours later. */
const LATE_RULE =
  `FINAL RULE, above all others: this is a late check. The customer's last messages came hours ago, while a person was handling the chat, and nobody answered them. ` +
  `If those messages ask nothing and need nothing done ("ok", "thanks", "thank you so much", "theek hai", "will tell you", an emoji, a goodbye), a reply now would only bother them: output exactly ${SILENT_SENTINEL} and nothing else, with no thanks or welcome. ` +
  `If any of them asks or needs something, answer it or hand off as described above.`

/** A person's last message older than this no longer shapes the bot's replies. */
const PERSON_CONTEXT_MS = 14 * 24 * 60 * 60 * 1000
/** The reply cap starts again when nobody has replied here for this long. */
const CAP_RESET_MS = 2 * 60 * 60 * 1000

/**
 * AI auto-reply for a freshly-arrived inbound message.
 *
 * Invoked from the WhatsApp webhook's `after()` block, only when no
 * deterministic flow consumed the message (flows win). Mirrors the flow
 * runner's contract: it owns its try/catch and NEVER throws — a failing
 * or slow LLM call must not affect the webhook's 200 to Meta.
 *
 * Eligibility gates (any → silent no-op):
 *   - AI off / auto-reply disabled for the account
 *   - a human agent is assigned (they own the thread)
 *   - the thread was handed over or taken over and no person has replied yet
 *   - a person replied here within the account's quiet time; after that the
 *     bot answers again, with a fresh reply count
 *   - there's nothing to reply to
 *
 * Reaching the per-conversation reply cap, a photo or voice note, and a
 * failed LLM call are not silent: the thread is handed to a human, like when
 * the model asks for a handoff. The cap counts replies in one sitting: it
 * starts again after two hours without a reply.
 *
 * The 24h WhatsApp session window is inherently open here — we're
 * reacting to a customer message that just landed — so no separate
 * window check is needed.
 */
export async function dispatchInboundToAiReply(
  args: DispatchArgs,
): Promise<void> {
  const {
    accountId,
    conversationId,
    contactId,
    configOwnerUserId,
    inboundMessageId,
    isMedia = false,
    isLate = false,
  } = args

  try {
    const db = supabaseAdmin()

    const config = await loadAiConfig(db, accountId)
    if (!config || !config.autoReplyEnabled) return

    // Deterministic, user-configured responders win over the LLM — the
    // caller already excludes messages a Flow consumed. Message-level
    // automations (`new_message_received` / `keyword_match`) are
    // dispatched independently for this same inbound and may send their
    // own reply, so if the account has any active one we stand down to
    // avoid double-texting the customer. (Relationship triggers like
    // `first_inbound_message` don't count — they're not per-message
    // auto-responders.)
    const { data: autoResponders } = await db
      .from('automations')
      .select('id')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .in('trigger_type', ['new_message_received', 'keyword_match'])
      .limit(1)
    if (autoResponders && autoResponders.length > 0) return

    const { data: conv, error: convErr } = await db
      .from('conversations')
      .select('assigned_agent_id, ai_autoreply_disabled, ai_handoff_summary, ai_reply_count, last_reply_at')
      .eq('id', conversationId)
      .maybeSingle()
    if (convErr || !conv) return

    const person = await lastPersonMessage(db, conversationId)
    const quietMs = (config.personQuietMinutes ?? DEFAULT_QUIET_MINUTES) * 60_000
    let replyCount: number = conv.ai_reply_count ?? 0
    if (conv.ai_autoreply_disabled) {
      // The note stays until a person replies, so with one the customer is
      // still waiting for a person: the bot must not step back in.
      if (conv.ai_handoff_summary) return
      if (!person || Date.now() - person.at < quietMs) return
      if (!(await resumeAfterPerson(db, conversationId))) return
      replyCount = 0
    } else if (conv.assigned_agent_id) {
      return // a human owns this thread
    } else if (
      replyCount > 0 &&
      conv.last_reply_at &&
      Date.now() - new Date(conv.last_reply_at).getTime() > CAP_RESET_MS
    ) {
      const { error } = await db
        .from('conversations')
        .update({ ai_reply_count: 0 })
        .eq('id', conversationId)
      if (!error) replyCount = 0
    }

    const messages = await buildConversationContext(db, conversationId)
    if (messages.length === 0 && !isMedia) return

    const handOff = (text: string) =>
      handOffToHuman(db, {
        accountId,
        conversationId,
        contactId,
        configOwnerUserId,
        handoffAgentId: config.handoffAgentId,
        messages,
        replyCount,
        text,
      })

    if (isMedia) {
      await handOff(getT('Handoff')('mediaMessage'))
      return
    }

    // Out of replies: hand over instead of going quiet, so the customer
    // isn't ignored and the team knows. No LLM call needed. The
    // authoritative cap check is the atomic claim below (this read can
    // race a concurrent inbound).
    if (replyCount >= config.autoReplyMaxPerConversation) {
      await handOff('')
      return
    }

    // Account-wide throttle on the shared BYO key. The per-conversation
    // cap bounds one thread; this bounds a burst across many threads (a
    // marketing blast landing 200 replies at once) so we never run the
    // owner's key past the provider's rate limit. Over the limit → skip
    // the auto-reply; the inbound still sits in the inbox for a human.
    const acctLimit = checkRateLimit(
      `ai-autoreply:${accountId}`,
      RATE_LIMITS.aiAutoReplyAccount,
    )
    if (!acctLimit.success) {
      console.warn(
        `[ai auto-reply] account ${accountId} hit the per-account rate limit — skipping this inbound.`,
      )
      return
    }

    // Every gate has passed — we're committed to attempting a reply, so
    // show the customer "typing…" (and mark their message read) while the
    // retrieval + LLM round trips run. Meta clears the indicator after
    // 25 s or when our reply lands, whichever is first, so there's
    // nothing to undo on the handoff / no-text path. Strictly
    // best-effort: a failed indicator must never cost us the reply.
    if (inboundMessageId && !isLate) {
      await showTypingIndicator(db, accountId, inboundMessageId)
    }

    // Ground the reply in the account's knowledge base (best-effort).
    const knowledge = await retrieveKnowledge(
      db,
      accountId,
      config,
      latestUserMessage(messages),
    )

    const basePrompt = buildSystemPrompt({
      userPrompt: config.systemPrompt,
      mode: 'auto_reply',
      knowledge,
      chatNotes: buildChatNotes(messages, person),
    })
    const systemPrompt = isLate ? `${basePrompt}\n\n${LATE_RULE}` : basePrompt

    let result: GenerateResult
    try {
      result = await generateReply({ config, systemPrompt, messages })
    } catch (err) {
      // The provider is down or refusing us. A person can still answer.
      console.error('[ai auto-reply] generating a reply failed, handing off:', err)
      await handOff('')
      return
    }
    const { text, handoff, usage } = result

    // Record token spend on the account's BYO key. Fire-and-forget so it
    // never adds latency to the customer-facing send: `logAiUsage`
    // swallows its own errors, so the floating promise can't reject.
    // Logged regardless of handoff — the provider call happened either
    // way.
    void logAiUsage(db, {
      accountId,
      conversationId,
      mode: 'auto_reply',
      provider: config.provider,
      model: config.model,
      usage,
    })

    if (isLate && text.includes(SILENT_SENTINEL)) return

    if (handoff || !text) {
      // The model can't (or shouldn't) answer.
      await handOff(text)
      return
    }

    if (
      inboundMessageId &&
      (await hasNewerInbound(db, conversationId, inboundMessageId))
    ) {
      return
    }

    // Atomically claim a reply slot: the cap check + increment happen in
    // one UPDATE, so concurrent inbounds can never overshoot the cap. If
    // another inbound just took the last slot, `claimed` is false and we
    // skip the send. (We consume a slot slightly before the send lands —
    // fail-safe: under-reply rather than over-reply.)
    const { data: claimed, error: claimErr } = await db.rpc(
      'claim_ai_reply_slot',
      {
        conversation_id: conversationId,
        max_replies: config.autoReplyMaxPerConversation,
      },
    )
    if (claimErr) {
      // A real error here (vs. losing the cap race) is almost always a
      // deploy issue — e.g. `claim_ai_reply_slot` not EXECUTE-able by the
      // service role, or the migration not applied. Log it loudly: a
      // silent return makes "auto-reply never fires" undiagnosable.
      console.error('[ai auto-reply] claim_ai_reply_slot failed:', claimErr)
      return
    }
    if (claimed !== true) return

    await engineSendText({
      accountId,
      userId: configOwnerUserId,
      conversationId,
      contactId,
      text,
      aiGenerated: true,
    })

    // Answered, so it isn't unread: the unread chats left are the ones that
    // need a person. Unless the customer wrote again meanwhile.
    if (!inboundMessageId || !(await hasNewerInbound(db, conversationId, inboundMessageId))) {
      await db.from('conversations').update({ unread_count: 0 }).eq('id', conversationId)
    }
  } catch (err) {
    console.error('[ai auto-reply] dispatch failed:', err)
  }
}

/**
 * Stop auto-replying on this thread and hand it to a human:
 *   (a) pause the bot here (sticky until re-enabled) and leave a short
 *       internal note so whoever picks it up has context;
 *   (b) route the conversation to the configured handoff agent — null
 *       leaves it in the shared queue. Assigning fires the
 *       `on_conversation_assigned` trigger, which notifies the agent;
 *   (c) tell the customer, so a handoff never looks like being ignored.
 */
async function handOffToHuman(
  db: ReturnType<typeof supabaseAdmin>,
  args: {
    accountId: string
    conversationId: string
    contactId: string
    configOwnerUserId: string
    handoffAgentId: string | null
    messages: ChatMessage[]
    replyCount: number
    /** What to tell the customer; empty uses the standard line. */
    text: string
  },
): Promise<void> {
  const { accountId, conversationId, contactId, configOwnerUserId } = args
  const summary = buildHandoffSummary({
    messages: args.messages,
    replyCount: args.replyCount,
  })
  // Two quick inbounds can both reach this point. Only the run that
  // actually flips the flag goes on, so the customer is told once.
  const { data: paused, error: pauseErr } = await db
    .from('conversations')
    .update({ ai_autoreply_disabled: true, ai_handoff_summary: summary })
    .eq('id', conversationId)
    .eq('ai_autoreply_disabled', false)
    .select('id')
  if (pauseErr) throw pauseErr
  if (!paused || paused.length === 0) return
  // An answer just before this may have marked the chat read.
  await db
    .from('conversations')
    .update({ unread_count: 1 })
    .eq('id', conversationId)
    .eq('unread_count', 0)
  // Only set the assignee when a target is configured AND the thread
  // isn't already owned — never stomp an existing human assignment.
  if (args.handoffAgentId) {
    await db
      .from('conversations')
      .update({ assigned_agent_id: args.handoffAgentId })
      .eq('id', conversationId)
      .is('assigned_agent_id', null)
  }
  // Last, so a failed send can't undo the handoff itself. Doesn't use
  // up a reply slot: the customer should hear this even at the cap.
  await engineSendText({
    accountId,
    userId: configOwnerUserId,
    conversationId,
    contactId,
    text: args.text || getT('Handoff')('customerMessage'),
    aiGenerated: true,
  })
}

interface PersonMessage {
  at: number
  text: string | null
}

/** The last message a person sent here from the inbox (automated sends have no sender). */
export async function lastPersonMessage(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string,
): Promise<PersonMessage | null> {
  const { data, error } = await db
    .from('messages')
    .select('created_at, content_text')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'agent')
    .not('sender_id', 'is', null)
    .order('created_at', { ascending: false })
    .limit(1)
  if (error) throw error
  const at = new Date(data?.[0]?.created_at ?? NaN).getTime()
  return Number.isNaN(at) ? null : { at, text: data![0].content_text }
}

/** Give the thread back to the bot. False when someone paused or took it over meanwhile. */
async function resumeAfterPerson(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string,
): Promise<boolean> {
  const { data, error } = await db
    .from('conversations')
    .update({ ai_autoreply_disabled: false, ai_reply_count: 0, assigned_agent_id: null })
    .eq('id', conversationId)
    .eq('ai_autoreply_disabled', true)
    .is('ai_handoff_summary', null)
    .select('id')
  if (error) throw error
  return !!data && data.length > 0
}

/** What the model can't tell from the transcript: messages before the
 *  customer's first one (providers drop them) and what a person last wrote. */
function buildChatNotes(messages: ChatMessage[], person: PersonMessage | null): string[] {
  const notes: string[] = []
  const quote = (text: string) => JSON.stringify(text.length > 600 ? `${text.slice(0, 600)}…` : text)
  const firstCustomer = messages.findIndex((m) => m.role === 'user')
  const before = messages.slice(0, Math.max(firstCustomer, 0)).slice(-2)
  if (before.length > 0) {
    notes.push(
      `Before the customer wrote, the business sent: ${before.map((m) => quote(m.content)).join(' then ')}. The customer may be answering that.`,
    )
  }
  if (person && Date.now() - person.at < PERSON_CONTEXT_MS) {
    const hours = Math.max(1, Math.round((Date.now() - person.at) / 3_600_000))
    notes.push(
      `A person from the team was handling this chat; they last wrote about ${hours} hour(s) ago${person.text ? `: ${quote(person.text)}` : ''}. ` +
        `If the customer is continuing that conversation (answering that person, asking for an update, or asking about something only that person would know), hand off with ${HANDOFF_SENTINEL}. Answer general questions yourself.`,
    )
  }
  return notes
}

async function hasNewerInbound(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string,
  inboundMessageId: string,
): Promise<boolean> {
  const { data, error } = await db
    .from('messages')
    .select('message_id')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
    .order('created_at', { ascending: false })
    .limit(1)
  if (error || !data || data.length === 0) return false
  return data[0].message_id !== inboundMessageId
}

/**
 * Best-effort "typing…" for the inbound we're about to answer. Swallows
 * every failure (no WhatsApp config, bad token, Meta 4xx) with a warning
 * — the indicator is cosmetic, the reply is not.
 */
async function showTypingIndicator(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  inboundMessageId: string,
): Promise<void> {
  try {
    const { phoneNumberId, accessToken } = await loadAccountMetaCredentials(
      db,
      accountId,
    )
    await sendTypingIndicator({
      phoneNumberId,
      accessToken,
      messageId: inboundMessageId,
    })
  } catch (err) {
    console.warn('[ai auto-reply] typing indicator failed (continuing):', err)
  }
}
