import { NextResponse, type NextRequest } from 'next/server'
import { createServerClient } from '@supabase/ssr'
import { adminClientForSchema } from '@/lib/supabase/admin'
import { tenantForRequest, TenantError } from '@/lib/tenant/context'
import { hostFromHeaders } from '@/lib/tenant/config'
import { verifyEmbedToken, type InboxScope } from '@/lib/embed/token'
import { resolveEmbedConversationId } from '@/lib/embed/resolve'
import { ensureAgent, EmbedAgentError } from '@/lib/embed/agents'
import { SendMessageError } from '@/lib/whatsapp/send-message'
import { TtlCache } from '@/lib/embed/ttl-cache'
import { EMBED_COOKIE, EMBED_SESSION, embedCookieAttributes, embedCookieValue } from '@/lib/embed/frame-cookies'

// Agents already set up in a tenant (key: schema:email:scope), and the chat
// for each phone (key: schema:account:phone). Every Supabase round trip here
// costs a few hundred ms, so repeat opens skip them for ten minutes.
const knownAgents = new TtlCache<{ userId: string; accountId: string; scope?: InboxScope }>(10 * 60 * 1000)
const knownChats = new TtlCache<string>(10 * 60 * 1000)
// A session that still has this long to live is reused instead of signing in again.
const MIN_SESSION_LEFT_MS = 10 * 60 * 1000

/**
 * GET /embed/start?token=<jwt>[&view=inbox|analytics]
 *
 * Entry point for the iframe in the admin app. Verifies the short-lived
 * token minted by the gateway, finds or creates that agent's own wacrm user
 * (see ensureAgent), signs them in and redirects to the inbox, or to the
 * chat for the requested phone number (on its own, or with view=inbox
 * selected in the inbox).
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
  let scope = claims.scope
  try {
    // An agent opens many chats in a row: after the first, skip the profile /
    // scope / login checks for a while. A changed scope is a different key.
    const agent = await knownAgents.getOrLoad(`${tenant.schema}:${claims.email}:${claims.scope}`, () =>
      ensureAgent(admin, claims, tenant),
    )
    accountId = agent.accountId
    // An owner or admin keeps full access whatever the token asks for.
    scope = agent.scope ?? claims.scope
  } catch (err) {
    if (err instanceof EmbedAgentError) {
      return new NextResponse(err.message, { status: err.status })
    }
    console.error('[embed/start] ensureAgent failed:', err)
    return new NextResponse('Could not prepare agent', { status: 500 })
  }

  // With a phone, resolve the conversation here (service role, no extra
  // browser round trip) so the chat page can load it straight away.
  // Without one, open the inbox. `view=inbox` (the admin app's expanded
  // view) opens that chat inside the inbox, next to the chat list. It only
  // picks the page: which chat opens still comes from the signed token.
  // `view=analytics` opens the account's analytics instead, and ignores any phone.
  const view = request.nextUrl.searchParams.get('view')
  const analytics = view === 'analytics'
  // `view=chat` without a phone opens an empty chat page: the admin app loads its chat frame
  // in the background that way and opens chats in it later with wacrm-embed:open.
  const inInbox = view === 'inbox' || (!claims.phone && view !== 'chat')
  const target = new URL(analytics ? '/embed/analytics' : inInbox ? '/embed/inbox' : '/embed/chat', request.nextUrl.origin)
  const phone = analytics ? undefined : claims.phone
  const resolveChat = async (): Promise<NextResponse | null> => {
    if (!phone) return null
    try {
      const conversationId = await knownChats.getOrLoad(`${tenant.schema}:${accountId}:${phone}`, () =>
        resolveEmbedConversationId(admin, accountId, phone, claims.contactName),
      )
      target.searchParams.set('c', conversationId)
      return null
    } catch (err) {
      const message = err instanceof SendMessageError ? err.message : 'Could not load chat'
      return new NextResponse(message, { status: err instanceof SendMessageError ? err.status : 500 })
    }
  }

  // Location is set once the chat is resolved; the sign-in writes its cookies onto this response.
  const response = new NextResponse(null, { status: 303, headers: { 'Cache-Control': 'no-store' } })
  // Cross-site framing needs SameSite=None, which browsers only accept with
  // Secure. Chrome treats http://localhost and http://*.localhost as secure,
  // and dev needs it: nanny.localhost framed from localhost:5173 is
  // cross-site, so a Lax cookie is never sent and the frame lands on /login.
  // Other plain-http hosts (and Safari on localhost) fall back to Lax.
  const cookieAttributes = embedCookieAttributes(
    hostFromHeaders((name) => request.headers.get(name)) ?? '',
    request.nextUrl.protocol,
  )

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      // The frame's own session, apart from the dashboard's (see frame-cookies.ts).
      // Partitioned (CHIPS) keeps the cookie working where plain
      // third-party cookies are being phased out.
      cookieOptions: { name: EMBED_SESSION, httpOnly: true, ...cookieAttributes },
      cookies: {
        getAll: () => request.cookies.getAll(),
        setAll: (cookies) => cookies.forEach(({ name, value, options }) => response.cookies.set(name, value, options)),
      },
    },
  )
  const signIn = async (): Promise<boolean> => {
    // The frame still holds a session for this agent and scope: no new sign-in needed.
    const { data } = await supabase.auth.getSession()
    if (data.session && sessionFits(data.session.access_token, claims.email, scope)) return true
    return oneAtATime(claims.email, async () => {
      const { data: link, error: linkError } = await admin.auth.admin.generateLink({
        type: 'magiclink',
        email: claims.email,
      })
      const tokenHash = link?.properties?.hashed_token
      if (linkError || !tokenHash) {
        console.error('[embed/start] generateLink failed:', linkError?.message)
        return false
      }
      const { error } = await supabase.auth.verifyOtp({
        token_hash: tokenHash,
        type: 'magiclink',
      })
      if (error) console.error('[embed/start] verifyOtp failed:', error.message)
      return !error
    })
  }

  // Finding the chat and signing in don't depend on each other.
  const [chatError, started] = await Promise.all([resolveChat(), signIn()])
  if (chatError) return chatError
  if (!started) return new NextResponse('Could not start session', { status: 500 })
  // Relative Location: the browser stays on the host it loaded, which is the
  // tenant's host. nextUrl.origin is the server's own host (localhost in dev,
  // whatever a proxy forwards in prod), which can be another tenant's host.
  response.headers.set('Location', `${target.pathname}${target.search}`)
  // Tells every later cookie write in this frame to keep the same attributes (see frame-cookies.ts).
  response.cookies.set(EMBED_COOKIE, embedCookieValue(cookieAttributes), { path: '/', maxAge: 400 * 24 * 60 * 60, ...cookieAttributes })
  return response
}

// Runs sign-ins for the same email one after another (this process only; both
// tenants are served by one process).
const signInQueue = new Map<string, Promise<unknown>>()
function oneAtATime<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (signInQueue.get(key) ?? Promise.resolve()).catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  signInQueue.set(key, tail)
  void tail.then(() => {
    if (signInQueue.get(key) === tail) signInQueue.delete(key)
  })
  return run
}

// Whether the frame's existing access token belongs to this agent, carries the
// scope the token asks for (the database rules read it from the JWT) and has
// time left. Read without verifying: it only decides whether to skip a fresh
// sign-in, and Supabase still verifies the token on every request.
function sessionFits(accessToken: string, email: string, scope: InboxScope): boolean {
  try {
    const payload = JSON.parse(Buffer.from(accessToken.split('.')[1] ?? '', 'base64url').toString('utf8')) as {
      email?: string
      exp?: number
      app_metadata?: { inbox_scope?: string }
    }
    return (
      payload.email?.toLowerCase() === email &&
      payload.app_metadata?.inbox_scope === scope &&
      (payload.exp ?? 0) * 1000 - Date.now() > MIN_SESSION_LEFT_MS
    )
  } catch {
    return false
  }
}
