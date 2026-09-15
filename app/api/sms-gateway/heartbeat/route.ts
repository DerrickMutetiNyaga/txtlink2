import { NextRequest, NextResponse } from 'next/server'
import { SmsGatewayDevice } from '@/lib/db/models'
import {
  validateGatewayDevice,
  gatewayAuthErrorResponse,
  getClientIp,
} from '@/lib/services/sms-gateway/auth'
import { buildServerTimingHeader, elapsedMs, jsonWithGatewayTiming, nowMs } from '@/lib/services/sms-gateway/timing'
import { logGatewayTiming } from '@/lib/services/sms-gateway/metrics'
import { logGatewayConnectionDiagnostic } from '@/lib/services/sms-gateway/diagnostics'

const ROUTE = 'POST /api/sms-gateway/heartbeat'

/**
 * Lightweight heartbeat: a single updateOne. No aggregations, no queue scans,
 * no analytics. Does not block pending-job claims (separate route).
 */
export async function POST(request: NextRequest) {
  const startedAt = nowMs()
  let gatewayDeviceIdHeader: string | null = request.headers.get('x-gateway-device-id')

  try {
    const body = await request.json().catch(() => ({}))
    const auth = await validateGatewayDevice(request, { route: ROUTE, body })

    if (!auth.ok) {
      const totalMs = elapsedMs(startedAt)
      logGatewayTiming({ metric: 'heartbeatMs', ms: totalMs, httpStatus: auth.status })
      return gatewayAuthErrorResponse(auth)
    }

    const deviceId = auth.device._id
    gatewayDeviceIdHeader =
      auth.identity.deviceId || request.headers.get('x-gateway-device-id')

    const now = new Date()
    const userAgent = request.headers.get('user-agent') || 'unknown'
    const deviceName =
      (typeof body.deviceName === 'string' ? body.deviceName : '') ||
      auth.identity.deviceName
    const simLabel =
      (typeof body.simLabel === 'string' ? body.simLabel : '') || auth.identity.simLabel

    const $set: Record<string, unknown> = {
      lastHeartbeatAt: now,
      lastSeenAt: now,
      lastSyncAt: now,
      lastHttpAt: now,
      lastHttpRoute: ROUTE,
      lastHttpStatus: 200,
      lastIp: getClientIp(request),
      lastUserAgent: userAgent,
    }

    if (deviceName) $set.boundDeviceName = deviceName
    if (simLabel) $set.boundSimLabel = simLabel
    if (body.appVersion !== undefined) $set.appVersion = body.appVersion
    if (body.batteryLevel !== undefined) $set.batteryLevel = body.batteryLevel
    if (body.isSmsPermissionGranted !== undefined) {
      $set.isSmsPermissionGranted = body.isSmsPermissionGranted
    }
    if (body.isGatewayRunning !== undefined) {
      $set.isGatewayRunning = body.isGatewayRunning
    }

    const dbStart = nowMs()
    await SmsGatewayDevice.updateOne({ _id: deviceId }, { $set })
    const dbMs = elapsedMs(dbStart)
    const totalMs = elapsedMs(startedAt)

    logGatewayTiming({ metric: 'heartbeatMs', ms: totalMs, httpStatus: 200 })
    logGatewayConnectionDiagnostic({
      deviceId,
      route: ROUTE,
      httpStatus: 200,
      durationMs: totalMs,
      dbQueryDurationMs: dbMs,
      kind: 'heartbeat',
      gatewayDeviceIdHeader,
    })

    const response = jsonWithGatewayTiming(
      {
        success: true,
        message: 'Heartbeat received',
        timing: { dbMs, totalMs, heartbeatMs: totalMs },
      },
      200,
      { db: dbMs, total: totalMs }
    )
    response.headers.set('Server-Timing', buildServerTimingHeader({ db: dbMs, total: totalMs }))
    return response
  } catch (error: unknown) {
    console.error(
      'SMS gateway heartbeat error:',
      error instanceof Error ? error.message : error
    )
    const totalMs = elapsedMs(startedAt)
    logGatewayTiming({ metric: 'heartbeatMs', ms: totalMs, httpStatus: 500 })
    return NextResponse.json(
      { success: false, message: 'Internal server error' },
      { status: 500 }
    )
  }
}
