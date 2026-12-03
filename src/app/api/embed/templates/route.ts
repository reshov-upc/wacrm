import crypto from 'node:crypto'
import { NextResponse, type NextRequest } from 'next/server'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'

const REQUEST_TTL_SECONDS = 30
const GATEWAY_TIMEOUT_MS = 8000

/**
 * GET /api/embed/templates?conversationId=<uuid>
 *
 * Standard client messages (from the admin app's ticket templates), already
 * filled in from the client's current open ticket. The gateway owns the
 * templates and the ticket; this route only asks it, on behalf of the agent.
 *
 * The phone comes from the conversation read under the caller's own session,
 * so an ops agent can only ask about chats they are allowed to see. The
 * request to the gateway is signed with EMBED_SHARED_SECRET (hex HMAC-SHA256
 * over `exp.phone.agentEmail`). Without GATEWAY_URL configured, returns none.
 */
export async function GET(request: NextRequest) {
  try {
    const { supabase } = await getCurrentAccount()
    const conversationId = request.nextUrl.searchParams.get('conversationId') ?? ''
    const gatewayUrl = process.env.GATEWAY_URL
    const secret = process.env.EMBED_SHARED_SECRET
    if (!gatewayUrl || !secret) return NextResponse.json({ templates: [] })

    const { data: conversation } = await supabase
      .from('conversations')
      .select('contact:contacts(phone_normalized)')
      .eq('id', conversationId)
      .maybeSingle()
    const contact = conversation?.contact as { phone_normalized?: string } | { phone_normalized?: string }[] | null | undefined
    const phone = (Array.isArray(contact) ? contact[0] : contact)?.phone_normalized
    if (!phone) return NextResponse.json({ templates: [] })

    const { data: { user } } = await supabase.auth.getUser()
    const scoped = user?.app_metadata?.inbox_scope === 'assigned'
    const agentEmail = scoped ? user?.email?.toLowerCase() : undefined

    const exp = Math.floor(Date.now() / 1000) + REQUEST_TTL_SECONDS
    const signature = crypto
      .createHmac('sha256', secret)
      .update(`${exp}.${phone}.${agentEmail ?? ''}`)
      .digest('hex')
    const query = new URLSearchParams({ phone, exp: String(exp), ...(agentEmail ? { agentEmail } : {}) })

    const res = await fetch(`${gatewayUrl}/api/whatsapp-chat/templates?${query}`, {
      headers: { 'x-embed-signature': signature },
      signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
      cache: 'no-store',
    })
    if (!res.ok) {
      console.error('[embed/templates] gateway answered', res.status)
      return NextResponse.json({ templates: [] })
    }
    const body = await res.json()
    return NextResponse.json({ templates: body?.data?.templates ?? [] })
  } catch (err) {
    if (err instanceof Error && err.name !== 'UnauthorizedError') {
      console.error('[embed/templates] failed:', err.message)
    }
    return toErrorResponse(err)
  }
}
