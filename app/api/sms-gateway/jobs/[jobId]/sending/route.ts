import { NextRequest, NextResponse } from 'next/server'
import connectDB from '@/lib/db/connect'
import { SmsFallbackJob, SmsMessage } from '@/lib/db/models'
import {
  validateGatewayDevice,
  gatewayAuthErrorResponse,
} from '@/lib/services/sms-gateway/auth'
import { logGatewayJobAction } from '@/lib/services/sms-gateway/job-logger'
import {
  isTerminalFallbackJobStatus,
  parseGatewayJobId,
} from '@/lib/services/sms-gateway/job-lifecycle'
import { computeClaimExpiresAt } from '@/lib/services/sms-gateway/claim-lease'
import { recordGatewayConnectionDiagnostic } from '@/lib/services/sms-gateway/diagnostics'
import { elapsedMs, jsonWithGatewayTiming, nowMs } from '@/lib/services/sms-gateway/timing'
import { toCanonicalStatus } from '@/lib/services/sms-gateway/canonical-status'
import { fireAndForget } from '@/lib/services/sms-gateway/side-effects'
import { logGatewayTiming } from '@/lib/services/sms-gateway/metrics'
import { isValidSmsMessageId } from '@/lib/services/sms-gateway/phone-status-routes'

type RouteContext = { params: Promise<{ jobId: string }> }

const ROUTE = 'POST /api/sms-gateway/jobs/[jobId]/sending'

const SENDING_ACK_PROJECTION = {
  status: 1,
  canonicalStatus: 1,
  attemptId: 1,
  claimToken: 1,
  attempts: 1,
  claimExpiresAt: 1,
  serverRevision: 1,
  isTest: 1,
  originalSmsId: 1,
  claimedByDeviceId: 1,
  lockedBy: 1,
  deviceName: 1,
} as const

/**
 * Mark modem submission started (CLAIMED → SUBMISSION_STARTED).
 * Success path is a single findOneAndUpdate. Does not $inc attempts.
 */
export async function POST(request: NextRequest, context: RouteContext) {
  const { jobId: rawJobId } = await context.params
  const jobId = parseGatewayJobId(rawJobId)
  const startedAt = nowMs()
  let deviceId: unknown = null
  let gatewayDeviceIdHeader: string | null = request.headers.get('x-gateway-device-id')

  try {
    const body = await request.json().catch(() => ({}))
    const deviceName = body.deviceName || ''
    const simLabel = body.simLabel || ''
    const claimToken = typeof body.claimToken === 'string' ? body.claimToken : null
    const attemptId = typeof body.attemptId === 'string' ? body.attemptId : null
    const legacyMode = !claimToken && !attemptId

    const auth = await validateGatewayDevice(request, {
      route: ROUTE,
      body: { deviceName, simLabel, deviceId: body.deviceId },
    })
    if (!auth.ok) {
      logGatewayJobAction({
        route: ROUTE,
        jobId: rawJobId,
        deviceName,
        responseCode: auth.status,
        message: auth.message,
        extra: { code: auth.code },
      })
      return gatewayAuthErrorResponse(auth)
    }

    deviceId = auth.device._id
    const lockedBy = String(auth.device._id)
    gatewayDeviceIdHeader =
      (typeof body.deviceId === 'string' ? body.deviceId : null) ||
      auth.identity.deviceId ||
      gatewayDeviceIdHeader

    if (auth.device.requiresTopUp) {
      return NextResponse.json(
        {
          success: false,
          code: 'GATEWAY_REQUIRES_TOPUP',
          message: 'Phone gateway paused — reload SMS bundle or airtime before claiming jobs',
        },
        { status: 403 }
      )
    }

    if (!jobId) {
      return NextResponse.json({ success: false, message: 'Invalid job ID' }, { status: 400 })
    }

    await connectDB()

    const now = new Date()
    const claimExpiresAt = computeClaimExpiresAt(now)

    const filter: Record<string, unknown> = {
      _id: jobId,
      userId: auth.device.userId,
    }

    if (!legacyMode) {
      if (!claimToken || !attemptId) {
        return NextResponse.json(
          {
            success: false,
            code: 'CLAIM_REQUIRED',
            message: 'claimToken and attemptId are required',
          },
          { status: 400 }
        )
      }
      filter.claimToken = claimToken
      filter.attemptId = attemptId
      filter.$and = [
        {
          $or: [
            { claimedByDeviceId: lockedBy },
            { lockedBy },
            { assignedDeviceId: lockedBy },
          ],
        },
        {
          $or: [
            { status: 'sending' },
            {
              status: 'claimed',
              $or: [{ claimExpiresAt: { $gt: now } }, { claimExpiresAt: null }],
            },
          ],
        },
      ]
    } else {
      filter.status = { $in: ['claimed', 'pending', 'sending'] }
      filter.$or = [
        { claimedByDeviceId: lockedBy },
        { lockedBy },
        { assignedDeviceId: lockedBy },
        { claimedByDeviceId: { $exists: false }, lockedBy: { $exists: false } },
        { claimedByDeviceId: null },
        { status: 'pending' },
      ]
    }

    const job = await SmsFallbackJob.findOneAndUpdate(
      filter,
      {
        $set: {
          status: 'sending',
          phoneStatus: 'sending',
          canonicalStatus: 'SUBMISSION_STARTED',
          sendingAt: now,
          submissionStartedAt: now,
          lockedAt: now,
          lockedBy,
          claimedByDeviceId: lockedBy,
          assignedDeviceId: lockedBy,
          claimExpiresAt,
          deviceId: lockedBy,
          deviceName: deviceName || auth.device.boundDeviceName,
          simLabel: simLabel || auth.device.boundSimLabel,
        },
        $inc: { serverRevision: 1 },
      },
      { new: true, projection: SENDING_ACK_PROJECTION }
    )

    if (job) {
      const totalMs = elapsedMs(startedAt)
      logGatewayTiming({
        metric: 'sendingAckMs',
        ms: totalMs,
        job: rawJobId,
        httpStatus: 200,
      })

      if (!job.isTest && isValidSmsMessageId(job.originalSmsId)) {
        fireAndForget(
          SmsMessage.findByIdAndUpdate(job.originalSmsId, {
            fallbackStatus: 'sending_via_phone',
          }),
          'sms-gateway-sms-projection'
        )
      }

      fireAndForget(
        recordGatewayConnectionDiagnostic({
          deviceId,
          route: ROUTE,
          httpStatus: 200,
          durationMs: totalMs,
          kind: 'status',
          gatewayDeviceIdHeader,
        })
      )

      return jsonWithGatewayTiming(
        {
          success: true,
          message: 'Job marked as sending',
          jobStatus: 'sending',
          canonicalStatus: 'SUBMISSION_STARTED',
          attemptId: job.attemptId || null,
          attemptNumber: job.attempts || 0,
          claimExpiresAt: job.claimExpiresAt,
          serverRevision: job.serverRevision ?? null,
          duplicate: false,
          sendingAckMs: totalMs,
        },
        200,
        { total: totalMs }
      )
    }

    const existing = await SmsFallbackJob.findOne({
      _id: jobId,
      userId: auth.device.userId,
    })
      .select(
        'status canonicalStatus attemptId claimToken attempts claimExpiresAt serverRevision claimedByDeviceId lockedBy'
      )
      .lean()

    const statusBefore = existing?.status ?? null
    const canonicalBefore = toCanonicalStatus(existing?.status, existing?.canonicalStatus)
    const totalMs = elapsedMs(startedAt)

    if (!existing) {
      return NextResponse.json({ success: false, message: 'Job not found' }, { status: 404 })
    }

    if (
      existing.status === 'sending' &&
      (existing.claimedByDeviceId === lockedBy || existing.lockedBy === lockedBy) &&
      (!attemptId || !existing.attemptId || existing.attemptId === attemptId)
    ) {
      logGatewayTiming({ metric: 'sendingAckMs', ms: totalMs, job: rawJobId, httpStatus: 200 })
      return jsonWithGatewayTiming(
        {
          success: true,
          message: 'Job already marked as sending',
          jobStatus: 'sending',
          canonicalStatus: 'SUBMISSION_STARTED',
          attemptId: existing.attemptId || null,
          attemptNumber: existing.attempts || 0,
          duplicate: true,
          serverRevision: existing.serverRevision ?? null,
          sendingAckMs: totalMs,
        },
        200,
        { total: totalMs }
      )
    }

    if (existing.status === 'submission_unknown' || canonicalBefore === 'SUBMISSION_UNKNOWN') {
      return NextResponse.json(
        {
          success: false,
          code: 'SUBMISSION_UNKNOWN',
          message:
            'Submission may have already occurred — awaiting late SENT/DELIVERED; no automatic resend',
          canonicalStatus: 'SUBMISSION_UNKNOWN',
        },
        { status: 409 }
      )
    }

    if (isTerminalFallbackJobStatus(existing.status)) {
      return NextResponse.json(
        { success: false, message: 'Already claimed or already processed' },
        { status: 409 }
      )
    }

    if (!legacyMode && existing.claimToken && claimToken && existing.claimToken !== claimToken) {
      return NextResponse.json(
        { success: false, code: 'CLAIM_TOKEN_MISMATCH', message: 'Claim token mismatch' },
        { status: 409 }
      )
    }
    if (!legacyMode && existing.attemptId && attemptId && existing.attemptId !== attemptId) {
      return NextResponse.json(
        { success: false, code: 'ATTEMPT_ID_MISMATCH', message: 'Attempt ID mismatch' },
        { status: 409 }
      )
    }
    if (
      !legacyMode &&
      existing.claimExpiresAt &&
      new Date(existing.claimExpiresAt).getTime() < Date.now() &&
      existing.status === 'claimed'
    ) {
      return NextResponse.json(
        { success: false, code: 'CLAIM_EXPIRED', message: 'Claim expired' },
        { status: 409 }
      )
    }

    logGatewayJobAction({
      route: ROUTE,
      jobId: rawJobId,
      deviceName: deviceName || auth.device.boundDeviceName,
      statusBefore,
      statusAfter: statusBefore,
      responseCode: 409,
      message: 'Already claimed or already processed',
    })
    logGatewayTiming({ metric: 'sendingAckMs', ms: totalMs, job: rawJobId, httpStatus: 409 })
    return NextResponse.json(
      { success: false, message: 'Already claimed or already processed' },
      { status: 409 }
    )
  } catch (error: unknown) {
    console.error(
      'SMS gateway job sending error:',
      error instanceof Error ? error.message : error
    )
    logGatewayJobAction({
      route: ROUTE,
      jobId: rawJobId,
      responseCode: 500,
      message: error instanceof Error ? error.message : 'error',
    })
    fireAndForget(
      recordGatewayConnectionDiagnostic({
        deviceId,
        route: ROUTE,
        httpStatus: 500,
        durationMs: elapsedMs(startedAt),
        kind: 'status',
        gatewayDeviceIdHeader,
      })
    )
    return NextResponse.json(
      { success: false, message: 'Internal server error' },
      { status: 500 }
    )
  }
}
