import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'
import { isEmbedApiPath, isEmbedOnlyUser } from '@/lib/embed/confine'
import {
  EMBED_COOKIE,
  EMBED_SESSION_HEADER,
  embedSessionOptions,
  isDashboardSessionCookie,
  usesEmbedSession,
} from '@/lib/embed/frame-cookies'
import { hostFromHeaders } from '@/lib/tenant/config'

export async function middleware(request: NextRequest) {
  const path = request.nextUrl.pathname
  // From the header, as `request.cookies` keeps only one cookie per name.
  const dashboardCookies = (request.headers.get('cookie') ?? '')
    .split('; ')
    .map((cookie) => cookie.split('=')[0])
    .filter(isDashboardSessionCookie)
  const names = new Set(dashboardCookies)
  const response = await handle(request)
  // Frames used to keep their session under the dashboard's cookie name, partitioned. A copy left
  // behind hides the dashboard's own session (see frame-cookies.ts) and, with the other two, can
  // make the Cookie header too long for a proxy. Dashboard pages drop it, and so does a frame that
  // has both. Appended last: setting a cookie through `response.cookies` keeps only one per name.
  const leftBehind = path.startsWith('/embed/') ? dashboardCookies.length > names.size : !path.startsWith('/api/')
  if (request.cookies.has(EMBED_COOKIE) && leftBehind) {
    names.forEach((name) =>
      response.headers.append('set-cookie', `${name}=; Path=/; Max-Age=0; Secure; SameSite=None; Partitioned`)
    )
  }
  return response
}

async function handle(request: NextRequest) {
  // The admin app's frame and the dashboard have separate sessions; route handlers read the choice from the header.
  const embedSession = usesEmbedSession(
    request.nextUrl.pathname,
    request.headers.get('referer'),
    request.cookies.getAll().map(({ name }) => name)
  )
  if (embedSession) request.headers.set(EMBED_SESSION_HEADER, '1')
  else request.headers.delete(EMBED_SESSION_HEADER)

  let supabaseResponse = NextResponse.next({ request })

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookieOptions: embedSession
        ? embedSessionOptions(
            request.cookies.get(EMBED_COOKIE)?.value,
            hostFromHeaders((name) => request.headers.get(name)) ?? '',
            request.nextUrl.protocol
          )
        : undefined,
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value))
          supabaseResponse = NextResponse.next({ request })
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          )
        },
      },
    }
  )

  // getClaims() verifies the access token locally against the project's
  // cached signing keys instead of asking Supabase Auth on every request,
  // as getUser() did (a round trip in front of every page and API call).
  // A project still on a symmetric (HS256) secret falls back to that same
  // round trip. Only the id and app_metadata are read below, and both are
  // in the token.
  const { data: claimsData } = await supabase.auth.getClaims()
  const claims = claimsData?.claims
  const user = claims?.sub
    ? {
        id: claims.sub,
        email: typeof claims.email === 'string' ? claims.email : undefined,
        app_metadata: claims.app_metadata as Record<string, unknown> | undefined,
      }
    : null

  // getClaims(), like getUser() before it, transparently refreshes an expired access token, which
  // ROTATES the refresh token and writes the new cookies onto
  // `supabaseResponse` via setAll() above. Any response we return in
  // place of `supabaseResponse` (every redirect / JSON branch below)
  // is a fresh object that does NOT carry those Set-Cookie headers, so
  // the rotated token never reaches the browser. The next request then
  // replays the old, now-consumed refresh token, the refresh fails, and
  // the session wedges — the user gets a broken reload after idling and
  // can only recover by manually clearing cookies (issue #288). Copy the
  // refreshed cookies onto whatever response we hand back to fix that.
  const withRefreshedCookies = <T extends NextResponse>(response: T): T => {
    supabaseResponse.cookies.getAll().forEach((cookie) => {
      response.cookies.set(cookie)
    })
    return response
  }

  // Agents created by the gateway (app_metadata.source, set server-side and never
  // changed) belong to the embedded inbox only, whatever their chat scope: an agent
  // who may see every chat still must not reach the CRM dashboard. A person-wide
  // scope claim in the token is unreliable (one login serves both tenants and the
  // last sign-in wins), so the marker decides; 'assigned' stays as a second signal.
  const path = request.nextUrl.pathname
  if (isEmbedOnlyUser(user)) {
    if (path.startsWith('/api/')) {
      if (!isEmbedApiPath(path)) {
        return withRefreshedCookies(NextResponse.json({ error: 'Forbidden' }, { status: 403 }))
      }
    } else if (!['/embed/', '/auth/', '/login'].some((p) => path.startsWith(p))) {
      // /login is left open: with only a dashboard session, /embed/inbox sends them there, and
      // redirecting again would never end.
      const url = request.nextUrl.clone()
      url.pathname = '/embed/inbox'
      url.search = ''
      return withRefreshedCookies(NextResponse.redirect(url))
    }
  }

  // Auth pages - redirect to dashboard if already logged in.
  // Exception: when an invite token is in the query string we
  // send the already-signed-in user to /join/<token> instead so
  // they can accept the invitation in one click. Without this,
  // a forwarded invite link to someone who's already signed in
  // would silently drop them on /dashboard.
  if (user && !isEmbedOnlyUser(user) && (
    request.nextUrl.pathname === '/login' ||
    request.nextUrl.pathname === '/signup' ||
    request.nextUrl.pathname === '/forgot-password'
  )) {
    const url = request.nextUrl.clone()
    const inviteToken = request.nextUrl.searchParams.get('invite')
    if (
      inviteToken &&
      (request.nextUrl.pathname === '/login' ||
        request.nextUrl.pathname === '/signup')
    ) {
      url.pathname = `/join/${encodeURIComponent(inviteToken)}`
      url.search = ''
    } else {
      url.pathname = '/dashboard'
      url.search = ''
    }
    return withRefreshedCookies(NextResponse.redirect(url))
  }

  // Protected pages - redirect to login if not authenticated
  // Every top-level route under src/app/(dashboard)/ belongs here —
  // middleware.test.ts reads that directory and fails on a missing one.
  const protectedPaths = ['/dashboard', '/inbox', '/contacts', '/pipelines', '/broadcasts', '/automations', '/flows', '/agents', '/notifications', '/settings', '/embed/chat', '/embed/inbox', '/embed/analytics']
  if (!user && protectedPaths.some(path => request.nextUrl.pathname.startsWith(path))) {
    const url = request.nextUrl.clone()
    // A frame in the admin app has no password to type: its session came from /embed/start
    // (EMBED_COOKIE marks that) and died (a refresh token used up elsewhere). /embed/expired
    // tells the admin app to load the frame again with a fresh link, instead of leaving the
    // agent on a login page they cannot use.
    url.pathname = request.cookies.has(EMBED_COOKIE) && path.startsWith('/embed/') ? '/embed/expired' : '/login'
    url.search = ''
    return withRefreshedCookies(NextResponse.redirect(url))
  }

  // API routes that need auth (not webhooks)
  if (!user && request.nextUrl.pathname.startsWith('/api/whatsapp/') &&
      !request.nextUrl.pathname.includes('/webhook')) {
    return withRefreshedCookies(
      NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    )
  }

  return supabaseResponse
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
}
