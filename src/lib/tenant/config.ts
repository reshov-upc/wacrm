// ============================================================
// Tenant config — which Postgres schema serves which hostname.
//
// One wacrm process can serve several "tenants" (e.g. nanny and
// parents), each with its own Postgres schema holding a full copy of
// the wacrm tables. The tenant is picked by the request's hostname
// (dashboard, API, embed) or by the WhatsApp phone_number_id (Meta
// webhook).
//
// Configured with the TENANTS env var (JSON array):
//
//   TENANTS='[
//     {"id":"nanny","schema":"nanny_wacrm","hosts":["nanny.localhost","localhost"],"default":true,
//      "embedSecret":"...","embedUser":"nanny-embed@example.com"},
//     {"id":"parents","schema":"parents_wacrm","hosts":["parents.localhost"],
//      "embedSecret":"...","embedUser":"parents-embed@example.com"}
//   ]'
//
// When TENANTS is unset, wacrm behaves exactly as before: one
// implicit tenant on the `public` schema.
//
// This file is dependency-free so middleware / the edge runtime can
// import it. Node-only pieces (AsyncLocalStorage) live in context.ts.
// ============================================================

export interface Tenant {
  id: string
  /** Postgres schema holding this tenant's wacrm tables. */
  schema: string
  /** Hostnames (no port) that select this tenant. */
  hosts: string[]
  /** Used for hosts nothing else matches. At most one tenant. */
  default?: boolean
  /** HS256 secret for the /embed/start token of this tenant. */
  embedSecret?: string
  /** Email of the wacrm user the embed signs in as, in this schema. */
  embedUser?: string
}

// Schema names end up in an HTTP header (Accept-Profile) and in SQL
// run by the migration script, so keep them to a strict whitelist.
const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/

const IMPLICIT_TENANT: Tenant = {
  id: 'default',
  schema: 'public',
  hosts: [],
  default: true,
}

let cache: { raw: string | undefined; tenants: Tenant[] } | null = null

export function parseTenants(raw: string | undefined): Tenant[] {
  if (!raw || !raw.trim()) return [IMPLICIT_TENANT]

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('TENANTS is not valid JSON')
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error('TENANTS must be a non-empty JSON array')
  }

  const ids = new Set<string>()
  const schemas = new Set<string>()
  const hosts = new Set<string>()
  let defaults = 0

  const tenants = parsed.map((item, i): Tenant => {
    const t = item as Partial<Tenant>
    if (!t || typeof t.id !== 'string' || !t.id) {
      throw new Error(`TENANTS[${i}].id is required`)
    }
    if (typeof t.schema !== 'string' || !SCHEMA_RE.test(t.schema)) {
      throw new Error(`TENANTS[${i}].schema must match ${SCHEMA_RE}`)
    }
    if (ids.has(t.id)) throw new Error(`TENANTS: duplicate id "${t.id}"`)
    if (schemas.has(t.schema)) {
      throw new Error(`TENANTS: duplicate schema "${t.schema}"`)
    }
    ids.add(t.id)
    schemas.add(t.schema)

    const tenantHosts = (Array.isArray(t.hosts) ? t.hosts : []).map((h) =>
      normalizeHost(String(h))
    )
    for (const h of tenantHosts) {
      if (hosts.has(h)) throw new Error(`TENANTS: host "${h}" used twice`)
      hosts.add(h)
    }
    if (t.default) defaults++

    return {
      id: t.id,
      schema: t.schema,
      hosts: tenantHosts,
      default: t.default === true,
      embedSecret: typeof t.embedSecret === 'string' ? t.embedSecret : undefined,
      embedUser: typeof t.embedUser === 'string' ? t.embedUser : undefined,
    }
  })

  if (defaults > 1) throw new Error('TENANTS: at most one tenant can be default')
  return tenants
}

export function getTenants(): Tenant[] {
  const raw = process.env.TENANTS
  if (!cache || cache.raw !== raw) {
    cache = { raw, tenants: parseTenants(raw) }
  }
  return cache.tenants
}

/** Lowercase, strip port and any trailing dot. */
export function normalizeHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, '')
    .replace(/\.$/, '')
}

export function tenantById(id: string): Tenant | null {
  return getTenants().find((t) => t.id === id) ?? null
}

/**
 * Tenant for a hostname. Unknown hosts fall back to the default
 * tenant, or null when none is flagged default (callers should then
 * refuse the request rather than guess a schema).
 */
export function tenantForHost(host: string | null | undefined): Tenant | null {
  const tenants = getTenants()
  if (host) {
    const h = normalizeHost(host)
    const hit = tenants.find((t) => t.hosts.includes(h))
    if (hit) return hit
  }
  if (tenants.length === 1) return tenants[0]
  return tenants.find((t) => t.default) ?? null
}

/** Prefer the proxy-forwarded host, then Host. */
export function hostFromHeaders(
  get: (name: string) => string | null | undefined
): string | null {
  const forwarded = get('x-forwarded-host')?.split(',')[0]?.trim()
  return forwarded || get('host') || null
}
