import { withTenant } from '@/lib/tenant/context'
import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { claimUnownedChat } from '@/lib/embed/claim-owner'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

type Params = { params: Promise<{ conversationId: string }> }

/**
 * POST /api/ai/autoreply/[conversationId]  (agent+)
 *
 * Toggle the AI auto-reply bot for one conversation from the inbox — the
 * "Take over" / "Resume AI" banner.
 *
 * Body: { paused: boolean }
 *   - paused: true  → pause the bot here (a human is taking over) and leave
 *                     a note, which keeps the bot out until a person has
 *                     replied (see lib/ai/auto-reply.ts). An agent also
 *                     becomes the owner of a chat nobody owns.
 *   - paused: false → hand the thread back to the bot: clear the pause,
 *                     reset the per-conversation reply count so it gets
 *                     fresh slots, clear the handoff note, and unassign
 *                     the thread so the bot isn't blocked by that gate.
 *
 * Writes go through the RLS-scoped SSR client, so a conversation outside
 * the caller's account simply isn't found (404).
 */
async function POSTHandler(request: Request, { params }: Params) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')

    // Reuse the send bucket: this is a cheap per-user inbox action and
    // toggling it in a tight loop has no legitimate use.
    const limit = checkRateLimit(`ai-takeover:${userId}`, RATE_LIMITS.send)
    if (!limit.success) return rateLimitResponse(limit)

    const { conversationId } = await params
    const body = await request.json().catch(() => null)
    if (!body || typeof body.paused !== 'boolean') {
      return NextResponse.json(
        { error: t('ai.pausedRequired') },
        { status: 400 },
      )
    }
    const paused = body.paused as boolean

    // Confirm the conversation is in the caller's account before writing.
    const { data: conv, error: convErr } = await supabase
      .from('conversations')
      .select('id, ai_handoff_summary')
      .eq('id', conversationId)
      .eq('account_id', accountId)
      .maybeSingle()
    if (convErr) {
      console.error('[ai/autoreply] conversation lookup error:', convErr)
      return NextResponse.json(
        { error: t('common.failedToLoadConversation') },
        { status: 500 },
      )
    }
    if (!conv) {
      return NextResponse.json({ error: t('common.conversationNotFound') }, { status: 404 })
    }

    const update: Record<string, unknown> = { ai_autoreply_disabled: paused }

    if (paused) {
      const { data: me } = await supabase
        .from('profiles')
        .select('full_name, email')
        .eq('user_id', userId)
        .maybeSingle()
      // The bot's own note says more, so keep it when there is one.
      update.ai_handoff_summary =
        conv.ai_handoff_summary ??
        getT('Handoff')('takenOver', { name: me?.full_name || me?.email || '' })
    } else {
      // Resuming hands the thread *back to the bot*. Clear the pause and
      // the handoff note, and — crucially — release ANY assignment, not
      // just the caller's own: the auto-reply eligibility gate stands
      // down whenever a human is assigned, so leaving a stale assignee
      // (e.g. the agent a prior handoff routed to) would silently keep
      // the bot muted and make "Resume AI" a no-op. This is the explicit
      // choice to let the bot own the thread again.
      update.assigned_agent_id = null
      // Give the bot a fresh reply budget on this thread. This is a
      // deliberate, manual, rate-limited action (not automatable), so it
      // can't be used to bypass the per-conversation cap at scale — it's
      // a human choosing to re-engage the assistant.
      update.ai_reply_count = 0
      update.ai_handoff_summary = null
    }

    const { error: upErr } = await supabase
      .from('conversations')
      .update(update)
      .eq('id', conversationId)
      .eq('account_id', accountId)
    if (upErr) {
      console.error('[ai/autoreply] update error:', upErr)
      return NextResponse.json(
        { error: t('ai.updateConversationFailed') },
        { status: 500 },
      )
    }

    if (paused) await claimUnownedChat({ accountId, conversationId, userId })

    return NextResponse.json({ success: true, paused, handoff_summary: update.ai_handoff_summary ?? null })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export const POST = withTenant(POSTHandler)
