import { afterEach, describe, expect, it } from 'vitest'

import { parseTenants, tenantForHost, getTenants } from './config'
import { currentTenant, runInTenant, TenantError, withTenant } from './context'

const TWO = JSON.stringify([
  { id: 'nanny', schema: 'nanny_wacrm', hosts: ['nanny.localhost', 'localhost'], default: true },
  { id: 'parents', schema: 'parents_wacrm', hosts: ['parents.localhost'] },
])

afterEach(() => {
  delete process.env.TENANTS
})

describe('parseTenants', () => {
  it('falls back to one implicit public tenant', () => {
    expect(parseTenants(undefined)).toEqual([
      { id: 'default', schema: 'public', hosts: [], default: true },
    ])
  })

  it('rejects unsafe schema names, duplicates and bad JSON', () => {
    expect(() => parseTenants('[{"id":"a","schema":"x; drop"}]')).toThrow(/schema/)
    expect(() =>
      parseTenants('[{"id":"a","schema":"s1"},{"id":"b","schema":"s1"}]')
    ).toThrow(/duplicate schema/)
    expect(() =>
      parseTenants('[{"id":"a","schema":"s1","hosts":["h"]},{"id":"b","schema":"s2","hosts":["H:3003"]}]')
    ).toThrow(/used twice/)
    expect(() => parseTenants('nope')).toThrow(/JSON/)
  })
})

describe('tenantForHost', () => {
  it('maps hosts (ignoring port and case) and falls back to the default', () => {
    process.env.TENANTS = TWO
    expect(tenantForHost('Parents.localhost:3003')?.schema).toBe('parents_wacrm')
    expect(tenantForHost('nanny.localhost')?.schema).toBe('nanny_wacrm')
    expect(tenantForHost('unknown.example.com')?.schema).toBe('nanny_wacrm')
  })

  it('returns null for unknown hosts when no default is set', () => {
    process.env.TENANTS = JSON.stringify([
      { id: 'a', schema: 'a_s', hosts: ['a.test'] },
      { id: 'b', schema: 'b_s', hosts: ['b.test'] },
    ])
    expect(tenantForHost('c.test')).toBeNull()
  })
})

describe('tenant context', () => {
  it('fails closed with several tenants and no context', () => {
    process.env.TENANTS = TWO
    expect(() => currentTenant()).toThrow(TenantError)
  })

  it('keeps tenants apart across concurrent async work', async () => {
    process.env.TENANTS = TWO
    const [nanny, parents] = getTenants()
    const seen: string[] = []
    await Promise.all([
      runInTenant(nanny, async () => {
        await new Promise((r) => setTimeout(r, 5))
        seen.push(currentTenant().schema)
      }),
      runInTenant(parents, async () => {
        seen.push(currentTenant().schema)
        await new Promise((r) => setTimeout(r, 1))
        seen.push(currentTenant().schema)
      }),
    ])
    expect(seen.sort()).toEqual(['nanny_wacrm', 'parents_wacrm', 'parents_wacrm'])
  })

  it('withTenant sets the tenant from the Host header', async () => {
    process.env.TENANTS = TWO
    const handler = withTenant(async () => Response.json({ schema: currentTenant().schema }))
    const res = await handler(new Request('http://x/', { headers: { host: 'parents.localhost:3003' } }))
    expect(await res.json()).toEqual({ schema: 'parents_wacrm' })
  })

  it('withTenant answers 404 for an unknown host without a default', async () => {
    process.env.TENANTS = JSON.stringify([
      { id: 'a', schema: 'a_s', hosts: ['a.test'] },
      { id: 'b', schema: 'b_s', hosts: ['b.test'] },
    ])
    const handler = withTenant(async () => Response.json({}))
    const res = await handler(new Request('http://x/', { headers: { host: 'c.test' } }))
    expect(res.status).toBe(404)
  })
})
