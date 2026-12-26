import { createBrowserClient } from '@supabase/ssr'
import type { SupabaseClient } from '@supabase/supabase-js'

import { getBrowserSchema } from '@/lib/tenant/browser'
import { createEmbedClient } from '@/lib/supabase/embed-client'

// Singleton instance — one client shared across the whole browser session.
// Creating multiple clients causes auth-lock contention ("Lock was released
// because another request stole it") and intermittent fetch failures.
let browserClient: SupabaseClient | undefined

export function createClient() {
  if (browserClient) return browserClient

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
  const schema = getBrowserSchema()
  // The admin app's frames have their own session, which only the server holds.
  const client = (
    typeof document !== 'undefined' && location.pathname.startsWith('/embed/')
      ? createEmbedClient(url, key, schema)
      : createBrowserClient(url, key, { db: { schema } })
  ) as unknown as SupabaseClient

  // During SSR the layout's <meta> isn't readable and this client is
  // never used for queries, so don't pin it across requests there.
  if (typeof document === 'undefined') return client

  browserClient = client
  return browserClient
}
