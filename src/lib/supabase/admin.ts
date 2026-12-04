import { createClient, type SupabaseClient } from '@supabase/supabase-js'

import { currentTenant } from '@/lib/tenant/context'

// One lazy service-role client per Postgres schema. The schema is sent
// as Accept-Profile / Content-Profile on every request (PostgREST),
// so `from('contacts')` hits `<schema>.contacts`.
const clients = new Map<string, SupabaseClient>()

export function adminClientForSchema(schema: string): SupabaseClient {
  let client = clients.get(schema)
  if (!client) {
    client = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
      { db: { schema } }
    ) as unknown as SupabaseClient
    clients.set(schema, client)
  }
  return client
}

/** Service-role client for the tenant of the current async context. */
export function supabaseAdmin(): SupabaseClient {
  return adminClientForSchema(currentTenant().schema)
}
