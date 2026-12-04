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
