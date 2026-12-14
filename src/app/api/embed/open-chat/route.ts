import { NextResponse, type NextRequest } from 'next/server'
import { adminClientForSchema } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { tenantForRequest, TenantError } from '@/lib/tenant/context'
import { verifyEmbedToken } from '@/lib/embed/token'
import { EmbedAgentError, sharedAccountId } from '@/lib/embed/agents'
import { resolveEmbedConversationId } from '@/lib/embed/resolve'
import { SendMessageError } from '@/lib/whatsapp/send-message'

const noStore = { 'Cache-Control': 'no-store' }
const fail = (error: string, status: number) => NextResponse.json({ error }, { status, headers: noStore })

/**
 * POST /api/embed/open-chat   body: { token, phone }
 *
 * The admin app's chat frame calls this when it is asked to open a client it
 * can't find (a number never messaged before), so the chat is created without
 * reloading the frame through /embed/start. Returns { conversationId }.
 *
 * Same rule as /embed/start: the gateway-signed token decides which number may
 * be opened (the phone comes from the token; the caller's `phone` must match
 * it, so a link for another client can never open under this one), and the
 * contact and chat are created with the service role. On top of that the
 * caller must be the signed-in agent the token was minted for. Whether the
 * agent may then see the chat is still up to the database rules when the
 * frame loads it, exactly as after /embed/start.
 */
export async function POST(request: NextRequest) {
  let tenant
  try {
    tenant = tenantForRequest(request)
  } catch (err) {
    if (err instanceof TenantError) return fail(err.message, err.status)
    throw err
  }

  let body: { token?: unknown; phone?: unknown }
  try {
    body = await request.json()
  } catch {
    return fail('Invalid JSON', 400)
  }
  const claims = verifyEmbedToken(
    typeof body.token === 'string' ? body.token : null,
    undefined,
    tenant.embedSecret,
  )
  if (!claims || (claims.tenant && claims.tenant !== tenant.id)) return fail('Invalid or expired link', 401)
  if (!claims.phone) return fail('No client in link', 400)
  if (body.phone !== claims.phone) return fail('Link is for another client', 400)
  const phone = claims.phone

  const admin = adminClientForSchema(tenant.schema)
  const supabase = await createClient()
  // Checking the session and finding the chat are independent round trips. The
  // token alone already allows the create (it is what /embed/start acts on), so
  // running them together adds no access; the id is only returned to its agent.
  const [{ data: userData }, resolved] = await Promise.all([
    supabase.auth.getUser(),
    sharedAccountId(admin, tenant)
      .then((accountId) => resolveEmbedConversationId(admin, accountId, phone, claims.contactName))
      .then(
        (conversationId) => ({ conversationId }),
        (error: unknown) => ({ error }),
      ),
  ])

  if (userData.user?.email?.toLowerCase() !== claims.email) return fail('Not signed in as this agent', 403)
  if ('error' in resolved) {
    const err = resolved.error
    if (err instanceof SendMessageError) return fail(err.message, err.status)
    if (err instanceof EmbedAgentError) return fail('Embed is not configured', err.status)
    console.error('[embed/open-chat] resolve failed:', err)
    return fail('Could not load chat', 500)
  }
  return NextResponse.json({ conversationId: resolved.conversationId }, { headers: noStore })
}
