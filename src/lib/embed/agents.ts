import type { SupabaseClient } from '@supabase/supabase-js'
import type { InboxScope } from './token'

export class EmbedAgentError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

let sharedAccount: string | undefined

/**
 * The account the embedded inbox belongs to: the one `EMBED_USER_EMAIL`
 * is a member of. That user no longer signs anyone in; it only points here.
 */
export async function sharedAccountId(db: SupabaseClient): Promise<string> {
  if (sharedAccount) return sharedAccount
  const email = process.env.EMBED_USER_EMAIL?.toLowerCase()
  if (!email) throw new EmbedAgentError('Embed is not configured', 500)
  const { data } = await db.from('profiles').select('account_id').eq('email', email).maybeSingle()
  if (!data?.account_id) throw new EmbedAgentError('Embed account not found', 500)
  return (sharedAccount = data.account_id)
}

async function profileFor(db: SupabaseClient, email: string) {
  const { data } = await db.from('profiles').select('user_id, account_id').eq('email', email).maybeSingle()
  return data
}

/**
 * Find or create the wacrm user for an agent the gateway vouches for, make
 * sure they are in the shared account, and stamp their inbox scope into
 * app_metadata (server-only; it ends up in the JWT the database rules read).
 *
 * Refuses (409) an email that already belongs to a different wacrm account,
 * so the embed can never take over a real user on the shared project.
 */
export async function ensureAgent(
  db: SupabaseClient,
  { email, name, scope }: { email: string; name?: string; scope: InboxScope },
): Promise<{ userId: string; accountId: string }> {
  const accountId = await sharedAccountId(db)
  let profile = await profileFor(db, email)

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
      return { userId: profile.user_id, accountId }
    }
  }

  if (profile.account_id !== accountId) {
    throw new EmbedAgentError('This email belongs to another wacrm account', 409)
  }

  // Existing member (earlier tap, or invited from wacrm): keep the scope current.
  const { data } = await db.auth.admin.getUserById(profile.user_id)
  if (data.user?.app_metadata?.inbox_scope !== scope) {
    await db.auth.admin.updateUserById(profile.user_id, {
      app_metadata: { ...data.user?.app_metadata, inbox_scope: scope },
    })
  }
  return { userId: profile.user_id, accountId }
}
