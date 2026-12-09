// Rewrites a wacrm migration so it installs into a tenant schema
// (e.g. nanny_wacrm) instead of `public`. Pure string work — no DB —
// so it can be unit-tested (scripts/tenant-sql.test.mjs).

export const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/

export function assertTenantSchema(schema) {
  if (!SCHEMA_RE.test(schema)) {
    throw new Error(`invalid schema name: ${schema}`)
  }
  if (schema === 'public' || schema === 'auth' || schema === 'storage') {
    throw new Error(`refusing to use reserved schema: ${schema}`)
  }
}

/**
 * @param {string} sql        migration source
 * @param {string} schema     target tenant schema
 * @param {string} extSchema  schema that holds extension types (vector)
 */
export function transformMigration(sql, schema, extSchema = 'extensions') {
  assertTenantSchema(schema)
  let out = sql

  // The signup trigger lives on auth.users, which every tenant shares.
  // Dropping or re-creating it here would break the schema that owns
  // it (public / the first tenant), so tenant installs never touch it.
  // Tenant users are created by scripts/tenant-create-user.mjs instead.
  out = out.replace(
    /DROP\s+TRIGGER\s+IF\s+EXISTS\s+on_auth_user_created\s+ON\s+auth\.users\s*;/gi,
    '-- tenant: skipped (auth.users trigger is shared across tenants)'
  )
  out = out.replace(
    /CREATE\s+TRIGGER\s+on_auth_user_created[\s\S]*?;/gi,
    '-- tenant: skipped (auth.users trigger is shared across tenants)'
  )

  // Backfills that read every auth.users row would create an account
  // in this schema for each existing login. A fresh tenant starts empty.
  out = out.replace(
    /FROM\s+auth\.users\s+(\w+)/gi,
    'FROM (SELECT * FROM auth.users WHERE false) $1'
  )

  // storage.objects is shared, so policy names must not collide with
  // the ones public already created. Tenant copies get a suffix; they
  // bind to this schema's helper functions (is_account_member, ...)
  // because the session search_path puts the tenant schema first.
  out = out.replace(
    /(CREATE|DROP|ALTER)\s+POLICY\s+(IF\s+EXISTS\s+)?"([^"]+)"\s+ON\s+storage\.objects/gi,
    (_m, verb, ifExists, name) =>
      `${verb} POLICY ${ifExists ?? ''}"${name} [${schema}]" ON storage.objects`
  )

  out = out.replace(
    /SET\s+search_path\s*=\s*public\b/gi,
    `SET search_path = ${schema}, ${extSchema}`
  )
  out = out.replace(/\bpublic\./g, `${schema}.`)

  return out
}

/** Realtime tables a migration adds to the supabase_realtime publication. */
export function realtimeTables(sql) {
  const found = new Set()
  for (const m of sql.matchAll(/ALTER\s+PUBLICATION\s+supabase_realtime\s+ADD\s+TABLE\s+(?:public\.)?(\w+)/gi)) {
    found.add(m[1])
  }
  return [...found]
}

/** auth.users references left after the transform that are not FKs. */
export function strayAuthUsersReads(sql) {
  return sql
    .split('\n')
    .filter((l) => /auth\.users/i.test(l))
    .filter((l) => !/REFERENCES\s+auth\.users/i.test(l))
    .filter((l) => !l.trim().startsWith('--'))
    .filter((l) => !/SELECT \* FROM auth\.users WHERE false/i.test(l))
}
