import { NextRequest, NextResponse } from 'next/server'
import connectDB from '@/lib/db/connect'
import { SmsFallbackJob } from '@/lib/db/models'
import { requireAuth } from '@/lib/auth/middleware'
import {
  ACTIVE_FALLBACK_JOB_STATUSES,
  COMPLETED_FALLBACK_JOB_STATUSES,
} from '@/lib/services/sms-fallback/phone-status'
import {
  cleanupOldFallbackJobsForUser,
  FALLBACK_QUEUE_DEFAULT_PAGE_SIZE,
  FALLBACK_QUEUE_PAGE_SIZE_OPTIONS,
  resolveUserFallbackRetentionDays,
} from '@/lib/services/sms-fallback/job-cleanup'
import { loadPhoneQueueSummary, safeErrorCategory } from '@/lib/services/sms-gateway/queue-summary'
import { fireAndForget } from '@/lib/services/sms-gateway/side-effects'
import mongoose from 'mongoose'

const lastCleanupByUser = new Map<string, number>()
const CLEANUP_MIN_INTERVAL_MS = 10 * 60 * 1000

const QUEUE_JOB_PROJECTION = {
  originalSmsId: 1,
  recipientPhone: 1,
  message: 1,
  source: 1,
  originalStatus: 1,
  retryStatus: 1,
  status: 1,
  phoneStatus: 1,
  canonicalStatus: 1,
  attempts: 1,
  maxAttempts: 1,
  isTest: 1,
  createdAt: 1,
  updatedAt: 1,
  sendingAt: 1,
  submissionStartedAt: 1,
  sentAt: 1,
  deliveredAt: 1,
  failedAt: 1,
  deviceName: 1,
  simLabel: 1,
  failureReason: 1,
  failureCode: 1,
  resetReason: 1,
  lockedBy: 1,
  claimedByDeviceId: 1,
} as const

function scheduleThrottledCleanup(
  userId: mongoose.Types.ObjectId,
  retentionDays: number
): void {
  const key = String(userId)
  const now = Date.now()
  const last = lastCleanupByUser.get(key) || 0
  if (now - last < CLEANUP_MIN_INTERVAL_MS) return
  lastCleanupByUser.set(key, now)
  fireAndForget(
    cleanupOldFallbackJobsForUser(userId, retentionDays),
    'sms-fallback-queue-cleanup'
  )
}

export async function GET(request: NextRequest) {
  try {
    await connectDB()
    const user = requireAuth(request)
    const userId = new mongoose.Types.ObjectId(user.userId)

    const { searchParams } = new URL(request.url)
    const filter = searchParams.get('filter') || 'active'
    const page = Math.max(1, parseInt(searchParams.get('page') || '1', 10) || 1)
    const requestedLimit = parseInt(
      searchParams.get('limit') || String(FALLBACK_QUEUE_DEFAULT_PAGE_SIZE),
      10
    )
    const allowed = FALLBACK_QUEUE_PAGE_SIZE_OPTIONS as readonly number[]
    const limit = allowed.includes(requestedLimit)
      ? requestedLimit
      : FALLBACK_QUEUE_DEFAULT_PAGE_SIZE

    const retentionDays = await resolveUserFallbackRetentionDays(userId)
    scheduleThrottledCleanup(userId, retentionDays)

    let statusFilter: Record<string, unknown> = {}
    if (filter === 'active') {
      statusFilter = { status: { $in: [...ACTIVE_FALLBACK_JOB_STATUSES] } }
    } else if (filter === 'completed') {
      statusFilter = { status: { $in: [...COMPLETED_FALLBACK_JOB_STATUSES] } }
    }

    const query = { userId, ...statusFilter }
    const skip = (page - 1) * limit

    const [total, jobs, summary] = await Promise.all([
      SmsFallbackJob.countDocuments(query),
      SmsFallbackJob.find(query)
        .select(QUEUE_JOB_PROJECTION)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      loadPhoneQueueSummary(userId),
    ])

    const totalPages = Math.max(1, Math.ceil(total / limit))

    return NextResponse.json({
      success: true,
      filter,
      retentionDays,
      maxRetentionDays: 3,
      summary,
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      },
      jobs: jobs.map((job) => ({
        id: String(job._id),
        originalSmsId: job.originalSmsId,
        recipientPhone: job.recipientPhone,
        message:
          typeof job.message === 'string' && job.message.length > 120
            ? `${job.message.slice(0, 117)}…`
            : job.message,
        source: job.source || (job.isTest ? 'test' : 'dashboard'),
        originalStatus: job.originalStatus,
        retryStatus: job.retryStatus,
        status: job.status,
        phoneStatus: job.phoneStatus || job.status,
        canonicalStatus: job.canonicalStatus || null,
        attempts: job.attempts,
        maxAttempts: job.maxAttempts ?? 3,
        isTest: Boolean(job.isTest),
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
        sendingAt: job.sendingAt,
        submissionStartedAt: job.submissionStartedAt,
        sentAt: job.sentAt,
        deliveredAt: job.deliveredAt,
        failedAt: job.failedAt,
        deviceName: job.deviceName,
        simLabel: job.simLabel,
        failureReason: job.failureReason,
        failureCode: job.failureCode,
        resetReason: job.resetReason,
        lockedBy: job.lockedBy,
        errorCategory: safeErrorCategory(job.failureCode, job.failureReason),
      })),
    })
  } catch (error: any) {
    if (error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
