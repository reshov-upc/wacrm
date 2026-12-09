/**
 * Session cookies for wacrm inside the admin app's frame.
 *
 * /embed/start signs the agent in from inside a cross-site iframe, so it
 * writes the session cookies with SameSite=None; Secure; Partitioned (a
 * SameSite=Lax cookie is never sent to, or saved by, a cross-site frame).
 * Every later write of those cookies (the browser client renewing the token,
 * the middleware and route handlers refreshing it) must use the same
 * attributes: otherwise the browser rejects the write, the expired token stays,
 * and every request renews it again until Supabase rate-limits the sign-in.
 *
 * /embed/start also sets EMBED_COOKIE with the same attributes; wherever it is
 * present, the session was made by /embed/start and keeps these attributes.
 */
export const EMBED_COOKIE = 'wacrm-embed'

export interface EmbedCookieAttributes {
  sameSite: 'none' | 'lax'
  secure: boolean
  partitioned: boolean
}

/**
 * Browsers accept SameSite=None only with Secure, which needs https, or
 * localhost / *.localhost (which Chrome treats as secure). Other plain-http
 * hosts fall back to Lax, which works only outside a frame.
 */
export function embedCookieAttributes(hostname: string, protocol: string): EmbedCookieAttributes {
  const host = hostname.replace(/:\d+$/, '')
  const crossSiteOk = protocol === 'https:' || host === 'localhost' || host.endsWith('.localhost')
  return { sameSite: crossSiteOk ? 'none' : 'lax', secure: crossSiteOk, partitioned: crossSiteOk }
}
