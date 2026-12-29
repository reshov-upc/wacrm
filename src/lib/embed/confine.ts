type EmbedUserLike = { app_metadata?: Record<string, unknown> } | null

/** A login that may only use the embedded inbox (created by the gateway, or limited to its own chats). */
export function isEmbedOnlyUser(user: EmbedUserLike): boolean {
  const meta = user?.app_metadata
  return meta?.source === 'upc-gateway' || meta?.inbox_scope === 'assigned'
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
