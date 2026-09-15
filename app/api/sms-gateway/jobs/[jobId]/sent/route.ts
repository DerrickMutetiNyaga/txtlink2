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
  buildSentJobUpdate,
  isValidSmsMessageId,
  logPhoneStatusEvent,
  maskGatewayJobId,
  parseGatewayStatusBody,
  phoneStatusErrorReason,
  precheckPhoneSentStatus,
} from '@/lib/services/sms-gateway/phone-status-routes'
import { fireAndForget } from '@/lib/services/sms-gateway/side-effects'
import { logGatewayTiming } from '@/lib/services/sms-gateway/metrics'
import { buildStatusEventIdentity } from '@/lib/services/sms-gateway/status-event'

type RouteContext = { params: Promise<{ jobId: string }> }

const ROUTE = 'POST /api/sms-gateway/jobs/[jobId]/sent'

const JOB_LOOKUP_PROJECTION =
  'status canonicalStatus attemptId claimToken claimedByDeviceId lockedBy assignedDeviceId serverRevision failureCode isTest originalSmsId sentAt phoneSentAt localMessageId'

/**
 * Report modem submission success → SENT_VIA_PHONE.
 * Does NOT mark DELIVERED. Secondary SmsMessage/audit work is not awaited.
 */
export async function POST(request: NextRequest, context: RouteContext) {
  const { jobId: rawJobId } = await context.params
  const jobId = parseGatewayJobId(rawJobId)
  const startedAt = nowMs()
  let deviceId: unknown = null
  let gatewayDeviceIdHeader: string | null = request.headers.get('x-gateway-device-id')

  try {
    const body = await request.json().catch(() => ({}))
    const parsed = parseGatewayStatusBody(body, 'sent')
    buildStatusEventIdentity({
      jobId: rawJobId,
      attemptId: parsed.attemptId,
      eventType: 'sent',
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
    const precheck = precheckPhoneSentStatus(existing, parsed, lockedBy)

    if (!precheck.ok) {
      logPhoneStatusEvent('PHONE_STATUS_ROUTE_ERROR', {
        route: 'sent',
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
      logGatewayTiming({ metric: 'sentAckMs', ms: totalMs, job: rawJobId, httpStatus: 200 })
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
          message: 'SMS already marked sent via phone gateway',
          jobStatus: 'sent',
          canonicalStatus: 'SENT_VIA_PHONE',
          duplicate: true,
          serverRevision: precheck.serverRevision,
          sentAckMs: totalMs,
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
      buildSentJobUpdate(parsed, auth.device, precheck.lateCallback),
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
        },
      }
    )

    if (!job) {
      const again = await SmsFallbackJob.findOne({ _id: jobId, userId: auth.device.userId })
        .select('status canonicalStatus serverRevision')
        .lean()
      if (again?.status === 'sent' || again?.status === 'delivered') {
        const totalMs = elapsedMs(startedAt)
        return jsonWithGatewayTiming(
          {
            success: true,
            message: 'SMS marked sent via phone gateway',
            jobStatus: again.status === 'delivered' ? 'delivered' : 'sent',
            canonicalStatus:
              again.status === 'delivered' ? 'DELIVERED_VIA_PHONE' : 'SENT_VIA_PHONE',
            duplicate: true,
            serverRevision: again.serverRevision ?? null,
            sentAckMs: totalMs,
          },
          200,
          { total: totalMs }
        )
      }
      logPhoneStatusEvent('PHONE_STATUS_ROUTE_ERROR', {
        route: 'sent',
        job: maskGatewayJobId(rawJobId),
        reason: 'CONFLICT',
        canonicalStatus: again?.canonicalStatus ?? statusBefore,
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
              status: 'sent',
              deliveryStatus: 'sent',
              deliveryMethod: 'android_phone_gateway',
              fallbackStatus: 'sent_via_phone',
              fallbackQueued: false,
              fallbackSentAt: parsed.eventAt,
              fallbackProvider: 'android_phone_gateway',
              fallbackJobId: rawJobId,
              requiresPhoneTopUp: false,
              nextCheckAt: null,
              fallbackFailedAt: null,
              fallbackFailureReason: null,
              fallbackFailureCode: null,
              failedAt: null,
              finalizedAt: null,
              errorMessage: null,
              errorCode: null,
            })
          } catch (smsError) {
            logPhoneStatusEvent('PHONE_STATUS_SMS_PROJECTION_ERROR', {
              route: 'sent',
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
          'PHONE_GATEWAY_SMS_SENT',
          'SmsMessage',
          job.originalSmsId,
          { jobId: maskGatewayJobId(rawJobId) }
        ),
        'sms-gateway-audit'
      )
    }

    const totalMs = elapsedMs(startedAt)
    logGatewayTiming({ metric: 'sentAckMs', ms: totalMs, job: rawJobId, httpStatus: 200 })
    logPhoneStatusEvent('PHONE_SENT_STATUS_ACK', {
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
        message: 'SMS marked sent via phone gateway',
        jobStatus: 'sent',
        canonicalStatus: 'SENT_VIA_PHONE',
        serverRevision: job.serverRevision ?? null,
        lateCallback: precheck.lateCallback,
        sentAckMs: totalMs,
      },
      200,
      { total: totalMs }
    )
  } catch (error: unknown) {
    const reason = phoneStatusErrorReason(error)
    console.error('SMS gateway job sent error:', reason)
    logPhoneStatusEvent('PHONE_STATUS_ROUTE_ERROR', {
      route: 'sent',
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
