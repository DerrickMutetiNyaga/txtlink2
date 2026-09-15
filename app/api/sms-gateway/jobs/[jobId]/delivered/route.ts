import { NextRequest, NextResponse } from 'next/server'
import connectDB from '@/lib/db/connect'
import { SmsFallbackJob, SmsMessage } from '@/lib/db/models'
import {
  validateGatewayDevice,
  gatewayAuthErrorResponse,
} from '@/lib/services/sms-gateway/auth'
import { logAuditAction } from '@/lib/utils/audit'
import { parseGatewayJobId } from '@/lib/services/sms-gateway/job-lifecycle'
import { recordGatewayConnectionDiagnostic } from '@/lib/services/sms-gateway/diagnostics'
import { elapsedMs, jsonWithGatewayTiming, nowMs } from '@/lib/services/sms-gateway/timing'
import {
  buildDeliveredJobUpdate,
  isValidSmsMessageId,
  logPhoneStatusEvent,
  maskGatewayJobId,
  parseGatewayStatusBody,
  phoneStatusErrorReason,
  precheckPhoneDeliveredStatus,
} from '@/lib/services/sms-gateway/phone-status-routes'
import { fireAndForget } from '@/lib/services/sms-gateway/side-effects'
import { logGatewayTiming } from '@/lib/services/sms-gateway/metrics'
import { buildStatusEventIdentity } from '@/lib/services/sms-gateway/status-event'

type RouteContext = { params: Promise<{ jobId: string }> }

const ROUTE = 'POST /api/sms-gateway/jobs/[jobId]/delivered'

const JOB_LOOKUP_PROJECTION =
  'status canonicalStatus attemptId claimToken claimedByDeviceId lockedBy assignedDeviceId serverRevision failureCode isTest originalSmsId sentAt phoneSentAt localMessageId'

/**
 * Genuine SMS delivery callback → DELIVERED_VIA_PHONE.
 * Distinct from /sent. Delivery may arrive seconds or minutes later.
 */
export async function POST(request: NextRequest, context: RouteContext) {
  const { jobId: rawJobId } = await context.params
  const jobId = parseGatewayJobId(rawJobId)
  const startedAt = nowMs()
  let deviceId: unknown = null
  let gatewayDeviceIdHeader: string | null = request.headers.get('x-gateway-device-id')

  try {
    const body = await request.json().catch(() => ({}))
    const parsed = parseGatewayStatusBody(body, 'delivered')
    buildStatusEventIdentity({
      jobId: rawJobId,
      attemptId: parsed.attemptId,
      eventType: 'delivered',
      partIndex: body.partIndex,
    })

    const auth = await validateGatewayDevice(request, {
      route: ROUTE,
      body: { deviceName: parsed.deviceName, simLabel: parsed.simLabel, deviceId: body.deviceId },
    })
    if (!auth.ok) {
      return gatewayAuthErrorResponse(auth)
    }

    deviceId = auth.device._id
    const lockedBy = String(auth.device._id)
    gatewayDeviceIdHeader =
      (typeof body.deviceId === 'string' ? body.deviceId : null) ||
      auth.identity.deviceId ||
      gatewayDeviceIdHeader

    if (!jobId) {
      return NextResponse.json({ success: false, message: 'Invalid job ID' }, { status: 400 })
    }

    await connectDB()

    const existing = await SmsFallbackJob.findOne({
      _id: jobId,
      userId: auth.device.userId,
    })
      .select(JOB_LOOKUP_PROJECTION)
      .lean()

    const statusBefore = existing?.status ?? null
    const precheck = precheckPhoneDeliveredStatus(existing, parsed, lockedBy)

    if (!precheck.ok) {
      logPhoneStatusEvent('PHONE_STATUS_ROUTE_ERROR', {
        route: 'delivered',
        job: maskGatewayJobId(rawJobId),
        reason: precheck.code,
        canonicalStatus: precheck.canonicalStatus ?? statusBefore,
      })
      return NextResponse.json(
        {
          success: false,
          code: precheck.code,
          message: precheck.message,
          ...(precheck.canonicalStatus ? { canonicalStatus: precheck.canonicalStatus } : {}),
        },
        { status: precheck.httpStatus }
      )
    }

    if (precheck.duplicate) {
      const totalMs = elapsedMs(startedAt)
      logGatewayTiming({ metric: 'deliveredAckMs', ms: totalMs, job: rawJobId, httpStatus: 200 })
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
          message: 'SMS already marked delivered via phone gateway',
          jobStatus: 'delivered',
          canonicalStatus: 'DELIVERED_VIA_PHONE',
          duplicate: true,
          serverRevision: precheck.serverRevision,
          deliveredAckMs: totalMs,
        },
        200,
        { total: totalMs }
      )
    }

    const job = await SmsFallbackJob.findOneAndUpdate(
      {
        _id: jobId,
        userId: auth.device.userId,
        status: { $in: precheck.eligibleStatuses },
      },
      buildDeliveredJobUpdate(existing!, parsed, auth.device, precheck.lateCallback),
      {
        new: true,
        projection: {
          status: 1,
          canonicalStatus: 1,
          serverRevision: 1,
          isTest: 1,
          originalSmsId: 1,
          deviceName: 1,
          simLabel: 1,
          localMessageId: 1,
          phoneSentAt: 1,
          sentAt: 1,
        },
      }
    )

    if (!job) {
      const again = await SmsFallbackJob.findOne({ _id: jobId, userId: auth.device.userId })
        .select('status serverRevision')
        .lean()
      if (again?.status === 'delivered') {
        const totalMs = elapsedMs(startedAt)
        return jsonWithGatewayTiming(
          {
            success: true,
            message: 'SMS marked delivered via phone gateway',
            jobStatus: 'delivered',
            canonicalStatus: 'DELIVERED_VIA_PHONE',
            duplicate: true,
            serverRevision: again.serverRevision ?? null,
            deliveredAckMs: totalMs,
          },
          200,
          { total: totalMs }
        )
      }
      logPhoneStatusEvent('PHONE_STATUS_ROUTE_ERROR', {
        route: 'delivered',
        job: maskGatewayJobId(rawJobId),
        reason: 'CONFLICT',
        canonicalStatus: statusBefore,
      })
      return NextResponse.json(
        { success: false, code: 'CONFLICT', message: 'Job not found or already processed' },
        { status: 409 }
      )
    }

    if (!job.isTest && isValidSmsMessageId(job.originalSmsId)) {
      fireAndForget(
        (async () => {
          try {
            await SmsMessage.findByIdAndUpdate(job.originalSmsId, {
              status: 'delivered',
              deliveryStatus: 'delivered',
              deliveredAt: parsed.eventAt,
              deliveryMethod: 'android_phone_gateway',
              fallbackStatus: 'delivered_via_phone',
              fallbackQueued: false,
              fallbackSentAt: job.phoneSentAt || job.sentAt || parsed.eventAt,
              fallbackDeliveredAt: parsed.eventAt,
              fallbackProvider: 'android_phone_gateway',
              fallbackJobId: rawJobId,
              fallbackFailedAt: null,
              fallbackFailureReason: null,
              fallbackFailureCode: null,
              requiresPhoneTopUp: false,
              finalizedAt: parsed.eventAt,
              nextCheckAt: null,
              failedAt: null,
              errorMessage: null,
              errorCode: null,
            })
          } catch (smsError) {
            logPhoneStatusEvent('PHONE_STATUS_SMS_PROJECTION_ERROR', {
              route: 'delivered',
              job: maskGatewayJobId(rawJobId),
              reason: phoneStatusErrorReason(smsError),
            })
          }
        })(),
        'sms-gateway-sms-projection'
      )
      fireAndForget(
        logAuditAction(
          String(auth.device.userId),
          'PHONE_GATEWAY_SMS_DELIVERED',
          'SmsMessage',
          job.originalSmsId,
          { jobId: maskGatewayJobId(rawJobId) }
        ),
        'sms-gateway-audit'
      )
    }

    const totalMs = elapsedMs(startedAt)
    logGatewayTiming({ metric: 'deliveredAckMs', ms: totalMs, job: rawJobId, httpStatus: 200 })
    logPhoneStatusEvent('PHONE_DELIVERED_STATUS_ACK', {
      job: maskGatewayJobId(rawJobId),
      duplicate: false,
      lateCallback: precheck.lateCallback,
    })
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
        message: 'SMS marked delivered via phone gateway',
        jobStatus: 'delivered',
        canonicalStatus: 'DELIVERED_VIA_PHONE',
        serverRevision: job.serverRevision ?? null,
        lateCallback: precheck.lateCallback,
        deliveredAckMs: totalMs,
      },
      200,
      { total: totalMs }
    )
  } catch (error: unknown) {
    const reason = phoneStatusErrorReason(error)
    console.error('SMS gateway job delivered error:', reason)
    logPhoneStatusEvent('PHONE_STATUS_ROUTE_ERROR', {
      route: 'delivered',
      job: maskGatewayJobId(rawJobId),
      reason,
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
      { success: false, code: 'INTERNAL_ERROR', message: 'Internal server error' },
      { status: 500 }
    )
  }
}
