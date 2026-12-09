import { NextResponse, type NextRequest } from 'next/server'
import { adminClientForSchema } from '@/lib/supabase/admin'
import { tenantForRequest } from '@/lib/tenant/context'
import { EMAIL_RE, MAX_TTL_SECONDS, verifyBodySignature } from '@/lib/embed/token'
import { EmbedAgentError, sharedAccountId } from '@/lib/embed/agents'
import { normalizePhone } from '@/lib/whatsapp/phone-utils'

const MAX_ITEMS = 500

/**
 * POST /api/embed/owners
 *
 * Called by the gateway whenever a ticket's demand agent changes, and by its
 * resync. Body: { exp, items: [{ phone, agentEmail, agentName?, agentPhone? }] }, agentEmail null
 * removes the owner (the chat goes back to "Unassigned"). The raw body is
 * signed with EMBED_SHARED_SECRET (hex HMAC-SHA256 in `x-embed-signature`).
 *
 * Idempotent: sending the same item twice changes nothing. Bad items are
 * skipped and counted so one bad phone never blocks a batch.
 */
export async function POST(request: NextRequest) {
  // The host picks the tenant, so each tenant's gateway key only reaches its own schema.
  const tenant = tenantForRequest(request)
  const raw = await request.text()
  if (!verifyBodySignature(raw, request.headers.get('x-embed-signature'), tenant.embedSecret)) {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }

  let body: { exp?: unknown; items?: unknown }
  try {
    body = JSON.parse(raw)
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }
  const now = Math.floor(Date.now() / 1000)
  if (typeof body.exp !== 'number' || body.exp <= now || body.exp > now + MAX_TTL_SECONDS) {
    return NextResponse.json({ error: 'Expired' }, { status: 401 })
  }
  if (!Array.isArray(body.items) || body.items.length > MAX_ITEMS) {
    return NextResponse.json({ error: `items must be an array of at most ${MAX_ITEMS}` }, { status: 400 })
  }

  const admin = adminClientForSchema(tenant.schema)
  let accountId: string
  try {
    accountId = await sharedAccountId(admin, tenant)
  } catch (err) {
    const status = err instanceof EmbedAgentError ? err.status : 500
    return NextResponse.json({ error: 'Embed is not configured' }, { status })
  }

  // Last item per phone wins (one upsert cannot touch the same row twice).
  const owners = new Map<string, { email: string | null; name: string | null; phone: string | null }>()
  let skipped = 0
  for (const item of body.items as { phone?: unknown; agentEmail?: unknown; agentName?: unknown; agentPhone?: unknown }[]) {
    const phone = typeof item?.phone === 'string' ? normalizePhone(item.phone) : ''
    const email = typeof item?.agentEmail === 'string' ? item.agentEmail.toLowerCase() : null
    // agentEmail must be an email, or an explicit null to remove the owner.
    const emailOk = item?.agentEmail === null || (email !== null && EMAIL_RE.test(email))
    if (!/^[1-9]\d{7,14}$/.test(phone) || !emailOk) {
      skipped++
      continue
    }
    // Optional display details for the admin's agent picker; anything odd is dropped, never an error.
    const name = typeof item?.agentName === 'string' ? item.agentName.trim().slice(0, 120) || null : null
    const agentPhone = typeof item?.agentPhone === 'string' ? item.agentPhone.replace(/\D/g, '').slice(0, 15) || null : null
    owners.set(phone, { email, name, phone: agentPhone })
  }

  const upserts = [...owners].filter(([, o]) => o.email).map(([phone, o]) => ({
    account_id: accountId,
    phone,
    agent_email: o.email,
    agent_name: o.name,
    agent_phone: o.phone,
    updated_at: new Date().toISOString(),
  }))
  const removals = [...owners].filter(([, o]) => !o.email).map(([phone]) => phone)

  if (upserts.length) {
    const { error } = await admin.from('phone_owner').upsert(upserts, { onConflict: 'account_id,phone' })
    if (error) {
      console.error('[embed/owners] upsert failed:', error.message)
      return NextResponse.json({ error: 'Could not save owners' }, { status: 500 })
    }
  }
  if (removals.length) {
    const { error } = await admin.from('phone_owner').delete().eq('account_id', accountId).in('phone', removals)
    if (error) {
      console.error('[embed/owners] delete failed:', error.message)
      return NextResponse.json({ error: 'Could not remove owners' }, { status: 500 })
    }
  }
  return NextResponse.json({ upserted: upserts.length, removed: removals.length, skipped })
}
