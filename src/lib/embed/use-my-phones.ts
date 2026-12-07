import { useEffect, useState } from 'react'
import { createClient } from '@/lib/supabase/client'

const PAGE = 1000

/**
 * Phones owned by the signed-in embed agent (their rows in phone_owner; the
 * database returns no one else's). Returns null unless the user is an agent
 * limited to their own chats, so everyone else keeps the plain inbox.
 * Reloads when `resyncToken` changes (reconnect / tab visible again).
 */
export function useMyPhones(enabled: boolean, resyncToken: number): Set<string> | null {
  const [phones, setPhones] = useState<Set<string> | null>(null)

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    ;(async () => {
      const supabase = createClient()
      const { data: { user } } = await supabase.auth.getUser()
      if (!user) return
      // Scope lives on this schema's profile (migration 063); the JWT claim is only a hint.
      const { data: profile } = await supabase.from('profiles').select('inbox_scope').eq('user_id', user.id).maybeSingle()
      if (profile?.inbox_scope !== 'assigned') return
      const owned = new Set<string>()
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await supabase
          .from('phone_owner')
          .select('phone')
          .order('phone')
          .range(from, from + PAGE - 1)
        if (error || !data) return
        data.forEach((row) => owned.add(row.phone))
        if (data.length < PAGE) break
      }
      if (!cancelled) setPhones(owned)
    })()
    return () => {
      cancelled = true
    }
  }, [enabled, resyncToken])

  return phones
}

/**
 * Owner of every owned phone (phone -> agent email) for members who are NOT
 * limited to their own chats, i.e. admins, plus the list of agents. Needs migration 064; without it the
 * database returns only the caller's own rows. Null for scoped agents and while loading.
 */
export interface OwnerInfo {
  /** phone -> agent email */
  owners: Map<string, string>
  /** every agent with a profile in this account (scoped agents), whether or not they own a chat yet */
  agents: { email: string; name: string; phone: string | null }[]
}

export function useOwnerMap(enabled: boolean, resyncToken: number): OwnerInfo | null {
  const [owners, setOwners] = useState<OwnerInfo | null>(null)

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    ;(async () => {
      const supabase = createClient()
      const { data: { user } } = await supabase.auth.getUser()
      if (!user) return
      const { data: profile } = await supabase.from('profiles').select('inbox_scope').eq('user_id', user.id).maybeSingle()
      if (!profile || profile.inbox_scope === 'assigned') return
      const map = new Map<string, string>()
      const details = new Map<string, { name: string | null; phone: string | null }>()
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await supabase
          .from('phone_owner')
          .select('phone, agent_email, agent_name, agent_phone')
          .order('phone')
          .range(from, from + PAGE - 1)
        if (error || !data) return
        data.forEach((row) => {
          map.set(row.phone, row.agent_email)
          const known = details.get(row.agent_email)
          details.set(row.agent_email, { name: known?.name || row.agent_name || null, phone: known?.phone || row.agent_phone || null })
        })
        if (data.length < PAGE) break
      }
      const { data: agentRows } = await supabase
        .from('profiles')
        .select('email, full_name')
        .eq('inbox_scope', 'assigned')
        .order('full_name')
      // Everyone with a profile, plus owners who never signed in (they only exist in phone_owner).
      const byEmail = new Map<string, { email: string; name: string; phone: string | null }>()
      for (const r of agentRows ?? []) {
        const email = String(r.email).toLowerCase()
        const d = details.get(email)
        byEmail.set(email, { email, name: r.full_name || d?.name || email, phone: d?.phone ?? null })
      }
      for (const [email, d] of details) {
        if (!byEmail.has(email)) byEmail.set(email, { email, name: d.name || email, phone: d.phone })
      }
      const agents = [...byEmail.values()].sort((a, b) => a.name.localeCompare(b.name))
      if (!cancelled) setOwners({ owners: map, agents })
    })()
    return () => {
      cancelled = true
    }
  }, [enabled, resyncToken])

  return owners
}
