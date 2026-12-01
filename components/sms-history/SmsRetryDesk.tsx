'use client'

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import { useToast } from '@/hooks/use-toast'
import { cn } from '@/lib/utils'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Clock,
  Loader2,
  Phone,
  Radio,
  RefreshCw,
  Trash2,
  XCircle,
} from 'lucide-react'

export type ActionableSms = {
  id: string
  time: string
  recipient: string
  senderId: string
  message: string
  status: string
  displayStatus?: string
  fallbackStatus?: string | null
  failureReason?: string
  providerRetryAttempted?: boolean
  requiresPhoneTopUp?: boolean
}

type ViewFilter = 'all' | 'pending' | 'failed'

type ActionKind = 'retry-provider' | 'queue-phone' | 'retry-phone'

const PENDING_STATUSES = new Set(['queued', 'sent', 'processing', 'retrying', 'pending'])
const FAILED_STATUSES = new Set([
  'failed',
  'expired',
  'rejected',
  'undeliverable',
  'provider_timeout',
])

const PHONE_IN_PROGRESS = new Set([
  'queued_for_phone',
  'sending_via_phone',
])
const PHONE_RESOLVED = new Set(['delivered_via_phone', 'sent_via_phone'])

function isPhoneResolved(sms: ActionableSms) {
  const display = (sms.displayStatus || '').toLowerCase()
  return (
    PHONE_RESOLVED.has(sms.fallbackStatus || '') ||
    display.includes('delivered via phone') ||
    display === 'sent via phone'
  )
}

function isPendingSms(sms: ActionableSms) {
  if (isPhoneResolved(sms)) return false
  return PENDING_STATUSES.has(sms.status)
}

function isFailedSms(sms: ActionableSms) {
  if (isPhoneResolved(sms)) return false
  return (
    FAILED_STATUSES.has(sms.status) ||
    sms.fallbackStatus === 'phone_failed' ||
    sms.fallbackStatus === 'phone_requires_topup'
  )
}

function stillActionable(sms: ActionableSms) {
  if (sms.status === 'delivered') return false
  if ((sms.displayStatus || '').toLowerCase() === 'completed') return false
  if (isPhoneResolved(sms)) return false
  return isPendingSms(sms) || isFailedSms(sms) || Boolean(sms.fallbackStatus)
}

function matchesView(sms: ActionableSms, view: ViewFilter) {
  if (!stillActionable(sms)) return false
  if (view === 'pending') return isPendingSms(sms) && !isFailedSms(sms)
  if (view === 'failed') return isFailedSms(sms)
  return true
}

function toActionableRow(raw: Partial<ActionableSms> & { id: string }): ActionableSms {
  return {
    id: raw.id,
    time: raw.time || '',
    recipient: raw.recipient || '',
    senderId: raw.senderId || '',
    message: raw.message || '',
    status: raw.status || 'pending',
    displayStatus: raw.displayStatus,
    fallbackStatus: raw.fallbackStatus ?? null,
    failureReason: raw.failureReason,
    providerRetryAttempted: raw.providerRetryAttempted,
    requiresPhoneTopUp: raw.requiresPhoneTopUp,
  }
}

function canRetryViaSenderId(sms: ActionableSms) {
  if (sms.status === 'delivered') return false
  if (isPhoneResolved(sms)) return false
  if (sms.fallbackStatus === 'retrying_provider') {
    return false
  }
  return true
}

type RetryChannel = 'provider' | 'phone'

function canRetryViaPhone(sms: ActionableSms) {
  if (sms.status === 'delivered') return false
  if (isPhoneResolved(sms)) return false
  if (PHONE_IN_PROGRESS.has(sms.fallbackStatus || '')) return false
  return true
}

function phoneActionFor(sms: ActionableSms): 'queue-phone' | 'retry-phone' {
  if (
    sms.fallbackStatus === 'phone_failed' ||
    sms.fallbackStatus === 'phone_requires_topup'
  ) {
    return 'retry-phone'
  }
  return 'queue-phone'
}

function statusTone(sms: ActionableSms) {
  if (isFailedSms(sms)) return 'bg-red-50 text-red-700 border-red-100'
  if (isPendingSms(sms)) return 'bg-amber-50 text-amber-800 border-amber-100'
  return 'bg-slate-50 text-slate-700 border-slate-100'
}

function recount(list: ActionableSms[]) {
  let pending = 0
  let failed = 0
  for (const sms of list) {
    if (isFailedSms(sms)) failed++
    else if (isPendingSms(sms) || stillActionable(sms)) pending++
  }
  return { pending, failed, total: pending + failed }
}

type Props = {
  /** Patch a single history row — never reload the whole table */
  onMessagePatched?: (
    updates: Array<Partial<ActionableSms> & { id: string }>,
    options?: { adjustStats?: boolean }
  ) => void
  /**
   * Replace the Delivered / Failed / Pending cards with the counts left
   * after Mark All Completed. Only the messages that were marked move.
   */
  onDeliveryStats?: (
    stats: {
      delivered: { count: number; percentage: number }
      failed: { count: number; percentage: number }
      pending: { count: number; percentage: number }
    },
    failureInsights?: Array<{ reason: string; count: number; percentage: number }>
  ) => void
  /** KPI totals from history page (used only before the desk's first load) */
  failedCount?: number
  pendingCount?: number
}

export type SmsRetryDeskHandle = {
  /** Apply a live SSE upsert so the desk updates without a full reload */
  applyLiveMessage: (message: Partial<ActionableSms> & { id: string }) => void
  /** Silent refresh of list + counts */
  refreshQuiet: () => void
}

export const SmsRetryDesk = forwardRef<SmsRetryDeskHandle, Props>(function SmsRetryDesk(
  { onMessagePatched, onDeliveryStats, failedCount = 0, pendingCount = 0 },
  ref
) {
  const { toast } = useToast()
  const [open, setOpen] = useState(true)
  const [view, setView] = useState<ViewFilter>('all')
  const [loading, setLoading] = useState(true)
  const [hasLoaded, setHasLoaded] = useState(false)
  const [items, setItems] = useState<ActionableSms[]>([])
  const [counts, setCounts] = useState({ pending: 0, failed: 0, total: 0 })
  const [busyId, setBusyId] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState<ActionKind | null>(null)
  const [markingCompleted, setMarkingCompleted] = useState(false)
  const [clearingQueue, setClearingQueue] = useState(false)
  const [retryingAll, setRetryingAll] = useState(false)
  const [bulkBusy, setBulkBusy] = useState<string | null>(null)
  const quietRefreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const viewRef = useRef(view)
  viewRef.current = view

  // Prefer desk API counts once loaded — parent KPI max() was showing stale "11 pending" with All (0)
  const displayFailed = hasLoaded ? counts.failed : Math.max(counts.failed, failedCount)
  const displayPending = hasLoaded ? counts.pending : Math.max(counts.pending, pendingCount)

  const scheduleQuietRefresh = useCallback(() => {
    if (quietRefreshTimer.current) clearTimeout(quietRefreshTimer.current)
    quietRefreshTimer.current = setTimeout(() => {
      quietRefreshTimer.current = null
      void fetchActionableRef.current?.(false)
    }, 350)
  }, [])

  const applyLocalPatches = useCallback(
    (updates: Array<Partial<ActionableSms> & { id: string }>) => {
      if (!updates.length) return
      const byId = new Map(updates.map((u) => [u.id, u]))

      setItems((prev) => {
        const next = prev
          .map((row) => {
            const patch = byId.get(row.id)
            return patch ? { ...row, ...patch } : row
          })
          .filter((row) => matchesView(row, viewRef.current))
        setCounts((prevCounts) => {
          const local = recount(next)
          // Keep API totals when list is capped; still nudge from local when items leave
          if (prevCounts.total <= next.length + 5) {
            return local
          }
          return prevCounts
        })
        return next
      })

      onMessagePatched?.(updates)
      scheduleQuietRefresh()
    },
    [onMessagePatched, scheduleQuietRefresh]
  )

  const applyLiveMessage = useCallback(
    (raw: Partial<ActionableSms> & { id: string }) => {
      if (!raw?.id) return
      const sms = toActionableRow(raw)
      const inView = matchesView(sms, viewRef.current)

      setItems((prev) => {
        const idx = prev.findIndex((row) => row.id === sms.id)
        let next = prev
        if (!inView) {
          if (idx === -1) return prev
          next = prev.filter((row) => row.id !== sms.id)
        } else if (idx === -1) {
          next = [sms, ...prev].slice(0, 100)
        } else {
          next = prev.map((row) => (row.id === sms.id ? { ...row, ...sms } : row))
        }
        setCounts((prevCounts) => {
          const wasFailed = idx >= 0 && isFailedSms(prev[idx])
          const wasPending = idx >= 0 && !wasFailed && stillActionable(prev[idx])
          const nowFailed = inView && isFailedSms(sms)
          const nowPending = inView && !nowFailed && stillActionable(sms)

          let failed = prevCounts.failed
          let pending = prevCounts.pending
          if (wasFailed && !nowFailed) failed = Math.max(0, failed - 1)
          if (!wasFailed && nowFailed) failed += 1
          if (wasPending && !nowPending) pending = Math.max(0, pending - 1)
          if (!wasPending && nowPending) pending += 1
          // New actionable insert that wasn't in the list
          if (idx === -1 && inView) {
            // already counted via nowFailed/nowPending above (was* false)
          }
          return { pending, failed, total: pending + failed }
        })
        return next
      })

      scheduleQuietRefresh()
    },
    [scheduleQuietRefresh]
  )

  const fetchActionable = useCallback(async (showSpinner = true) => {
    try {
      if (showSpinner) setLoading(true)
      const token = localStorage.getItem('token')
      const response = await fetch(
        `/api/user/sms/history/actionable?view=${view}&limit=100`,
        { headers: { Authorization: `Bearer ${token}` } }
      )
      if (!response.ok) throw new Error('Failed to load')
      const data = await response.json()
      const rows = ((data.data || []) as ActionableSms[]).filter((row) =>
        matchesView(row, viewRef.current)
      )
      setItems(rows)
      const local = recount(rows)
      const apiCounts = data.counts || { pending: 0, failed: 0, total: 0 }
      setCounts(rows.length < (data.data || []).length ? local : apiCounts)
      setHasLoaded(true)
    } catch {
      if (showSpinner) {
        toast({
          title: 'Could not load retry list',
          description: 'Refresh and try again.',
          variant: 'destructive',
        })
      }
    } finally {
      if (showSpinner) setLoading(false)
    }
  }, [view, toast])

  const fetchActionableRef = useRef(fetchActionable)
  fetchActionableRef.current = fetchActionable

  useImperativeHandle(
    ref,
    () => ({
      applyLiveMessage,
      refreshQuiet: () => {
        void fetchActionableRef.current?.(false)
      },
    }),
    [applyLiveMessage]
  )

  // Load when filter changes
  useEffect(() => {
    fetchActionable(true)
  }, [fetchActionable])

  // Realtime fallback: quiet poll so counts/list stay fresh even if SSE misses an event
  useEffect(() => {
    const interval = setInterval(() => {
      void fetchActionableRef.current?.(false)
    }, 8000)
    return () => clearInterval(interval)
  }, [])

  // Refresh when the tab becomes visible again
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        void fetchActionableRef.current?.(false)
      }
    }
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [])

  useEffect(() => {
    return () => {
      if (quietRefreshTimer.current) clearTimeout(quietRefreshTimer.current)
    }
  }, [])

  // Sync pending rows against HostPinnacle — patch in place
  const pendingIdsKey = useMemo(
    () =>
      items
        .filter((sms) => isPendingSms(sms))
        .map((sms) => sms.id)
        .join(','),
    [items]
  )

  useEffect(() => {
    if (!pendingIdsKey) return
    const ids = pendingIdsKey.split(',').filter(Boolean)
    let cancelled = false

    const syncRows = async () => {
      try {
        const token = localStorage.getItem('token')
        const response = await fetch('/api/user/sms/history/sync-pending', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ ids }),
        })
        if (!response.ok || cancelled) return
        const data = await response.json()
        if (!cancelled && Array.isArray(data.updates) && data.updates.length > 0) {
          applyLocalPatches(data.updates)
        }
      } catch {
        // ignore background sync errors
      }
    }

    const initial = setTimeout(syncRows, 1500)
    const interval = setInterval(syncRows, 8000)
    return () => {
      cancelled = true
      clearTimeout(initial)
      clearInterval(interval)
    }
  }, [pendingIdsKey, applyLocalPatches])

  const summaryLabel = useMemo(() => {
    if (counts.total === 0) return 'No pending or failed SMS'
    const parts: string[] = []
    if (counts.pending > 0) parts.push(`${counts.pending} pending`)
    if (counts.failed > 0) parts.push(`${counts.failed} failed`)
    return parts.join(' · ')
  }, [counts])

  const runAction = async (sms: ActionableSms, action: ActionKind) => {
    setBusyId(sms.id)
    setBusyAction(action)
    try {
      const token = localStorage.getItem('token')
      const response = await fetch(`/api/user/sms-fallback/${sms.id}/${action}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      })
      const data = await response.json()
      if (!response.ok) {
        throw new Error(data.error || 'Action failed')
      }
      toast({
        title: action === 'retry-provider' ? 'Retrying via Sender ID' : 'Queued for phone gateway',
        description: data.message || 'Retry started.',
      })

      // Optimistic per-message patch — no section reload
      const optimistic: Partial<ActionableSms> & { id: string } = {
        id: sms.id,
        status: action === 'retry-provider' ? 'retrying' : 'queued',
        displayStatus:
          action === 'retry-provider' ? 'Retrying Provider' : 'Queued for Phone',
        fallbackStatus:
          action === 'retry-provider' ? 'retrying_provider' : 'queued_for_phone',
        providerRetryAttempted:
          action === 'retry-provider' ? true : sms.providerRetryAttempted,
      }
      applyLocalPatches([optimistic])

      // Confirm with a targeted sync for this id only
      try {
        const syncRes = await fetch('/api/user/sms/history/sync-pending', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ ids: [sms.id] }),
        })
        if (syncRes.ok) {
          const syncData = await syncRes.json()
          if (Array.isArray(syncData.updates) && syncData.updates.length > 0) {
            applyLocalPatches(syncData.updates)
          }
        }
      } catch {
        // keep optimistic patch
      }
    } catch (err) {
      toast({
        title: 'Retry failed',
        description: err instanceof Error ? err.message : 'Could not start retry',
        variant: 'destructive',
      })
    } finally {
      setBusyId(null)
      setBusyAction(null)
    }
  }

  const handleMarkAllCompleted = async () => {
    if (
      !confirm(
        'Mark ALL pending/failed SMS as completed and clear the entire phone fallback queue?\n\nThis applies to every undelivered message — not just what is visible here. This cannot be undone.'
      )
    ) {
      return
    }
    if (!confirm('Final confirmation: mark everything completed and start fresh?')) {
      return
    }

    setMarkingCompleted(true)
    try {
      const token = localStorage.getItem('token')
      const response = await fetch('/api/user/sms/history/mark-completed', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ view: 'all', clearQueue: true }),
      })
      const data = await response.json()
      if (!response.ok) {
        throw new Error(data.error || 'Failed to mark completed')
      }

      const markedIds: string[] = Array.isArray(data.ids) ? data.ids : items.map((s) => s.id)
      const patches = markedIds.map((id) => ({
        id,
        status: 'delivered',
        displayStatus: 'Completed',
        fallbackStatus: 'cancelled',
      }))
      onMessagePatched?.(patches, { adjustStats: !data.stats })
      if (data.stats) {
        onDeliveryStats?.(data.stats, data.failureInsights || [])
      }

      setItems([])
      setCounts({ pending: 0, failed: 0, total: 0 })

      toast({
        title: 'Marked as completed',
        description: data.message || `Marked ${data.markedCount ?? markedIds.length} SMS as completed.`,
      })

      await fetchActionable(true)
    } catch (err) {
      toast({
        title: 'Could not mark completed',
        description: err instanceof Error ? err.message : 'Try again.',
        variant: 'destructive',
      })
    } finally {
      setMarkingCompleted(false)
    }
  }

  const handleRetryAll = async (channel: RetryChannel, targetView: ViewFilter) => {
    const targetLabel =
      targetView === 'all' ? 'pending + failed' : targetView === 'pending' ? 'pending' : 'failed'
    const channelLabel =
      channel === 'provider' ? 'HostPinnacle / Sender ID (API)' : 'Android phone gateway'
    const busyKey = `${targetView}:${channel}`

    if (
      !confirm(
        `Retry ALL ${targetLabel} SMS via ${channelLabel}?\n\nUp to 500 messages will be retried.`
      )
    ) {
      return
    }

    setRetryingAll(true)
    setBulkBusy(busyKey)
    setView(targetView)
    try {
      const token = localStorage.getItem('token')
      const response = await fetch('/api/user/sms-fallback/retry-all', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          channel,
          view: targetView,
          limit: 500,
        }),
      })
      const data = await response.json()
      if (!response.ok) {
        throw new Error(data.error || 'Bulk retry failed')
      }

      toast({
        title: data.started ? 'Retry running in background' : 'Retry all',
        description:
          data.message ||
          (data.started
            ? `Started ${data.attempted ?? 0} SMS — they will send shortly. Refresh history in a minute.`
            : `Retried ${data.succeeded ?? 0} message(s).`),
      })

      const patches = items.map((sms) => ({
        id: sms.id,
        status: channel === 'provider' ? 'retrying' : 'queued',
        displayStatus: channel === 'provider' ? 'Retrying Provider' : 'Queued for Phone',
        fallbackStatus: channel === 'provider' ? 'retrying_provider' : 'queued_for_phone',
        providerRetryAttempted: channel === 'provider' ? true : sms.providerRetryAttempted,
      }))
      applyLocalPatches(patches)
      // Don't block the spinner on a full reload — background sends continue either way
      void fetchActionable(true)
    } catch (err) {
      toast({
        title: 'Retry all failed',
        description: err instanceof Error ? err.message : 'Could not start bulk retry',
        variant: 'destructive',
      })
    } finally {
      setRetryingAll(false)
      setBulkBusy(null)
    }
  }

  const handleClearEntireQueue = async () => {
    if (
      !confirm(
        'Clear the ENTIRE phone fallback queue?\n\nThis permanently deletes ALL phone gateway jobs for your account. Pending/failed SMS in history are left as-is unless you also use Mark All Completed.'
      )
    ) {
      return
    }
    if (!confirm('Final confirmation: wipe every phone fallback job?')) {
      return
    }

    setClearingQueue(true)
    try {
      const token = localStorage.getItem('token')
      const response = await fetch('/api/user/sms-gateway/clear-queue', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ markCompleted: false }),
      })
      const data = await response.json()
      if (!response.ok) {
        throw new Error(data.error || 'Failed to clear queue')
      }
      toast({ title: 'Queue cleared', description: data.message })
      await fetchActionable(true)
    } catch (err) {
      toast({
        title: 'Could not clear queue',
        description: err instanceof Error ? err.message : 'Try again.',
        variant: 'destructive',
      })
    } finally {
      setClearingQueue(false)
    }
  }

  return (
    <Card className="overflow-hidden rounded-[18px] border border-[#E2E8F0] bg-white shadow-sm">
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className="flex flex-col gap-3 border-b border-[#E2E8F0] bg-gradient-to-r from-[#FFF7ED] via-white to-[#ECFDF5] px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5">
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="group flex min-w-0 flex-1 items-start gap-3 text-left"
            >
              <span className="mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-white shadow-sm ring-1 ring-[#E2E8F0]">
                <AlertTriangle className="h-5 w-5 text-amber-600" />
              </span>
              <span className="min-w-0">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="text-base font-semibold text-[#0F172A]">
                    Pending & Failed SMS
                  </span>
                  {counts.total > 0 && (
                    <Badge className="rounded-full bg-[#0F172A] px-2 py-0.5 text-[11px] font-medium text-white hover:bg-[#0F172A]">
                      {counts.total}
                    </Badge>
                  )}
                </span>
                <span className="mt-0.5 block text-sm text-[#64748B]">
                  Retry undelivered messages via your Sender ID or Android phone gateway.
                </span>
                <span className="mt-1 block text-xs font-medium text-[#94A3B8] sm:hidden">
                  {summaryLabel}
                </span>
              </span>
              <ChevronDown
                className={cn(
                  'mt-2 h-5 w-5 shrink-0 text-[#64748B] transition-transform duration-200',
                  open && 'rotate-180'
                )}
              />
            </button>
          </CollapsibleTrigger>

          <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
            <span className="hidden text-xs font-medium text-[#64748B] sm:inline">
              {displayFailed} failed · {displayPending} pending
            </span>
            <select
              value={view}
              onChange={(e) => setView(e.target.value as ViewFilter)}
              className="h-10 min-w-[9.5rem] rounded-xl border border-[#E2E8F0] bg-white px-3 text-sm text-[#0F172A] shadow-sm focus:border-[#2F9B73] focus:outline-none focus:ring-2 focus:ring-[#2F9B73]/20"
              aria-label="Filter pending and failed SMS"
            >
              <option value="all">All ({counts.total})</option>
              <option value="pending">Pending ({counts.pending})</option>
              <option value="failed">Failed ({counts.failed})</option>
            </select>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={handleClearEntireQueue}
              disabled={loading || markingCompleted || clearingQueue || retryingAll}
              className="h-10 rounded-xl border border-red-200 bg-white px-3 text-xs font-medium text-red-600 hover:bg-red-50 disabled:opacity-50"
              title="Delete all phone fallback queue jobs"
            >
              {clearingQueue ? (
                <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
              ) : (
                <Trash2 className="mr-1.5 h-4 w-4" />
              )}
              {clearingQueue ? 'Clearing…' : 'Clear Queue'}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={handleMarkAllCompleted}
              disabled={
                loading ||
                markingCompleted ||
                clearingQueue ||
                retryingAll ||
                displayFailed + displayPending === 0
              }
              className="h-10 rounded-xl border border-emerald-200 bg-white px-3 text-xs font-medium text-emerald-700 hover:bg-emerald-50 disabled:opacity-50"
              title="Mark all pending/failed SMS as completed and clear phone fallback queue"
            >
              {markingCompleted ? (
                <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
              ) : (
                <CheckCircle2 className="mr-1.5 h-4 w-4" />
              )}
              {markingCompleted ? 'Marking…' : 'Mark All Completed'}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => fetchActionable(true)}
              disabled={loading || markingCompleted || clearingQueue || retryingAll}
              className="h-10 rounded-xl border border-[#E2E8F0] bg-white px-3 text-[#2F9B73] hover:bg-[#ECFDF5]"
            >
              <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} />
            </Button>
          </div>
        </div>

        <CollapsibleContent>
          <div className="space-y-4 px-4 py-4 sm:px-5">
            {/* Always-visible bulk retry controls */}
            <div className="grid gap-3 md:grid-cols-2">
              <div className="rounded-2xl border border-red-200 bg-red-50/60 p-4">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <div>
                    <p className="text-sm font-semibold text-red-800">Retry all failed</p>
                    <p className="text-xs text-red-700/80">
                      {displayFailed} failed SMS — resend via API or phone gateway
                    </p>
                  </div>
                  <Badge className="rounded-full bg-red-600 text-white hover:bg-red-600">
                    {displayFailed}
                  </Badge>
                </div>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <Button
                    type="button"
                    size="sm"
                    disabled={retryingAll || displayFailed === 0}
                    onClick={() => void handleRetryAll('provider', 'failed')}
                    className="h-10 flex-1 rounded-xl bg-[#2F9B73] text-xs font-medium text-white hover:bg-[#267D5E] disabled:opacity-50"
                  >
                    {bulkBusy === 'failed:provider' ? (
                      <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                    ) : (
                      <Radio className="mr-1.5 h-4 w-4" />
                    )}
                    Via Sender ID / API
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={retryingAll || displayFailed === 0}
                    onClick={() => void handleRetryAll('phone', 'failed')}
                    className="h-10 flex-1 rounded-xl border border-[#E2E8F0] bg-white text-xs font-medium text-[#0F172A] hover:bg-white disabled:opacity-50"
                  >
                    {bulkBusy === 'failed:phone' ? (
                      <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                    ) : (
                      <Phone className="mr-1.5 h-4 w-4 text-[#2F9B73]" />
                    )}
                    Via Phone Gateway
                  </Button>
                </div>
              </div>

              <div className="rounded-2xl border border-amber-200 bg-amber-50/60 p-4">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <div>
                    <p className="text-sm font-semibold text-amber-900">Retry all pending</p>
                    <p className="text-xs text-amber-800/80">
                      {displayPending} pending SMS — trigger via API or phone gateway
                    </p>
                  </div>
                  <Badge className="rounded-full bg-amber-600 text-white hover:bg-amber-600">
                    {displayPending}
                  </Badge>
                </div>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <Button
                    type="button"
                    size="sm"
                    disabled={retryingAll || displayPending === 0}
                    onClick={() => void handleRetryAll('provider', 'pending')}
                    className="h-10 flex-1 rounded-xl bg-[#2F9B73] text-xs font-medium text-white hover:bg-[#267D5E] disabled:opacity-50"
                  >
                    {bulkBusy === 'pending:provider' ? (
                      <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                    ) : (
                      <Radio className="mr-1.5 h-4 w-4" />
                    )}
                    Via Sender ID / API
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={retryingAll || displayPending === 0}
                    onClick={() => void handleRetryAll('phone', 'pending')}
                    className="h-10 flex-1 rounded-xl border border-[#E2E8F0] bg-white text-xs font-medium text-[#0F172A] hover:bg-white disabled:opacity-50"
                  >
                    {bulkBusy === 'pending:phone' ? (
                      <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                    ) : (
                      <Phone className="mr-1.5 h-4 w-4 text-[#2F9B73]" />
                    )}
                    Via Phone Gateway
                  </Button>
                </div>
              </div>
            </div>

            {loading ? (
              <div className="flex items-center justify-center gap-2 py-10 text-sm text-[#64748B]">
                <Loader2 className="h-4 w-4 animate-spin" />
                Loading messages…
              </div>
            ) : items.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-[#E2E8F0] bg-[#F8FAFC] px-4 py-10 text-center">
                <Clock className="mx-auto mb-2 h-8 w-8 text-[#CBD5E1]" />
                <p className="text-sm font-medium text-[#334155]">All clear</p>
                <p className="mt-1 text-xs text-[#94A3B8]">
                  No {view === 'all' ? 'pending or failed' : view} SMS right now.
                </p>
              </div>
            ) : (
              <ul className="divide-y divide-[#F1F5F9]">
                {items.map((sms) => {
                  const senderOk = canRetryViaSenderId(sms)
                  const phoneOk = canRetryViaPhone(sms)
                  const phoneAction = phoneActionFor(sms)
                  const rowBusy = busyId === sms.id

                  return (
                    <li
                      key={sms.id}
                      className="flex flex-col gap-3 py-4 first:pt-2 last:pb-2 lg:flex-row lg:items-center lg:justify-between"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-[#0F172A]">{sms.recipient}</span>
                          <Badge
                            variant="outline"
                            className={cn(
                              'rounded-full border px-2 py-0 text-[11px] font-medium',
                              statusTone(sms)
                            )}
                          >
                            {isFailedSms(sms) ? (
                              <XCircle className="mr-1 h-3 w-3" />
                            ) : (
                              <Clock className="mr-1 h-3 w-3" />
                            )}
                            {sms.displayStatus || sms.status}
                          </Badge>
                          <span className="text-xs text-[#94A3B8]">{sms.time}</span>
                        </div>
                        <p className="mt-1 text-xs text-[#64748B]">
                          Sender ID:{' '}
                          <span className="font-medium text-[#334155]">{sms.senderId}</span>
                        </p>
                        <p className="mt-1 line-clamp-2 text-sm text-[#475569]">{sms.message}</p>
                        {sms.failureReason && (
                          <p className="mt-1 text-xs text-red-600">{sms.failureReason}</p>
                        )}
                      </div>

                      <div className="flex flex-col gap-2 sm:flex-row sm:items-center lg:shrink-0">
                        <Button
                          type="button"
                          size="sm"
                          disabled={!senderOk || rowBusy}
                          onClick={() => runAction(sms, 'retry-provider')}
                          className="h-9 rounded-xl bg-[#2F9B73] px-3 text-xs font-medium text-white hover:bg-[#267D5E] disabled:opacity-50"
                          title={
                            senderOk
                              ? `Resend via Sender ID ${sms.senderId}`
                              : 'Sender ID retry already used or in progress'
                          }
                        >
                          {rowBusy && busyAction === 'retry-provider' ? (
                            <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Radio className="mr-1.5 h-3.5 w-3.5" />
                          )}
                          Retry via Sender ID
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          disabled={!phoneOk || rowBusy}
                          onClick={() => runAction(sms, phoneAction)}
                          className="h-9 rounded-xl border border-[#E2E8F0] bg-white px-3 text-xs font-medium text-[#0F172A] hover:bg-[#F8FAFC] disabled:opacity-50"
                          title={
                            phoneOk
                              ? 'Send through Android phone gateway'
                              : 'Already queued or sending via phone'
                          }
                        >
                          {rowBusy &&
                          (busyAction === 'queue-phone' || busyAction === 'retry-phone') ? (
                            <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Phone className="mr-1.5 h-3.5 w-3.5 text-[#2F9B73]" />
                          )}
                          Retry via Phone Gateway
                        </Button>
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </Card>
  )
})
