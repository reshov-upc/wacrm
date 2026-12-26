/**
 * Session cookies for wacrm inside the admin app's frame.
 *
 * /embed/start signs the agent in from inside a cross-site iframe, so it
 * writes the session cookies with SameSite=None; Secure; Partitioned (a
 * SameSite=Lax cookie is never sent to, or saved by, a cross-site frame).
 * Every later write of those cookies (the middleware and route handlers
 * renewing the token) must use the same attributes: otherwise the browser rejects the write, the expired token stays,
 * and every request renews it again until Supabase rate-limits the sign-in.
 *
 * /embed/start also sets EMBED_COOKIE with the same attributes. Its value says
 * which ones it chose, so every later write follows that choice.
 *
 * The frame's session has its own cookie name (EMBED_SESSION), apart from the
 * dashboard's, and only the server reads and writes it (HttpOnly; the pages get
 * their access token from /api/embed/session, see lib/supabase/embed-client.ts).
 * A partitioned and a plain cookie of the same name are two cookies: when the
 * admin app is on the same site as wacrm, a frame sees both. The page used to
 * read one and the server the other, so an old refresh token was sent until
 * Supabase answered refresh_token_already_used and the inbox stayed empty.
 */
export const EMBED_COOKIE = 'wacrm-embed'
export const EMBED_SESSION = 'wacrm-embed-session'
/** Request header the middleware sets for route handlers: this request uses the frame's session. */
export const EMBED_SESSION_HEADER = 'x-wacrm-embed-session'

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

/** The EMBED_COOKIE value for these attributes. */
export const embedCookieValue = (attributes: EmbedCookieAttributes) => (attributes.partitioned ? 'cross-site' : 'lax')

/**
 * Supabase cookieOptions for the frame's session: its own name, and the
 * attributes /embed/start chose (`marker`, the EMBED_COOKIE value). Without a
 * marker they are worked out from the host.
 */
export function embedSessionOptions(marker: string | undefined, hostname: string, protocol: string) {
  const attributes: EmbedCookieAttributes =
    marker === 'cross-site'
      ? { sameSite: 'none', secure: true, partitioned: true }
      : marker === 'lax'
        ? { sameSite: 'lax', secure: false, partitioned: false }
        : embedCookieAttributes(hostname, protocol)
  return { name: EMBED_SESSION, httpOnly: true, ...attributes }
}

/** Whether a cookie belongs to the dashboard's session (Supabase's default name, whole or in chunks). */
export const isDashboardSessionCookie = (name: string) => /^sb-.+-auth-token(\.\d+)?$/.test(name)

/**
 * Which session a request uses. Pages: /embed/* the frame's, the rest the
 * dashboard's. An API call belongs to the page that made it (Referer). iOS cuts
 * the Referer of a framed page down to the origin; then having the frame's
 * session decides, as a dashboard tab only has it when the admin app is on the
 * same site, and browsers send the whole Referer there.
 */
export function usesEmbedSession(path: string, referer: string | null, cookieNames: string[]): boolean {
  if (!path.startsWith('/api/')) return path.startsWith('/embed/')
  if (!cookieNames.some((name) => name.startsWith(EMBED_SESSION))) return false
  const page = referer && URL.canParse(referer) ? new URL(referer).pathname : '/'
  return page === '/' || page.startsWith('/embed/')
}
