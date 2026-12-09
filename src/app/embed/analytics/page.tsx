'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'

import { AuthProvider, useAuth } from '@/hooks/use-auth'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/dashboard/skeleton'
import { AttentionRow, type AttentionFilter } from '@/components/dashboard/attention-row'
import { KpiTileSkeleton } from '@/components/dashboard/kpi-tile'
import { MedianReplyTile, NewConversationsTile } from '@/components/dashboard/kpi-row'
import { MessageVolumeCard } from '@/components/dashboard/message-volume-card'
import { RangeTabs } from '@/components/dashboard/overview-header'
import { ReplyQueueCard } from '@/components/dashboard/reply-queue-card'
import { useOverview } from '@/components/dashboard/use-overview'
import { DEFAULT_OVERVIEW_RANGE, type OverviewRange, type QueueItem } from '@/lib/dashboard/overview'
import { getBrowserSchema } from '@/lib/tenant/browser'
import { createClient } from '@/lib/supabase/client'

/**
 * A few of the dashboard's numbers for the admin app's WhatsApp tab: what needs
 * attention, new conversations, message volume and the reply queue, with the
 * dashboard's date range. Clicks are sent to the admin app, which opens the
 * inbox (or the chat) for this account.
 */
export default function EmbedAnalyticsPage() {
  // Like the other embed pages: no theme toggle, light only.
  useEffect(() => {
    document.documentElement.dataset.mode = 'light'
  }, [])
  return (
    <AuthProvider>
      <EmbedAnalytics />
    </AuthProvider>
  )
}

const tellAdminApp = (message: Record<string, unknown>) => window.parent?.postMessage(message, '*')

type Scope = 'all' | 'assigned' | 'error'

function EmbedAnalytics() {
  const { user, loading } = useAuth()
  const userId = user?.id
  // The overview covers every chat in the account, so agents limited to their own chats don't get it.
  // Scope lives on this schema's profile (migration 063).
  const [scope, setScope] = useState<Scope | null>(null)
  useEffect(() => {
    if (!userId) return
    createClient()
      .from('profiles')
      .select('inbox_scope')
      .eq('user_id', userId)
      .maybeSingle()
      .then(({ data, error }) =>
        setScope(error || !data ? 'error' : data.inbox_scope === 'assigned' ? 'assigned' : 'all'),
      )
  }, [userId])
  const active = useFrameActive()
  if (scope === 'assigned') return <Notice message="embed.adminsOnly" />
  if (scope === 'error' || (!loading && !userId)) return <Notice message="loadFailed" retry />
  if (!userId) return <LoadingShell />
  // The overview loads alongside the scope check instead of after it (a saved one shows at once);
  // an agent limited to their own chats gets the notice above as soon as the check answers.
  return <Analytics userId={userId} active={active} />
}

/**
 * Whether the admin app shows this frame. It sends `wacrm-embed:active` when the
 * frame is shown or hidden (a preloaded frame starts hidden); opened as a plain
 * page it counts as shown.
 */
function useFrameActive() {
  const [active, setActive] = useState(true)
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window.parent || event.data?.type !== 'wacrm-embed:active') return
      setActive(Boolean(event.data.active))
    }
    window.addEventListener('message', onMessage)
    // Let the admin app know it can now tell us whether the frame is shown.
    window.parent?.postMessage({ type: 'wacrm-embed:ready' }, '*')
    return () => window.removeEventListener('message', onMessage)
  }, [])
  return active
}

function Notice({ message, retry }: { message: 'embed.adminsOnly' | 'loadFailed'; retry?: boolean }) {
  const t = useTranslations('Dashboard.overview')
  return (
    <div className="text-muted-foreground flex h-dvh flex-col items-center justify-center gap-3 p-6 text-center text-sm">
      {t(message)}
      {retry ? (
        <Button variant="outline" size="sm" onClick={() => window.location.reload()}>
          {t('retry')}
        </Button>
      ) : null}
    </div>
  )
}

function LoadingShell() {
  return (
    <div className="bg-muted/40 min-h-dvh p-3 sm:p-4" role="status" aria-busy>
      <div className="mx-auto max-w-7xl space-y-3 sm:space-y-4">
        <Skeleton className="h-7 w-48" />
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          <Skeleton className="h-56 rounded-xl" />
          <Skeleton className="h-56 rounded-xl" />
        </div>
        <Skeleton className="h-80 rounded-xl" />
      </div>
    </div>
  )
}

function Analytics({ userId, active }: { userId: string; active: boolean }) {
  const t = useTranslations('Dashboard.overview')
  const [range, setRange] = useState<OverviewRange>(DEFAULT_OVERVIEW_RANGE)
  const { data, failed, now, onlineCount, retry, clearFailed } = useOverview(range, {
    cacheKey: `${getBrowserSchema()}:${userId}`,
    paused: !active,
  })
  // Charts measure their box, which is empty while a preloaded frame is hidden: draw them once shown.
  const [shown, setShown] = useState(active)
  if (active && !shown) setShown(true)
  const schema = getBrowserSchema().replace(/_wacrm$/, '')
  const account = schema === 'public' ? 'Nanny' : schema.charAt(0).toUpperCase() + schema.slice(1)

  const openInbox = (filter?: AttentionFilter) => tellAdminApp({ type: 'wacrm-embed:open-inbox', filter })
  const openChat = (item: QueueItem) =>
    tellAdminApp({
      type: 'wacrm-embed:open-chat',
      phone: item.contactPhone,
      name: item.contactName,
    })

  const changeRange = (next: OverviewRange) => {
    clearFailed()
    setRange(next)
  }

  return (
    <div className="bg-muted/40 min-h-dvh">
      <div className="mx-auto max-w-7xl space-y-3 p-3 sm:space-y-4 sm:p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-foreground text-lg font-semibold tracking-tight">{t('embed.title', { account })}</h1>
          <RangeTabs range={range} onRangeChange={changeRange} />
        </div>

        {failed && !data ? (
          <div className="border-border flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed py-16 text-center">
            <p className="text-muted-foreground text-sm">{t('loadFailed')}</p>
            <Button variant="outline" size="sm" onClick={retry}>
              {t('retry')}
            </Button>
          </div>
        ) : (
          <>
            {/* The three attention tiles sit beside the two numbers on wide screens, above them on phones. */}
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              <AttentionRow
                data={data}
                now={now}
                onlineCount={onlineCount}
                showFailed={false}
                onOpen={openInbox}
                className="sm:grid-cols-3 lg:grid-cols-1 xl:grid-cols-1"
              />
              {/* New conversations and median first reply, side by side from tablet width up. */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {data ? (
                  <>
                    <NewConversationsTile data={data} showChart={shown} className="h-full justify-between" />
                    <MedianReplyTile data={data} className="h-full justify-between" />
                  </>
                ) : (
                  <>
                    <KpiTileSkeleton />
                    <KpiTileSkeleton />
                  </>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:gap-4 xl:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]">
              <MessageVolumeCard data={shown ? data : null} />
              <ReplyQueueCard data={data} now={now} onOpenChat={openChat} onOpenInbox={() => openInbox('waiting')} />
            </div>
          </>
        )}
      </div>
    </div>
  )
}
