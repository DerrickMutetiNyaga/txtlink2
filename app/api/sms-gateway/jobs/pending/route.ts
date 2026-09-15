import { NextRequest } from 'next/server'
import connectDB from '@/lib/db/connect'
import { SmsFallbackJob, SmsMessage, ISmsMessage } from '@/lib/db/models'
import {
  validateGatewayDevice,
  gatewayAuthErrorResponse,
} from '@/lib/services/sms-gateway/auth'
import { isSmsFullyDelivered } from '@/lib/services/sms-fallback/is-fully-delivered'
import { logGatewayJobAction } from '@/lib/services/sms-gateway/job-logger'
import { isPhoneDeliveredFallbackStatus } from '@/lib/services/sms-fallback/phone-status'
import { schedulePendingQueueMaintenance } from '@/lib/services/sms-gateway/claim-recovery'
import { clampPendingJobLimit, pendingClaimAttemptBudget } from '@/lib/services/sms-gateway/pending-query'
import {
  atomicClaimNextPendingJob,
  formatClaimedJobForAndroid,
  releaseClaimedJobToPending,
  resolveAssignedSubscriptionIdFromParams,
} from '@/lib/services/sms-gateway/atomic-claim'
import { recordGatewayConnectionDiagnostic } from '@/lib/services/sms-gateway/diagnostics'
import { elapsedMs, jsonWithGatewayTiming, nowMs } from '@/lib/services/sms-gateway/timing'
import { getClaimLeaseSeconds } from '@/lib/services/sms-gateway/claim-lease'
import { fireAndForget } from '@/lib/services/sms-gateway/side-effects'
import { logGatewayTiming } from '@/lib/services/sms-gateway/metrics'

const ROUTE = 'GET /api/sms-gateway/jobs/pending'

const ORIGINAL_SMS_ELIGIBILITY_PROJECTION =
  'status deliveryStatus fallbackStatus deliveredAt' as const

/**
 * Atomic pending acquisition:
 * for each slot in the batch, findOneAndUpdate one eligible pending job → CLAIMED_FOR_PHONE.
 * Concurrent polls cannot claim the same job.
 *
 * Maintenance (expired reclaim) is throttled and not awaited.
 * Test jobs skip SmsMessage lookups.
 */
export async function GET(request: NextRequest) {
  const startedAt = nowMs()
  let dbMs = 0
  let claimMs = 0
  let deviceId: unknown = null
  let gatewayDeviceIdHeader: string | null = request.headers.get('x-gateway-device-id')

  try {
    const auth = await validateGatewayDevice(request, { route: ROUTE })
    if (!auth.ok) {
      const totalMs = elapsedMs(startedAt)
      fireAndForget(
        recordGatewayConnectionDiagnostic({
          deviceId: null,
          route: ROUTE,
          httpStatus: auth.status,
          durationMs: totalMs,
          dbQueryDurationMs: dbMs,
          jobsReturned: 0,
          kind: 'pending',
          gatewayDeviceIdHeader,
        })
      )
      return gatewayAuthErrorResponse(auth)
    }

    deviceId = auth.device._id
    const claimedByDeviceId = String(auth.device._id)
    gatewayDeviceIdHeader =
      auth.identity.deviceId || request.headers.get('x-gateway-device-id')

    await connectDB()

    if (auth.device.requiresTopUp) {
      const totalMs = elapsedMs(startedAt)
      logGatewayTiming({ metric: 'pendingRouteMs', ms: totalMs, jobs: 0, httpStatus: 200 })
      fireAndForget(
        recordGatewayConnectionDiagnostic({
          deviceId,
          route: ROUTE,
          httpStatus: 200,
          durationMs: totalMs,
          dbQueryDurationMs: dbMs,
          jobsReturned: 0,
          kind: 'pending',
          gatewayDeviceIdHeader,
        })
      )
      return jsonWithGatewayTiming(
        {
          success: true,
          jobs: [],
          gatewayPaused: true,
          requiresTopUp: true,
          message: 'Phone gateway paused — reload SMS bundle or airtime on the device',
          timing: { dbMs, claimMs, totalMs, pendingRouteMs: totalMs },
          claimLeaseSeconds: getClaimLeaseSeconds(),
        },
        200,
        { db: dbMs, claim: claimMs, total: totalMs }
      )
    }

    const { searchParams } = new URL(request.url)
    const limit = clampPendingJobLimit(searchParams.get('limit'))
    const userId = auth.device.userId
    const assignedSubscriptionId = resolveAssignedSubscriptionIdFromParams(searchParams)

    schedulePendingQueueMaintenance(userId)

    const activeJobs = []
    const excludeJobIds: unknown[] = []
    const budget = pendingClaimAttemptBudget(limit)

    for (let i = 0; i < budget && activeJobs.length < limit; i++) {
      const claimStart = nowMs()
      const job = await atomicClaimNextPendingJob({
        userId,
        deviceId: claimedByDeviceId,
        deviceName: auth.device.boundDeviceName,
        simLabel: auth.device.boundSimLabel,
        assignedSubscriptionId,
        excludeJobIds,
      })
      const thisClaimMs = elapsedMs(claimStart)
      claimMs += thisClaimMs
      dbMs += thisClaimMs

      if (!job) break

      excludeJobIds.push(job._id)

      if (!job.isTest && job.originalSmsId && !String(job.originalSmsId).startsWith('test_')) {
        const lookupStart = nowMs()
        const sms = await SmsMessage.findById(job.originalSmsId)
          .select(ORIGINAL_SMS_ELIGIBILITY_PROJECTION)
          .lean()
        dbMs += elapsedMs(lookupStart)

        if (!sms) {
          await SmsFallbackJob.findOneAndUpdate(
            { _id: job._id, status: 'claimed', claimToken: job.claimToken },
            {
              $set: {
                status: 'cancelled',
                phoneStatus: 'cancelled',
                canonicalStatus: 'CANCELLED',
                cancelReason: 'Original SMS not found',
                cancelledAt: new Date(),
              },
              $unset: {
                claimToken: 1,
                attemptId: 1,
                claimExpiresAt: 1,
              },
            }
          )
          continue
        }

        const smsDoc = sms as Pick<
          ISmsMessage,
          'status' | 'deliveryStatus' | 'fallbackStatus' | 'deliveredAt'
        >
        if (isSmsFullyDelivered(smsDoc) || isPhoneDeliveredFallbackStatus(smsDoc.fallbackStatus)) {
          await SmsFallbackJob.findOneAndUpdate(
            { _id: job._id, status: 'claimed' },
            {
              $set: {
                status: 'cancelled',
                phoneStatus: 'cancelled',
                canonicalStatus: 'CANCELLED',
                cancelReason: 'Original SMS delivered before phone fallback',
                cancelledAt: new Date(),
              },
              $unset: {
                claimToken: 1,
                attemptId: 1,
                claimExpiresAt: 1,
                claimedAt: 1,
                claimedByDeviceId: 1,
              },
            }
          )
          continue
        }

        fireAndForget(
          SmsMessage.findByIdAndUpdate(job.originalSmsId, {
            fallbackStatus: 'sending_via_phone',
          }),
          'sms-gateway-sms-projection'
        )
      }

      if (!job.message?.trim()) {
        await releaseClaimedJobToPending(job._id, job.claimToken || '', 'released_empty_message')
        continue
      }

      activeJobs.push(formatClaimedJobForAndroid(job))
    }

    const totalMs = elapsedMs(startedAt)
    logGatewayTiming({
      metric: 'pendingRouteMs',
      ms: totalMs,
      jobs: activeJobs.length,
      httpStatus: 200,
    })
    logGatewayTiming({
      metric: 'claimMs',
      ms: claimMs,
      jobs: activeJobs.length,
      httpStatus: 200,
    })

    fireAndForget(
      recordGatewayConnectionDiagnostic({
        deviceId,
        route: ROUTE,
        httpStatus: 200,
        durationMs: totalMs,
        dbQueryDurationMs: dbMs,
        jobsReturned: activeJobs.length,
        kind: 'pending',
        gatewayDeviceIdHeader,
      })
    )

    logGatewayJobAction({
      route: ROUTE,
      jobId: '-',
      deviceName: auth.device.boundDeviceName,
      responseCode: 200,
      message: `Atomically claimed ${activeJobs.length} jobs`,
      extra: {
        returned: activeJobs.length,
        limit,
        dbMs,
        claimMs,
        totalMs,
        pendingRouteMs: totalMs,
        claimLeaseSeconds: getClaimLeaseSeconds(),
      },
    })

    return jsonWithGatewayTiming(
      {
        success: true,
        jobs: activeJobs,
        claimLeaseSeconds: getClaimLeaseSeconds(),
        timing: { dbMs, claimMs, totalMs, pendingRouteMs: totalMs },
      },
      200,
      { db: dbMs, claim: claimMs, total: totalMs }
    )
  } catch (error: unknown) {
    console.error('SMS gateway pending jobs error:', error instanceof Error ? error.message : error)
    const totalMs = elapsedMs(startedAt)
    logGatewayTiming({ metric: 'pendingRouteMs', ms: totalMs, jobs: 0, httpStatus: 500 })
    fireAndForget(
      recordGatewayConnectionDiagnostic({
        deviceId,
        route: ROUTE,
        httpStatus: 500,
        durationMs: totalMs,
        dbQueryDurationMs: dbMs,
        jobsReturned: 0,
        kind: 'pending',
        gatewayDeviceIdHeader,
      })
    )
    return jsonWithGatewayTiming(
      { success: false, message: 'Internal server error', timing: { dbMs, claimMs, totalMs } },
      500,
      { db: dbMs, claim: claimMs, total: totalMs }
    )
  }
}
