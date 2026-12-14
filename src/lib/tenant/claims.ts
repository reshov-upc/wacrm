import { adminClientForSchema } from '@/lib/supabase/admin'
import { getTenants } from '@/lib/tenant/config'
import { currentTenant } from '@/lib/tenant/context'

/**
 * Is this WhatsApp phone_number_id already connected in a *different*
 * tenant's schema? Inside one schema a UNIQUE constraint enforces
 * "one number, one account"; across schemas nothing can, and the
 * webhook would then route the number to whichever tenant it finds
 * first. So the config route checks here before saving.
 */
export async function phoneClaimedInOtherTenant(
  phoneNumberId: string
): Promise<boolean> {
  const own = currentTenant().id
  for (const tenant of getTenants()) {
    if (tenant.id === own) continue
    const { data, error } = await adminClientForSchema(tenant.schema)
      .from('whatsapp_config')
      .select('id')
      .eq('phone_number_id', phoneNumberId)
      .limit(1)
    if (error) throw new Error(`tenant ${tenant.id} lookup failed: ${error.message}`)
    if (data && data.length > 0) return true
  }
  return false
}
