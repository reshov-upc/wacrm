import type { SupabaseClient } from '@supabase/supabase-js'
import type { InboxScope } from './token'
import type { Tenant } from '@/lib/tenant/config'

export class EmbedAgentError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

// One shared account per tenant schema.
const sharedAccounts = new Map<string, string>()

/**
 * The account the embedded inbox belongs to: the one the tenant's
 * `embedUser` (or `EMBED_USER_EMAIL` when single-tenant) is a member of.
 * That user no longer signs anyone in; it only points here.
 */
export async function sharedAccountId(db: SupabaseClient, tenant: Tenant): Promise<string> {
  const cached = sharedAccounts.get(tenant.schema)
  if (cached) return cached
  const email = (tenant.embedUser || process.env.EMBED_USER_EMAIL)?.toLowerCase()
  if (!email) throw new EmbedAgentError('Embed is not configured', 500)
  const { data } = await db.from('profiles').select('account_id').eq('email', email).maybeSingle()
  if (!data?.account_id) throw new EmbedAgentError('Embed account not found', 500)
  sharedAccounts.set(tenant.schema, data.account_id)
  return data.account_id
}

// The signup trigger on auth.users only writes into `public`, so in any
// other schema the agent's profile has to be created here.
const hasSignupTrigger = (tenant: Tenant) => tenant.schema === 'public'

async function findAuthUserId(db: SupabaseClient, email: string): Promise<string | null> {
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await db.auth.admin.listUsers({ page, perPage: 200 })
    if (error) return null
    const hit = data.users.find((u) => u.email?.toLowerCase() === email)
    if (hit) return hit.id
    if (data.users.length < 200) break
  }
  return null
}

async function insertAgentProfile(
  db: SupabaseClient,
  { userId, email, name, accountId }: { userId: string; email: string; name?: string; accountId: string },
) {
  const { error } = await db.from('profiles').insert({
    user_id: userId,
    full_name: name ?? '',
    email,
    account_id: accountId,
    account_role: 'agent',
  })
  if (error) {
    console.error('[embed/agents] profile insert failed:', error.message)
    throw new EmbedAgentError('Could not add agent to the account', 409)
  }
}

// The database rules read the scope from this schema's profile (migration 063).
// Throws rather than leave a scoped agent on the default 'all'.
async function setScope(db: SupabaseClient, userId: string, scope: InboxScope) {
  const { error } = await db.from('profiles').update({ inbox_scope: scope }).eq('user_id', userId)
  if (error) {
    console.error('[embed/agents] setting scope failed:', error.message)
    throw new EmbedAgentError('Could not set agent scope', 500)
  }
}

async function profileFor(db: SupabaseClient, email: string) {
  const { data } = await db.from('profiles').select('user_id, account_id, account_role').eq('email', email).maybeSingle()
  return data
}

/**
 * Find or create the wacrm user for an agent the gateway vouches for, make
 * sure they are in the shared account, and stamp their inbox scope into
 * app_metadata (server-only; it ends up in the JWT the database rules read).
 *
 * The account's owner and admins always keep scope 'all': limiting them here
 * would also shut them out of the dashboard and its settings, as both share
 * one login. `scope` in the result is set when it differs from the asked one.
 *
 * Refuses (409) an email that already belongs to a different wacrm account,
 * so the embed can never take over a real user on the shared project.
 */
export async function ensureAgent(
  db: SupabaseClient,
  { email, name, scope }: { email: string; name?: string; scope: InboxScope },
  tenant: Tenant,
): Promise<{ userId: string; accountId: string; scope?: InboxScope }> {
  const accountId = await sharedAccountId(db, tenant)
  let profile = await profileFor(db, email)

  if (!profile && !hasSignupTrigger(tenant)) {
    // Tenant schema: no trigger will create the profile, so do it directly.
    // The login may already exist (another tenant, or an earlier tap).
    const { data: created, error } = await db.auth.admin.createUser({
      email,
      email_confirm: true,
      user_metadata: { full_name: name ?? '' },
      app_metadata: { source: 'upc-gateway', inbox_scope: scope },
    })
    const userId = created?.user?.id ?? (error ? await findAuthUserId(db, email) : null)
    if (!userId) throw new EmbedAgentError('Could not create agent', 500)
    await insertAgentProfile(db, { userId, email, name, accountId })
    if (error) {
      // Existing login: make sure its scope matches this tenant's request.
      const { data } = await db.auth.admin.getUserById(userId)
      await db.auth.admin.updateUserById(userId, {
        app_metadata: { ...data.user?.app_metadata, inbox_scope: scope },
      })
    }
    await setScope(db, userId, scope)
    return { userId, accountId }
  }

  if (!profile) {
    const { error } = await db.auth.admin.createUser({
      email,
      email_confirm: true,
      user_metadata: { full_name: name ?? '' },
      app_metadata: { source: 'upc-gateway', inbox_scope: scope },
    })
    if (error) {
      // Two first taps at once: the other request is creating this user.
      // Wait briefly for it to land in the shared account.
      for (let i = 0; i < 5 && (!profile || profile.account_id !== accountId); i++) {
        await new Promise((r) => setTimeout(r, 300))
        profile = await profileFor(db, email)
      }
      if (!profile) throw new EmbedAgentError('Could not create agent', 500)
    } else {
      profile = await profileFor(db, email)
      if (!profile) throw new EmbedAgentError('Could not create agent', 500)
      const { error: joinError } = await db.rpc('embed_join_account', {
        p_user_id: profile.user_id,
        p_account_id: accountId,
      })
      if (joinError) {
        console.error('[embed/agents] join failed:', joinError.message)
        throw new EmbedAgentError('Could not add agent to the account', 409)
      }
      await setScope(db, profile.user_id, scope)
      return { userId: profile.user_id, accountId }
    }
  }

  if (profile.account_id !== accountId) {
    throw new EmbedAgentError('This email belongs to another wacrm account', 409)
  }

  // Existing member (earlier tap, or invited from wacrm): keep the scope current.
  const kept: InboxScope = ['owner', 'admin'].includes(profile.account_role) ? 'all' : scope
  await setScope(db, profile.user_id, kept)
  const { data } = await db.auth.admin.getUserById(profile.user_id)
  if (data.user?.app_metadata?.inbox_scope !== kept) {
    await db.auth.admin.updateUserById(profile.user_id, {
      app_metadata: { ...data.user?.app_metadata, inbox_scope: kept },
    })
  }
  return { userId: profile.user_id, accountId, ...(kept !== scope && { scope: kept }) }
}
