// Service-role client for this feature's engine / routes. Delegates to
// the shared per-schema factory so the schema follows the current
// tenant (see src/lib/tenant/context.ts).
export { supabaseAdmin } from '@/lib/supabase/admin'
