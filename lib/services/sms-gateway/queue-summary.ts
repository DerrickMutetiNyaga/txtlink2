import { SmsFallbackJob } from '@/lib/db/models'

export const PHONE_QUEUE_STATUS_KEYS = [
  'pending',
  'claimed',
  'sending',
  'sent',
  'delivered',
  'submission_unknown',
  'failed',
  'blocked',
  'cancelled',
] as const

export type PhoneQueueStatusKey = (typeof PHONE_QUEUE_STATUS_KEYS)[number]

export interface PhoneQueueSummary {
  pending: number
  claimed: number
  sending: number
  sent: number
  delivered: number
  submissionUnknown: number
  failed: number
  topUpRequired: number
  cancelled: number
  queueDepth: number
  oldestPendingAgeSeconds: number | null
  oldestPendingAt: string | null
  latestUpdateAt: string | null
}

function emptySummary(): PhoneQueueSummary {
  return {
    pending: 0,
    claimed: 0,
    sending: 0,
    sent: 0,
    delivered: 0,
    submissionUnknown: 0,
    failed: 0,
    topUpRequired: 0,
    cancelled: 0,
    queueDepth: 0,
    oldestPendingAgeSeconds: null,
    oldestPendingAt: null,
    latestUpdateAt: null,
  }
}

/**
 * One indexed aggregation for the Phone Fallback Queue dashboard.
 * Not used on Android gateway hot paths.
 */
export async function loadPhoneQueueSummary(userId: unknown): Promise<PhoneQueueSummary> {
  const rows = await SmsFallbackJob.aggregate<{
    _id: string
    count: number
    oldestCreatedAt: Date | null
    latestUpdatedAt: Date | null
  }>([
    { $match: { userId } },
    {
      $group: {
        _id: '$status',
        count: { $sum: 1 },
        oldestCreatedAt: { $min: '$createdAt' },
        latestUpdatedAt: { $max: '$updatedAt' },
      },
    },
  ])

  const summary = emptySummary()
  let latest: Date | null = null
  let oldestPending: Date | null = null

  for (const row of rows) {
    const count = row.count || 0
    switch (row._id) {
      case 'pending':
        summary.pending = count
        oldestPending = row.oldestCreatedAt || null
        break
      case 'claimed':
        summary.claimed = count
        break
      case 'sending':
        summary.sending = count
        break
      case 'sent':
        summary.sent = count
        break
      case 'delivered':
        summary.delivered = count
        break
      case 'submission_unknown':
        summary.submissionUnknown = count
        break
      case 'failed':
        summary.failed = count
        break
      case 'blocked':
        summary.topUpRequired = count
        break
      case 'cancelled':
        summary.cancelled = count
        break
      default:
        break
    }
    if (row.latestUpdatedAt && (!latest || row.latestUpdatedAt > latest)) {
      latest = row.latestUpdatedAt
    }
  }

  summary.queueDepth = summary.pending + summary.claimed + summary.sending + summary.submissionUnknown
  summary.oldestPendingAt = oldestPending ? oldestPending.toISOString() : null
  summary.oldestPendingAgeSeconds = oldestPending
    ? Math.max(0, Math.round((Date.now() - oldestPending.getTime()) / 1000))
    : null
  summary.latestUpdateAt = latest ? latest.toISOString() : null
  return summary
}

export function safeErrorCategory(failureCode?: string | null, failureReason?: string | null): string | null {
  const code = (failureCode || '').trim()
  if (code) return code.slice(0, 64)
  const reason = (failureReason || '').trim()
  if (!reason) return null
  if (/top.?up|airtime|bundle/i.test(reason)) return 'TOP_UP_REQUIRED'
  if (/timeout/i.test(reason)) return 'TIMEOUT'
  if (/permission/i.test(reason)) return 'PERMISSION'
  if (/radio|network|service/i.test(reason)) return 'RADIO'
  return 'PHONE_ERROR'
}
