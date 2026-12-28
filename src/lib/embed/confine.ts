type EmbedUserLike = { email?: string; app_metadata?: Record<string, unknown> } | null

/**
 * Real dashboard users who also open the embedded inbox. Opening it as an agent
 * stamps `inbox_scope: 'assigned'` on their login, which would lock them out of
 * their own dashboard. Comma-separated emails in DASHBOARD_USER_EMAILS; their
 * account role still decides what they can do.
 */
function isDashboardUser(email: string | undefined): boolean {
  if (!email) return false
  return (process.env.DASHBOARD_USER_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
    .includes(email.toLowerCase())
}

/** A login that may only use the embedded inbox (created by the gateway, or limited to its own chats). */
export function isEmbedOnlyUser(user: EmbedUserLike): boolean {
  const meta = user?.app_metadata
  // An account the gateway created is an agent's, whatever the list says.
  if (meta?.source === 'upc-gateway') return true
  return meta?.inbox_scope === 'assigned' && !isDashboardUser(user?.email)
}

// The APIs the embedded inbox calls: sending, reactions, media, templates and the
// number's health, quick replies, AI draft / auto-reply for the thread, and owners.
// Everything else (account, members, API keys, automations, flows, contacts, v1,
// broadcasts, WhatsApp connection settings) is closed to embed-only logins.
const EMBED_API_PREFIXES = [
  '/api/whatsapp/',
  '/api/quick-replies',
  '/api/ai/autoreply',
  '/api/ai/draft',
  '/api/embed/',
]
const EMBED_API_DENIED = ['/api/whatsapp/config', '/api/whatsapp/broadcast']

export function isEmbedApiPath(path: string): boolean {
  if (EMBED_API_DENIED.some((p) => path === p || path.startsWith(p + '/'))) return false
  return EMBED_API_PREFIXES.some((p) => path.startsWith(p))
}
