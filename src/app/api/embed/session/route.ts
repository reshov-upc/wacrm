import { NextResponse } from 'next/server'
import { isAuthRetryableFetchError } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/server'
import { EMBED_SESSION_HEADER } from '@/lib/embed/frame-cookies'

/**
 * GET /api/embed/session
 *
 * The session of the frame that asks, for its Supabase client (see lib/supabase/embed-client.ts).
 * The refresh token stays here: the cookie is HttpOnly and only the server renews it. The
 * middleware has already renewed a token that is about to expire by the time this runs.
 * 401: the session is over, the frame needs a fresh link. 503: Supabase can't be reached, try again.
 */
export async function GET(request: Request) {
  const headers = { 'Cache-Control': 'no-store' }
  // Set by the middleware only for a call from an /embed page that has the frame's session.
  if (!request.headers.has(EMBED_SESSION_HEADER)) {
    return NextResponse.json({ error: 'No session' }, { status: 401, headers })
  }
  const supabase = await createClient()
  const {
    data: { session },
    error,
  } = await supabase.auth.getSession()
  if (!session) {
    const retry = !!error && isAuthRetryableFetchError(error)
    return NextResponse.json({ error: retry ? 'Try again' : 'No session' }, { status: retry ? 503 : 401, headers })
  }
  return NextResponse.json(
    {
      access_token: session.access_token,
      token_type: session.token_type,
      // Time left rather than a time of day, so a phone with a wrong clock gets it right.
      expires_in: Math.max(1, (session.expires_at ?? 0) - Math.floor(Date.now() / 1000)),
      user: session.user,
    },
    { headers },
  )
}
