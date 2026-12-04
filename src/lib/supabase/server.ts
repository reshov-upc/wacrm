import { createServerClient } from '@supabase/ssr'
import type { SupabaseClient } from '@supabase/supabase-js'
import { cookies, headers } from 'next/headers'

import { hostFromHeaders, tenantForHost } from '@/lib/tenant/config'
import { TenantError } from '@/lib/tenant/context'

export async function createClient(): Promise<SupabaseClient> {
  const cookieStore = await cookies()
  const headerStore = await headers()
  const tenant = tenantForHost(hostFromHeaders((n) => headerStore.get(n)))
  if (!tenant) throw new TenantError('Unknown host', 404)

  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      db: { schema: tenant.schema },
      cookies: {
        getAll() {
          return cookieStore.getAll()
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options)
            )
          } catch {
            // The `setAll` method was called from a Server Component.
            // This can be ignored if you have middleware refreshing sessions.
          }
        },
      },
    }
  ) as unknown as SupabaseClient
}
