#!/usr/bin/env node
// Copy wacrm data from `public` into a tenant schema.
//
//   DATABASE_URL=... node scripts/tenant-copy-from-public.mjs <schema> [--account <uuid>] [--apply]
//
// Without --account the whole of `public` is copied (single-tenant move).
// With --account only that account's rows are copied: tables carrying
// account_id are filtered directly, child tables (messages, pipeline_stages,
// ...) follow their foreign keys back to a table that does. Use it when
// `public` holds several accounts that belong in different schemas.
//
// Run scripts/tenant-migrate.mjs first so the target tables exist.
// `public` is only READ, never changed, so this is safe to re-run and easy
// to roll back (point wacrm back at public). The copy refuses to run into a
// schema that already contains rows. Default is a dry run; add --apply.

import pg from 'pg'
import { assertTenantSchema } from './tenant-sql.mjs'

const args = process.argv.slice(2)
const schema = args[0]
const apply = args.includes('--apply')
const accIdx = args.indexOf('--account')
const account = accIdx >= 0 ? args[accIdx + 1] : null
if (!schema || schema.startsWith('--')) {
  console.error('usage: node scripts/tenant-copy-from-public.mjs <schema> [--account <uuid>] [--apply]')
  process.exit(2)
}
assertTenantSchema(schema)
if (account && !/^[0-9a-f-]{36}$/i.test(account)) {
  console.error('--account must be a uuid')
  process.exit(2)
}
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is required')
  process.exit(2)
}

const q = (i) => `"${i.replace(/"/g, '""')}"`
const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
await client.connect()

try {
  // Tables that exist in BOTH schemas (the tenant schema is a copy of public).
  const { rows } = await client.query(
    `select t.table_name
       from information_schema.tables t
       join information_schema.tables p
         on p.table_name = t.table_name and p.table_schema = 'public' and p.table_type = 'BASE TABLE'
      where t.table_schema = $1 and t.table_type = 'BASE TABLE'
        and t.table_name <> '_tenant_migrations'
      order by t.table_name`,
    [schema]
  )
  const tables = rows.map((r) => r.table_name)

  // Per-table "which rows belong to --account" predicate.
  const colsOf = new Map()
  for (const r of (await client.query(
    `select table_name, column_name from information_schema.columns where table_schema = 'public'`
  )).rows) {
    if (!colsOf.has(r.table_name)) colsOf.set(r.table_name, new Set())
    colsOf.get(r.table_name).add(r.column_name)
  }
  const fks = new Map()
  for (const r of (await client.query(
    `select c.conrelid::regclass::text child, a.attname child_col, c.confrelid::regclass::text parent, pa.attname parent_col
       from pg_constraint c
       join pg_class cl on cl.oid = c.conrelid
       join pg_namespace n on n.oid = cl.relnamespace and n.nspname = 'public'
       join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
       join pg_attribute pa on pa.attrelid = c.confrelid and pa.attnum = c.confkey[1]
      where c.contype = 'f' and array_length(c.conkey, 1) = 1`
  )).rows) {
    if (!fks.has(r.child)) fks.set(r.child, [])
    fks.get(r.child).push(r)
  }
  const filterFor = (table, alias, depth = 0) => {
    if (table === 'accounts') return `${alias}.id = $1`
    if (colsOf.get(table)?.has('account_id')) return `${alias}.account_id = $1`
    if (depth >= 4) return null
    for (const fk of fks.get(table) ?? []) {
      if (fk.parent.includes('.') || !colsOf.has(fk.parent)) continue // auth.users etc.
      const pa = `${alias}p`
      const sub = filterFor(fk.parent, pa, depth + 1)
      if (sub) return `${alias}.${q(fk.child_col)} in (select ${pa}.${q(fk.parent_col)} from public.${q(fk.parent)} ${pa} where ${sub})`
    }
    return null
  }
  const params = account ? [account] : []

  let existing = 0
  const plan = []
  const unresolved = []
  for (const t of tables) {
    let where = ''
    if (account) {
      const f = filterFor(t, 't')
      if (!f) {
        const n = Number((await client.query(`select count(*) from public.${q(t)}`)).rows[0].count)
        if (n) unresolved.push({ table: t, rows: n })
        plan.push({ table: t, where: null, public: 0, target: 0 })
        continue
      }
      where = ` where ${f}`
    }
    const src = Number((await client.query(`select count(*) from public.${q(t)} t${where}`, params)).rows[0].count)
    const dst = Number((await client.query(`select count(*) from ${q(schema)}.${q(t)}`)).rows[0].count)
    existing += dst
    plan.push({ table: t, where, public: src, target: dst })
  }
  console.table(plan.filter((p) => p.public || p.target).map(({ table, public: n, target }) => ({ table, 'rows to copy': n, 'already in target': target })))
  if (unresolved.length) {
    console.warn('\nNot copied (no account_id and no foreign-key path to an account):')
    console.table(unresolved)
  }

  if (existing > 0) {
    throw new Error(`${schema} already contains ${existing} row(s); refusing to copy into a non-empty schema`)
  }
  if (!apply) {
    console.log('\nDry run. Re-run with --apply to copy.')
    process.exit(0)
  }

  await client.query('begin')
  // Skip triggers and FK checks while loading; the rows come from a
  // consistent schema so integrity is preserved.
  await client.query(`set local session_replication_role = replica`)
  for (const { table, where, public: n } of plan) {
    if (!n) continue
    const cols = (
      await client.query(
        `select c.column_name
           from information_schema.columns c
           join information_schema.columns p
             on p.table_schema = 'public' and p.table_name = c.table_name and p.column_name = c.column_name
          where c.table_schema = $1 and c.table_name = $2
            and c.is_generated = 'NEVER'
          order by c.ordinal_position`,
        [schema, table]
      )
    ).rows.map((r) => q(r.column_name))
    const list = cols.map((c) => `t.${c}`).join(', ')
    const names = cols.join(', ')
    await client.query(
      `insert into ${q(schema)}.${q(table)} (${names}) overriding system value select ${list} from public.${q(table)} t${where ?? ''}`,
      params
    )
    console.log(`copied ${n} row(s) into ${schema}.${table}`)
  }
  await client.query('commit')
  console.log('\nDone. `public` was not modified.')
} catch (err) {
  await client.query('rollback').catch(() => {})
  console.error(err.message)
  process.exitCode = 1
} finally {
  await client.end()
}
