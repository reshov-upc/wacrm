import { NextResponse, type NextRequest } from 'next/server'
import { createServerClient } from '@supabase/ssr'
import { createClient as createAdminClient } from '@supabase/supabase-js'
import { verifyEmbedToken } from '@/lib/embed/token'
import { resolveEmbedConversationId } from '@/lib/embed/resolve'
import { SendMessageError } from '@/lib/whatsapp/send-message'

/**
 * GET /embed/start?token=<jwt>
 *
 * Entry point for the iframe in the admin app. Verifies the short-lived
 * token minted by the gateway, signs in the dedicated embed user
 * (`EMBED_USER_EMAIL`, a normal wacrm team member) and redirects to the
 * chat page for the requested phone number.
 *
 * Session cookies are written with SameSite=None; Secure so the browser
 * sends them when wacrm is framed from another origin (the admin app).
 */
export async function GET(request: NextRequest) {
  const claims = verifyEmbedToken(request.nextUrl.searchParams.get('token'))
  const email = process.env.EMBED_USER_EMAIL
  if (!claims || !email) {
    return new NextResponse('Invalid or expired link', { status: 401 })
  }

  const admin = createAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { persistSession: false } },
  )
  const { data: link, error: linkError } = await admin.auth.admin.generateLink({
    type: 'magiclink',
    email,
  })
  const tokenHash = link?.properties?.hashed_token
  if (linkError || !tokenHash) {
    console.error('[embed/start] generateLink failed:', linkError?.message)
    return new NextResponse('Embed user not available', { status: 500 })
  }

  // Resolve the conversation here (service role, no extra browser round
  // trip) so the chat page can load it straight away.
  const embedUserId = link?.user?.id
  let conversationId: string | null = null
  try {
    conversationId = embedUserId
      ? await resolveEmbedConversationId(admin, embedUserId, claims.phone, claims.name)
      : null
  } catch (err) {
    const message = err instanceof SendMessageError ? err.message : 'Could not load chat'
    return new NextResponse(message, { status: err instanceof SendMessageError ? err.status : 500 })
  }
  if (!conversationId) {
    return new NextResponse('Embed user is not linked to an account', { status: 500 })
  }

  const target = new URL('/embed/chat', request.nextUrl.origin)
  target.searchParams.set('c', conversationId)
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
