// ============================================================
// Tenant context (Node runtime).
//
// Service-role code paths (webhook, automations, flows, AI) call
// `supabaseAdmin()` synchronously and have no request to read a host
// from. They get their schema from this AsyncLocalStorage instead:
// every entry point wraps its work in `runInTenant(...)`.
//
// Fail-closed: with several tenants configured and no context set,
// `currentTenant()` throws instead of guessing, so a forgotten wrapper
// shows up as an error, never as a write into the wrong schema.
// ============================================================

import { AsyncLocalStorage } from 'node:async_hooks'

import {
  getTenants,
  hostFromHeaders,
  tenantForHost,
  type Tenant,
} from '@/lib/tenant/config'

const store = new AsyncLocalStorage<Tenant>()

export class TenantError extends Error {
  status: number
  constructor(message: string, status = 400) {
    super(message)
    this.name = 'TenantError'
    this.status = status
  }
}

export function runInTenant<T>(tenant: Tenant, fn: () => T): T {
  return store.run(tenant, fn)
}

/** The tenant of the current async context, or null if none is set. */
export function peekTenant(): Tenant | null {
  return store.getStore() ?? null
}

/**
 * The tenant of the current async context. A single-tenant deployment
 * needs no wrapper; with several, a missing context is a bug.
 */
export function currentTenant(): Tenant {
  const set = store.getStore()
  if (set) return set
  const tenants = getTenants()
  if (tenants.length === 1) return tenants[0]
  throw new TenantError(
    'No tenant in context: wrap this code path in runInTenant()',
    500
  )
}

/** Tenant for an incoming Request, from its Host / X-Forwarded-Host. */
export function tenantForRequest(request: Request): Tenant {
  const tenant = tenantForHost(
    hostFromHeaders((name) => request.headers.get(name))
  )
  if (!tenant) throw new TenantError('Unknown host', 404)
  return tenant
}

/**
 * Wrap a route handler so everything it does (including `after()`
 * callbacks and engines that call `supabaseAdmin()`) runs in the
 * request host's tenant. Unknown hosts get a 404 JSON error.
 */
export function withTenant<R extends Request, A extends unknown[]>(
  handler: (request: R, ...args: A) => Promise<Response> | Response
): (request: R, ...args: A) => Promise<Response> {
  return async (request, ...args) => {
    let tenant: Tenant
    try {
      tenant = tenantForRequest(request)
    } catch (err) {
      if (err instanceof TenantError) {
        return Response.json({ error: err.message }, { status: err.status })
      }
      throw err
    }
    return runInTenant(tenant, () => handler(request, ...args))
  }
}

/** Run `fn` once per configured tenant (cron-style jobs). */
export async function forEachTenant(
  fn: (tenant: Tenant) => Promise<void>
): Promise<void> {
  for (const tenant of getTenants()) {
    await runInTenant(tenant, () => fn(tenant))
  }
}
