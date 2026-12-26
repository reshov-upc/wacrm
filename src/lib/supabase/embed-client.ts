import { createClient, type Session } from '@supabase/supabase-js'
import { EMBED_SESSION } from '@/lib/embed/frame-cookies'

/**
 * The browser client of the /embed pages (the admin app's frames).
 *
 * It never sees the refresh token. It gets its access token from /api/embed/session, and where
 * supabase-js would renew the session it asks there again, so the server alone renews and stores it:
 * - iOS gives a framed page no access to cookies at all, only the server gets them, so the
 *   cookie-based client found no session there and showed an empty inbox.
 * - Two parties renewing one session can end up with an old copy of the refresh token, which
 *   Supabase refuses with refresh_token_already_used.
 */
const SESSION_URL = '/api/embed/session'
const MAX_RETRY_DELAY_MS = 8000
// supabase-js wants a refresh token to call its renewal; ours only stands in for the server's.
const HELD_BY_SERVER = 'held-by-server'

/**
 * The page would sit there with old or no chats, so it goes to /embed/expired, which asks the admin
 * app for a fresh signed link. Not for a failed connection: that is tried again.
 */
function sessionOver() {
  if (location.pathname !== '/embed/expired') location.replace('/embed/expired')
}

const loadSession = () => fetch(SESSION_URL, { cache: 'no-store', credentials: 'same-origin' })

async function toSession(response: Response): Promise<Session> {
  const session = (await response.json()) as Omit<Session, 'refresh_token' | 'expires_at'>
  return {
    ...session,
    refresh_token: HELD_BY_SERVER,
    expires_at: Math.floor(Date.now() / 1000) + session.expires_in,
  }
}

/** The first session, or null when there is none. Without a connection it keeps trying. */
async function firstSession(): Promise<string | null> {
  for (let delay = 500; ; delay = Math.min(delay * 2, MAX_RETRY_DELAY_MS)) {
    try {
      const response = await loadSession()
      if (response.ok) return JSON.stringify(await toSession(response))
      if (response.status < 500) {
        sessionOver()
        return null
      }
    } catch {
      // No connection.
    }
    await new Promise((resolve) => setTimeout(resolve, delay))
  }
}

/** Answers supabase-js's own renewal request from /api/embed/session; everything else goes through. */
const embedFetch: typeof fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input)
  if (!url.includes('/auth/v1/token?grant_type=refresh_token')) return fetch(input, init)
  const response = await loadSession()
  if (response.ok) return Response.json(await toSession(response))
  // supabase-js keeps the session and tries again.
  if (response.status >= 500) return new Response(null, { status: 503 })
  sessionOver()
  return Response.json({ code: 'session_not_found', message: 'The frame has no session' }, { status: 400 })
}

export function createEmbedClient(url: string, key: string, schema: string) {
  // This page's copy, in memory only.
  const kept = new Map<string, string>()
  let first: Promise<void> | undefined
  return createClient(url, key, {
    db: { schema },
    global: { fetch: embedFetch },
    auth: {
      storageKey: EMBED_SESSION,
      detectSessionInUrl: false,
      storage: {
        getItem: async (name) => {
          if (name === EMBED_SESSION) {
            first ??= firstSession().then((session) => {
              if (session) kept.set(name, session)
            })
            await first
          }
          return kept.get(name) ?? null
        },
        setItem: (name, value) => void kept.set(name, value),
        removeItem: (name) => void kept.delete(name),
      },
    },
  })
}
