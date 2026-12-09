import { createBrowserClient } from '@supabase/ssr'
import type { SupabaseClient } from '@supabase/supabase-js'

import { getBrowserSchema } from '@/lib/tenant/browser'
import { EMBED_COOKIE, embedCookieAttributes } from '@/lib/embed/frame-cookies'

// Singleton instance — one client shared across the whole browser session.
// Creating multiple clients causes auth-lock contention ("Lock was released
// because another request stole it") and intermittent fetch failures.
let browserClient: SupabaseClient | undefined

export function createClient() {
  if (browserClient) return browserClient

  const client = createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      db: { schema: getBrowserSchema() },
      // Inside the admin app's frame the session was written by /embed/start with
      // cross-site attributes; a renewed token must be written the same way or the
      // browser rejects it (see frame-cookies.ts).
      ...(typeof document !== 'undefined' && document.cookie.split('; ').some((c) => c.startsWith(`${EMBED_COOKIE}=`))
        ? { cookieOptions: embedCookieAttributes(location.hostname, location.protocol) }
        : {}),
    }
  ) as unknown as SupabaseClient

  // During SSR the layout's <meta> isn't readable and this client is
  // never used for queries, so don't pin it across requests there.
  if (typeof document === 'undefined') return client

  browserClient = client
  return browserClient
}
