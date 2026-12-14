#!/usr/bin/env node
// Install (or update) the wacrm schema for one tenant.
//
//   DATABASE_URL=postgres://... node scripts/tenant-migrate.mjs nanny_wacrm
//   DATABASE_URL=postgres://... node scripts/tenant-migrate.mjs parents_wacrm --dry-run
//
// Replays supabase/migrations/*.sql into the named schema (rewritten by
// tenant-sql.mjs), tracks what it applied in <schema>._tenant_migrations
// so re-runs are incremental, then grants the Supabase API roles access,
// adds the realtime tables to the publication and exposes the schema to
// PostgREST. It never modifies `public`.

import { readdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

import {
  assertTenantSchema,
  realtimeTables,
  strayAuthUsersReads,
  transformMigration,
} from './tenant-sql.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const migrationsDir = join(here, '..', 'supabase', 'migrations')

const schema = process.argv[2]
const dryRun = process.argv.includes('--dry-run')
if (!schema) {
  console.error('usage: node scripts/tenant-migrate.mjs <schema> [--dry-run]')
  process.exit(2)
}
assertTenantSchema(schema)
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is required (the Postgres connection string)')
  process.exit(2)
}

const files = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()
const q = (ident) => `"${ident.replace(/"/g, '""')}"`

const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
await client.connect()

try {
  const ext = await client.query(
    `select n.nspname from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = 'vector'`
  )
  const extSchema = ext.rows[0]?.nspname ?? 'extensions'

  // A dry run must not change the database, so it creates nothing.
  let done = new Set()
  if (!dryRun) {
    await client.query(`create schema if not exists ${q(schema)}`)
    await client.query(
      `create table if not exists ${q(schema)}._tenant_migrations (name text primary key, applied_at timestamptz not null default now())`
    )
  }
  const tracking = await client.query(`select to_regclass($1) as t`, [`${q(schema)}._tenant_migrations`])
  if (tracking.rows[0].t) {
    done = new Set(
      (await client.query(`select name from ${q(schema)}._tenant_migrations`)).rows.map((r) => r.name)
    )
  }

  const allRealtime = new Set()
  let applied = 0
  for (const file of files) {
    const src = readFileSync(join(migrationsDir, file), 'utf8')
    realtimeTables(src).forEach((t) => allRealtime.add(t))
    if (done.has(file)) continue

    const sql = transformMigration(src, schema, extSchema)
    const stray = strayAuthUsersReads(sql)
    if (stray.length) {
      throw new Error(`${file}: unexpected auth.users reference after rewrite:\n${stray.join('\n')}`)
    }
    for (const m of sql.matchAll(/POLICY\s+(?:IF\s+EXISTS\s+)?"([^"]+)"/gi)) {
      if (Buffer.byteLength(m[1]) > 63) throw new Error(`${file}: policy name too long: ${m[1]}`)
    }

    if (dryRun) {
      console.log(`[dry-run] would apply ${file}`)
      continue
    }
    process.stdout.write(`applying ${file} ... `)
    await client.query('begin')
    try {
      await client.query(`set local search_path = ${q(schema)}, ${q(extSchema)}`)
      await client.query(sql)
      await client.query(`insert into ${q(schema)}._tenant_migrations (name) values ($1)`, [file])
      await client.query('commit')
      applied++
      console.log('ok')
    } catch (err) {
      await client.query('rollback')
      console.log('FAILED')
      throw new Error(`${file}: ${err.message}`)
    }
  }
  if (dryRun) process.exit(0)

  // Access for the Supabase API roles (RLS still protects the rows).
  const s = q(schema)
  await client.query(`
    grant usage on schema ${s} to anon, authenticated, service_role;
    grant all on all tables in schema ${s} to anon, authenticated, service_role;
    grant all on all routines in schema ${s} to anon, authenticated, service_role;
    grant all on all sequences in schema ${s} to anon, authenticated, service_role;
    alter default privileges for role postgres in schema ${s} grant all on tables to anon, authenticated, service_role;
    alter default privileges for role postgres in schema ${s} grant all on routines to anon, authenticated, service_role;
    alter default privileges for role postgres in schema ${s} grant all on sequences to anon, authenticated, service_role;
  `)

  // Realtime: add this schema's copies of the tables public publishes.
  for (const table of allRealtime) {
    const present = await client.query(
      `select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = $1 and tablename = $2`,
      [schema, table]
    )
    const exists = await client.query(
      `select 1 from information_schema.tables where table_schema = $1 and table_name = $2`,
      [schema, table]
    )
    if (exists.rowCount && !present.rowCount) {
      await client.query(`alter publication supabase_realtime add table ${s}.${q(table)}`)
    }
  }

  // Expose the schema through PostgREST (merge with what is exposed now).
  const cur = await client.query(
    `select coalesce((select option_value from pg_options_to_table((select rolconfig from pg_roles where rolname = 'authenticator')) where option_name = 'pgrst.db_schemas'), 'public,graphql_public') as v`
  )
  const exposed = new Set(cur.rows[0].v.split(',').map((x) => x.trim()).filter(Boolean))
  if (!exposed.has(schema)) {
    exposed.add(schema)
    const value = [...exposed].join(',')
    await client.query(`alter role authenticator set pgrst.db_schemas = '${value.replace(/'/g, "''")}'`)
  }
  await client.query(`notify pgrst, 'reload config'`)
  await client.query(`notify pgrst, 'reload schema'`)

  console.log(`\n${schema}: ${applied} migration(s) applied, ${files.length - applied} already present.`)
  console.log(`Exposed schemas now: ${[...exposed].join(', ')}`)
  console.log(
    'On hosted Supabase also add the schema under Dashboard → Settings → API → Exposed schemas if it is not listed there.'
  )
} finally {
  await client.end()
}
