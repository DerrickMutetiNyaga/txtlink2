import mongoose from 'mongoose'
import { SmsMessage, SMS_PENDING_STATUSES } from '@/lib/db/models'
import { FAILED_LIKE_STATUSES } from '@/lib/services/sms-history/constants'

export type DeliveryStatBucket = { count: number; percentage: number }

export type DeliveryStatsSnapshot = {
  delivered: DeliveryStatBucket
  failed: DeliveryStatBucket
  pending: DeliveryStatBucket
}

export type FailureInsight = { reason: string; count: number; percentage: number }

function percentage(count: number, total: number): number {
  return total > 0 ? Math.round((count / total) * 100) : 0
}

/** Same buckets as the SMS History Delivered / Failed / Pending cards. */
export function bucketStatusCounts(
  statusCounts: Record<string, number>,
  totalMessages: number
): DeliveryStatsSnapshot {
  const deliveredCount = statusCounts.delivered || 0
  const failedCount = FAILED_LIKE_STATUSES.reduce((sum, status) => sum + (statusCounts[status] || 0), 0)
  const pendingCount = SMS_PENDING_STATUSES.reduce((sum, status) => sum + (statusCounts[status] || 0), 0)

  return {
    delivered: { count: deliveredCount, percentage: percentage(deliveredCount, totalMessages) },
    failed: { count: failedCount, percentage: percentage(failedCount, totalMessages) },
    pending: { count: pendingCount, percentage: percentage(pendingCount, totalMessages) },
  }
}

export async function loadUserDeliverySnapshot(userId: mongoose.Types.ObjectId): Promise<{
  stats: DeliveryStatsSnapshot
  failureInsights: FailureInsight[]
}> {
  const [statsAgg, failureReasons, totalMessages] = await Promise.all([
    SmsMessage.aggregate([
      { $match: { userId } },
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ]),
    SmsMessage.aggregate([
      { $match: { userId, status: { $in: [...FAILED_LIKE_STATUSES] } } },
      {
        $group: {
          _id: { $ifNull: ['$deliveryCause', '$errorMessage'] },
          count: { $sum: 1 },
        },
      },
      { $sort: { count: -1 } },
      { $limit: 5 },
    ]),
    SmsMessage.countDocuments({ userId }),
  ])

  const statusCounts: Record<string, number> = {}
  for (const stat of statsAgg) {
    statusCounts[String(stat._id)] = stat.count
  }

  const failureInsights = failureReasons.map((reason) => {
    const base = reason._id || 'Unknown error'
    return {
      reason:
        base === 'Unknown error'
          ? 'Unknown error from SMS gateway (check number format, sender ID, or gateway credentials)'
          : base,
      count: reason.count as number,
      percentage: percentage(reason.count as number, totalMessages),
    }
  })

  return {
    stats: bucketStatusCounts(statusCounts, totalMessages),
    failureInsights,
  }
}
