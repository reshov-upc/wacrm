import crypto from 'node:crypto'

/**
 * Short-lived token the admin app's backend (upc-gateway) mints so an agent
 * can open the embedded wacrm inbox without typing a wacrm password.
 *
 * Format: standard HS256 JWT signed with `EMBED_SHARED_SECRET`.
 * Claims: `email` (the agent, required), optional `name`, `scope`
 * ('all' sees every chat, 'assigned' only their own; anything else is
 * treated as 'assigned'), optional `phone` (digits, country code first,
 * opens that chat directly), `exp` (unix seconds, max MAX_TTL_SECONDS ahead).
 *
 * The secret is required: with no secret configured every token is
 * rejected (fail closed), same stance as the Meta webhook signature.
 */
export const MAX_TTL_SECONDS = 10 * 60

export type InboxScope = 'all' | 'assigned'

export interface EmbedClaims {
  email: string
  /** The agent's own name (for their profile), not the client's. */
  name?: string
  /** Name of the client being opened, used only when the contact does not exist yet. */
  contactName?: string
  scope: InboxScope
  phone?: string
  /** Tenant id the gateway minted this for; must match the host's tenant. */
  tenant?: string
  exp: number
}

function b64urlDecode(input: string): Buffer {
  return Buffer.from(input.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
}

function sameBytes(given: Buffer, expected: Buffer): boolean {
  return given.length === expected.length && crypto.timingSafeEqual(given, expected)
}

export function verifyEmbedToken(
  token: string | null | undefined,
  now: number = Math.floor(Date.now() / 1000),
  secretOverride?: string,
): EmbedClaims | null {
  const secret = secretOverride || process.env.EMBED_SHARED_SECRET
  if (!secret || !token) return null

  const parts = token.split('.')
  if (parts.length !== 3) return null
  const [header, payload, signature] = parts

  try {
    const head = JSON.parse(b64urlDecode(header).toString('utf8'))
    if (head?.alg !== 'HS256') return null

    const expected = crypto
      .createHmac('sha256', secret)
      .update(`${header}.${payload}`)
      .digest()
    if (!sameBytes(b64urlDecode(signature), expected)) return null

    const claims = JSON.parse(b64urlDecode(payload).toString('utf8'))
    if (typeof claims.exp !== 'number' || claims.exp <= now) return null
    if (claims.exp > now + MAX_TTL_SECONDS) return null
    if (typeof claims.email !== 'string' || !EMAIL_RE.test(claims.email)) return null
    if (claims.phone !== undefined && (typeof claims.phone !== 'string' || !/^\+?\d{8,15}$/.test(claims.phone))) {
      return null
    }
    return {
      email: claims.email.toLowerCase(),
      name: typeof claims.name === 'string' ? claims.name.slice(0, 120) : undefined,
      contactName: typeof claims.contactName === 'string' ? claims.contactName.slice(0, 120) : undefined,
      // Fail safe: only an explicit 'all' widens access.
      scope: claims.scope === 'all' ? 'all' : 'assigned',
      phone: claims.phone?.replace(/^\+/, ''),
      tenant: typeof claims.tenant === 'string' ? claims.tenant : undefined,
      exp: claims.exp,
    }
  } catch {
    return null
  }
}

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * Checks `signature` (hex HMAC-SHA256 of the raw request body) from the
 * gateway. Used by POST /api/embed/owners, whose body is too big for a token.
 */
export function verifyBodySignature(
  rawBody: string,
  signature: string | null,
  secretOverride?: string,
): boolean {
  const secret = secretOverride || process.env.EMBED_SHARED_SECRET
  if (!secret || !signature || !/^[0-9a-f]{64}$/.test(signature)) return false
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest()
  return sameBytes(Buffer.from(signature, 'hex'), expected)
}
