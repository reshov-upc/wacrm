import { NextResponse, type NextRequest } from 'next/server'
import { adminClientForSchema } from '@/lib/supabase/admin'
import { tenantForRequest } from '@/lib/tenant/context'
import { EMAIL_RE, MAX_TTL_SECONDS, verifyBodySignature } from '@/lib/embed/token'
import { EmbedAgentError, sharedAccountId } from '@/lib/embed/agents'
import { normalizePhone } from '@/lib/whatsapp/phone-utils'

const PAGE = 1000

/**
 * POST /api/embed/unread
 *
 * Called by the gateway for the admin app's WhatsApp badge. Body: { exp, email }.
 * Returns the agent's unread total over the chats they own (phone_owner), the
 * same chats as their "My chats" tab: { unreadMessages, unreadChats }. Signed
 * like /api/embed/owners (hex HMAC-SHA256 of the raw body in `x-embed-signature`).
 */
export async function POST(request: NextRequest) {
  // The host picks the tenant, so each tenant's gateway key only reaches its own schema.
  const tenant = tenantForRequest(request)
  const raw = await request.text()
  if (!verifyBodySignature(raw, request.headers.get('x-embed-signature'), tenant.embedSecret)) {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }

  let body: { exp?: unknown; email?: unknown }
  try {
    body = JSON.parse(raw)
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }
  const now = Math.floor(Date.now() / 1000)
  if (typeof body.exp !== 'number' || body.exp <= now || body.exp > now + MAX_TTL_SECONDS) {
    return NextResponse.json({ error: 'Expired' }, { status: 401 })
  }
  const email = typeof body.email === 'string' ? body.email.toLowerCase() : ''
  if (!EMAIL_RE.test(email)) {
    return NextResponse.json({ error: 'email is required' }, { status: 400 })
  }

  const admin = adminClientForSchema(tenant.schema)
  let accountId: string
  try {
    accountId = await sharedAccountId(admin, tenant)
  } catch (err) {
    const status = err instanceof EmbedAgentError ? err.status : 500
    return NextResponse.json({ error: 'Embed is not configured' }, { status })
  }

  // Unread chats are few, owned phones can be many: read both and match here,
  // on the same normalized phone the inbox uses for "My chats".
  const owned = new Set<string>()
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await admin
      .from('phone_owner')
      .select('phone')
      .eq('account_id', accountId)
      .eq('agent_email', email)
      .order('phone')
      .range(from, from + PAGE - 1)
    if (error) return NextResponse.json({ error: 'Could not read owners' }, { status: 500 })
    data.forEach((row) => owned.add(row.phone))
    if (data.length < PAGE) break
  }
  if (!owned.size) return NextResponse.json({ unreadMessages: 0, unreadChats: 0 })

  let unreadMessages = 0
  let unreadChats = 0
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await admin
      .from('conversations')
      .select('id, unread_count, contact:contacts(phone)')
      .eq('account_id', accountId)
      .gt('unread_count', 0)
      .order('id')
      .range(from, from + PAGE - 1)
    if (error) return NextResponse.json({ error: 'Could not read chats' }, { status: 500 })
    for (const row of data) {
      // A to-one embed; the generated types call it a list.
      const contact = Array.isArray(row.contact) ? row.contact[0] : row.contact
      if (!owned.has(normalizePhone(contact?.phone ?? ''))) continue
      unreadMessages += row.unread_count
      unreadChats++
    }
    if (data.length < PAGE) break
  }

  return NextResponse.json({ unreadMessages, unreadChats })
}
