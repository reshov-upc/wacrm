import { withTenant } from '@/lib/tenant/context'
import { NextResponse } from 'next/server'
import { getCurrentAccount, requireRole, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/ai/admin-client'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

/**
 * GET /api/ai/autoreply  (any member)
 *
 * Whether the auto-reply bot is on, for the inbox's "Take over" banner.
 * Agents in the admin app's embedded inbox can't read `ai_configs` (062
 * closes it to them), so this reads it with the service role, limited to
 * the caller's account, and returns only the switches and the quiet time.
 */
async function GETHandler() {
  try {
    const { accountId } = await getCurrentAccount()
    const { data, error } = await supabaseAdmin()
      .from('ai_configs')
      .select('is_active, auto_reply_enabled, person_quiet_minutes')
      .eq('account_id', accountId)
      .maybeSingle()
    if (error) {
      console.error('[ai/autoreply GET] fetch error:', error)
      return NextResponse.json({ error: t('ai.loadConfigFailed') }, { status: 500 })
    }
    return NextResponse.json({ configured: !!data, ...data })
  } catch (err) {
    return toErrorResponse(err)
  }
}

/**
 * PATCH /api/ai/autoreply  (admin+)
 *
 * The "go live" switch. Body: { on: boolean }. On turns the assistant and
 * auto-reply on; off stops auto-reply and leaves "Draft with AI" as it is.
 */
async function PATCHHandler(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('admin')
    const body = await request.json().catch(() => null)
    if (typeof body?.on !== 'boolean') {
      return NextResponse.json({ error: t('common.invalidRequestBody') }, { status: 400 })
    }
    const { data, error } = await supabase
      .from('ai_configs')
      .update(body.on ? { is_active: true, auto_reply_enabled: true } : { auto_reply_enabled: false })
      .eq('account_id', accountId)
      .select('id')
    if (error) {
      console.error('[ai/autoreply PATCH] update error:', error)
      return NextResponse.json({ error: t('ai.saveConfigFailed') }, { status: 500 })
    }
    if (!data || data.length === 0) {
      return NextResponse.json({ error: t('ai.noAgentConfigured') }, { status: 400 })
    }
    return NextResponse.json({ success: true, on: body.on })
  } catch (err) {
    return toErrorResponse(err)
  }
}

export const GET = withTenant(GETHandler)
export const PATCH = withTenant(PATCHHandler)
