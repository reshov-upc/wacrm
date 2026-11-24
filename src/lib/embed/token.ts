import crypto from 'node:crypto'

/**
 * Short-lived token the admin app's backend (upc-gateway) mints so an admin
 * can open the embedded chat panel without typing a wacrm password.
 *
 * Format: standard HS256 JWT signed with `EMBED_SHARED_SECRET`.
 * Claims: `phone` (nanny/client number, digits, country code first),
 * optional `name`, `exp` (unix seconds, max MAX_TTL_SECONDS ahead).
 *
 * The secret is required: with no secret configured every token is
 * rejected (fail closed), same stance as the Meta webhook signature.
 */
export const MAX_TTL_SECONDS = 10 * 60

export interface EmbedClaims {
  phone: string
  name?: string
  exp: number
}

function b64urlDecode(input: string): Buffer {
  return Buffer.from(input.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
}

export function verifyEmbedToken(
  token: string | null | undefined,
  now: number = Math.floor(Date.now() / 1000),
): EmbedClaims | null {
  const secret = process.env.EMBED_SHARED_SECRET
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
    const given = b64urlDecode(signature)
    if (given.length !== expected.length) return null
    if (!crypto.timingSafeEqual(given, expected)) return null

    const claims = JSON.parse(b64urlDecode(payload).toString('utf8'))
    if (typeof claims.exp !== 'number' || claims.exp <= now) return null
    if (claims.exp > now + MAX_TTL_SECONDS) return null
    if (typeof claims.phone !== 'string' || !/^\+?\d{8,15}$/.test(claims.phone)) {
      return null
    }
    return {
      phone: claims.phone.replace(/^\+/, ''),
      name: typeof claims.name === 'string' ? claims.name.slice(0, 120) : undefined,
      exp: claims.exp,
    }
  } catch {
    return null
  }
}
