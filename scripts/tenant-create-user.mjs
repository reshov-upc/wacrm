#!/usr/bin/env node
// Create (or reuse) a login and make it the owner of an account inside
// one tenant schema. The shared signup trigger only knows `public`, so
// tenant users are created here.
//
//   NEXT_PUBLIC_SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
//     node scripts/tenant-create-user.mjs parents_wacrm someone@example.com \
//       [--name "Parents"] [--password "..."] [--role owner|admin|agent]
//
// Role `owner` (default) creates a new account named after --name. Any
// other role joins the schema's existing account (it must have exactly one).
// Prints the password only when it generated one.

import crypto from 'node:crypto'
import { createClient } from '@supabase/supabase-js'
import { assertTenantSchema } from './tenant-sql.mjs'

const [schema, email, ...rest] = process.argv.slice(2)
const opt = (name) => {
  const i = rest.indexOf(`--${name}`)
  return i >= 0 ? rest[i + 1] : undefined
}
if (!schema || !email) {
  console.error('usage: node scripts/tenant-create-user.mjs <schema> <email> [--name N] [--password P] [--role owner|admin|agent]')
  process.exit(2)
}
assertTenantSchema(schema)
const url = process.env.NEXT_PUBLIC_SUPABASE_URL
const key = process.env.SUPABASE_SERVICE_ROLE_KEY
if (!url || !key) {
  console.error('NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required')
  process.exit(2)
}
const role = opt('role') ?? 'owner'
if (!['owner', 'admin', 'agent'].includes(role)) {
  console.error('--role must be owner, admin or agent')
  process.exit(2)
}
const name = opt('name') ?? email.split('@')[0]

const root = createClient(url, key, { auth: { persistSession: false } })
const db = createClient(url, key, { auth: { persistSession: false }, db: { schema } })

// 1. The login (shared across schemas).
let user = null
for (let page = 1; !user && page <= 50; page++) {
  const { data, error } = await root.auth.admin.listUsers({ page, perPage: 200 })
  if (error) throw error
  user = data.users.find((u) => u.email?.toLowerCase() === email.toLowerCase()) ?? null
  if (data.users.length < 200) break
}
let password = opt('password')
let generated = false
if (!user) {
  if (!password) {
    password = `Wacrm-${crypto.randomBytes(5).toString('hex')}-${crypto.randomBytes(2).toString('hex')}`
    generated = true
  }
  const { data, error } = await root.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { full_name: name },
  })
  if (error) throw error
  user = data.user
  console.log(`created login ${email}`)
} else {
  console.log(`login ${email} already exists (password unchanged)`)
}

// 2. Membership inside the tenant schema.
const existing = await db.from('profiles').select('account_id, account_role').eq('user_id', user.id).maybeSingle()
if (existing.error) throw existing.error
if (existing.data?.account_id) {
  console.log(`already a ${existing.data.account_role} of account ${existing.data.account_id} in ${schema}`)
} else {
  let accountId
  if (role === 'owner') {
    const acct = await db.from('accounts').insert({ name, owner_user_id: user.id }).select('id').single()
    if (acct.error) throw acct.error
    accountId = acct.data.id
  } else {
    const accts = await db.from('accounts').select('id')
    if (accts.error) throw accts.error
    if (accts.data.length !== 1) throw new Error(`${schema} has ${accts.data.length} accounts; create the owner first`)
    accountId = accts.data[0].id
  }
  const prof = await db.from('profiles').insert({
    user_id: user.id,
    full_name: name,
    email,
    account_id: accountId,
    account_role: role,
  })
  if (prof.error) throw prof.error
  console.log(`${email} is now ${role} of account ${accountId} in ${schema}`)
}
if (generated) console.log(`password: ${password}`)
