import { withTenant } from '@/lib/tenant/context'
import { NextResponse } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/ai/admin-client'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

/**
 * GET /api/ai/autoreply  (any member)
 *
 * Whether the auto-reply bot is on, for the inbox's "Take over" banner.
 * Agents in the admin app's embedded inbox can't read `ai_configs` (062
 * closes it to them), so this reads it with the service role, limited to
 * the caller's account, and returns only the switches.
 */
async function GETHandler() {
  try {
    const { accountId } = await getCurrentAccount()
    const { data, error } = await supabaseAdmin()
      .from('ai_configs')
      .select('is_active, auto_reply_enabled')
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

export const GET = withTenant(GETHandler)
