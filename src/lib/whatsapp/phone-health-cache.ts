import { TtlCache } from '@/lib/embed/ttl-cache'
import type { MetaPhoneHealth } from '@/lib/whatsapp/meta-api'

// Meta's phone-number health per phone number id, for /api/whatsapp/health.
// The Graph API call takes 1-6 s and every chat the admin app opens asks for
// the business number, often several at once, so keep it for as long as
// browsers may (the route's max-age) and share running lookups.
export const phoneHealthCache = new TtlCache<MetaPhoneHealth>(5 * 60 * 1000)
