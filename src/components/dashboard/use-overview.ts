'use client'

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'

import { createClient } from '@/lib/supabase/client'
import { useRealtime } from '@/hooks/use-realtime'
import { browserTimeZone, loadOverview, type DashboardOverview, type OverviewRange } from '@/lib/dashboard/overview'
import { derivePresence } from '@/lib/presence'

const POLL_MS = 60_000
const REALTIME_DEBOUNCE_MS = 2_000
/** A saved overview older than this is not shown while the fresh one loads. */
const SAVED_MAX_AGE_MS = 24 * 60 * 60 * 1000

interface SavedOverview {
  savedAt: number
  data: DashboardOverview
}

const savedKey = (cacheKey: string, range: OverviewRange) => `wacrm:overview:${cacheKey}:${range}`

// Another tab saving a newer overview updates this one too.
const subscribeStorage = (onChange: () => void) => {
  window.addEventListener('storage', onChange)
  return () => window.removeEventListener('storage', onChange)
}

/**
 * The dashboard overview for one date range, kept fresh: polled every minute
 * while the page is visible and reloaded shortly after new messages or
 * conversation changes. Shared by the dashboard and the admin app's analytics.
 *
 * With `cacheKey` (who and which account, e.g. "nanny_wacrm:<user id>") the
 * last overview for each range is kept in localStorage and shown straight away
 * while the fresh one loads. `paused` (a hidden frame) stops the polling and
 * live reloads; the overview reloads as soon as it is shown again.
 */
export function useOverview(
  range: OverviewRange,
  { cacheKey = null, paused = false }: { cacheKey?: string | null; paused?: boolean } = {},
) {
  const [overview, setOverview] = useState<DashboardOverview | null>(null)
  const [failed, setFailed] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const requestRef = useRef(0)
  const debounceRef = useRef<number | null>(null)

  const refresh = useCallback(
    (days: OverviewRange) => {
      const request = ++requestRef.current
      loadOverview(createClient(), days, browserTimeZone())
        .then((data) => {
          if (request !== requestRef.current) return
          setOverview(data)
          setFailed(false)
          setNow(Date.now())
          if (cacheKey) {
            try {
              localStorage.setItem(savedKey(cacheKey, days), JSON.stringify({ savedAt: Date.now(), data }))
            } catch {
              // Storage full or blocked: the overview still shows, it just isn't kept.
            }
          }
        })
        .catch((err) => {
          if (request !== requestRef.current) return
          console.error('[dashboard] overview failed:', err)
          setFailed(true)
        })
    },
    [cacheKey],
  )

  useEffect(() => {
    refresh(range)
  }, [range, refresh])

  // Coming back on screen: catch up straight away (the first load runs even while paused).
  const wasPausedRef = useRef(paused)
  useEffect(() => {
    if (wasPausedRef.current && !paused) refresh(range)
    wasPausedRef.current = paused
  }, [paused, range, refresh])

  useEffect(() => {
    if (paused) return
    const tick = window.setInterval(() => {
      setNow(Date.now())
      if (document.visibilityState === 'visible') refresh(range)
    }, POLL_MS)
    return () => window.clearInterval(tick)
  }, [range, refresh, paused])

  useEffect(
    () => () => {
      if (debounceRef.current) window.clearTimeout(debounceRef.current)
    },
    [],
  )

  const scheduleRefresh = useCallback(() => {
    if (paused) return
    if (debounceRef.current) window.clearTimeout(debounceRef.current)
    debounceRef.current = window.setTimeout(() => refresh(range), REALTIME_DEBOUNCE_MS)
  }, [range, refresh, paused])

  useRealtime({
    channelName: 'dashboard-overview',
    onMessageEvent: scheduleRefresh,
    onConversationEvent: scheduleRefresh,
  })

  // The saved overview for this range. Read through useSyncExternalStore so the
  // server render (no localStorage) and hydration agree.
  const savedRaw = useSyncExternalStore(
    subscribeStorage,
    () => (cacheKey ? localStorage.getItem(savedKey(cacheKey, range)) : null),
    () => null,
  )
  const saved = useMemo(() => {
    if (!savedRaw) return null
    try {
      return JSON.parse(savedRaw) as SavedOverview
    } catch {
      return null
    }
  }, [savedRaw])

  // The last answer only counts while it is for the range on screen; until it
  // arrives, a recent saved one stands in.
  const data =
    overview?.days === range
      ? overview
      : saved?.data.days === range && now - saved.savedAt < SAVED_MAX_AGE_MS
        ? saved.data
        : null

  const onlineCount = useMemo(
    () =>
      (data?.replies.team ?? []).filter(
        (m) => derivePresence(m.presence ?? undefined, m.lastSeenAt, now) === 'online',
      ).length,
    [data, now],
  )

  const retry = useCallback(() => {
    setFailed(false)
    refresh(range)
  }, [range, refresh])

  const clearFailed = useCallback(() => setFailed(false), [])

  return { data, failed, now, onlineCount, retry, clearFailed }
}
