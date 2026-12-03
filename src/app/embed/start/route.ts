import { NextResponse, type NextRequest } from 'next/server'
import { createServerClient } from '@supabase/ssr'
import { adminClientForSchema } from '@/lib/supabase/admin'
import { tenantForRequest, TenantError } from '@/lib/tenant/context'
import { verifyEmbedToken } from '@/lib/embed/token'
import { resolveEmbedConversationId } from '@/lib/embed/resolve'
import { ensureAgent, EmbedAgentError } from '@/lib/embed/agents'
import { SendMessageError } from '@/lib/whatsapp/send-message'

/**
 * GET /embed/start?token=<jwt>
 *
 * Entry point for the iframe in the admin app. Verifies the short-lived
 * token minted by the gateway, finds or creates that agent's own wacrm user
 * (see ensureAgent), signs them in and redirects to the inbox, or to the
 * chat for the requested phone number.
 *
 * Session cookies are written with SameSite=None; Secure so the browser
 * sends them when wacrm is framed from another origin (the admin app).
 */
export async function GET(request: NextRequest) {
  // The host picks the tenant (schema). Each tenant can have its own embed
  // secret, so a token minted for one tenant is useless on another host.
  let tenant
  try {
    tenant = tenantForRequest(request)
  } catch (err) {
    if (err instanceof TenantError) return new NextResponse(err.message, { status: err.status })
    throw err
  }
  const claims = verifyEmbedToken(
    request.nextUrl.searchParams.get('token'),
    undefined,
    tenant.embedSecret,
  )
  if (!claims || (claims.tenant && claims.tenant !== tenant.id)) {
    return new NextResponse('Invalid or expired link', { status: 401 })
  }

  const admin = adminClientForSchema(tenant.schema)
  let accountId: string
  try {
    ;({ accountId } = await ensureAgent(admin, claims, tenant))
  } catch (err) {
    if (err instanceof EmbedAgentError) {
      return new NextResponse(err.message, { status: err.status })
    }
    console.error('[embed/start] ensureAgent failed:', err)
    return new NextResponse('Could not prepare agent', { status: 500 })
  }

  const { data: link, error: linkError } = await admin.auth.admin.generateLink({
    type: 'magiclink',
    email: claims.email,
  })
  const tokenHash = link?.properties?.hashed_token
  if (linkError || !tokenHash) {
    console.error('[embed/start] generateLink failed:', linkError?.message)
    return new NextResponse('Could not start session', { status: 500 })
  }

  // With a phone, resolve the conversation here (service role, no extra
  // browser round trip) so the chat page can load it straight away.
  // Without one, open the inbox.
  const target = new URL(claims.phone ? '/embed/chat' : '/embed/inbox', request.nextUrl.origin)
  if (claims.phone) {
    try {
      const conversationId = await resolveEmbedConversationId(admin, accountId, claims.phone, claims.name)
      if (!conversationId) return new NextResponse('Could not load chat', { status: 500 })
      target.searchParams.set('c', conversationId)
    } catch (err) {
      const message = err instanceof SendMessageError ? err.message : 'Could not load chat'
      return new NextResponse(message, { status: err instanceof SendMessageError ? err.status : 500 })
    }
  }
  const response = NextResponse.redirect(target)
  // Cross-site framing needs SameSite=None, which browsers only accept with
  // Secure (HTTPS). Plain-http localhost (dev, Safari) rejects Secure
  // cookies, so fall back to Lax there; localhost frames are same-site anyway.
  const isHttps = request.nextUrl.protocol === 'https:'

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll: () => request.cookies.getAll(),
        setAll: (cookies) =>
          cookies.forEach(({ name, value, options }) =>
            response.cookies.set(name, value, {
              ...options,
              sameSite: isHttps ? 'none' : 'lax',
              secure: isHttps,
              // Partitioned (CHIPS) keeps the cookie working where plain
              // third-party cookies are being phased out.
              partitioned: isHttps,
            } as Parameters<typeof response.cookies.set>[2]),
          ),
      },
    },
  )
  const { error } = await supabase.auth.verifyOtp({
    token_hash: tokenHash,
    type: 'magiclink',
  })
  if (error) {
    console.error('[embed/start] verifyOtp failed:', error.message)
    return new NextResponse('Could not start session', { status: 500 })
  }
  return response
}
