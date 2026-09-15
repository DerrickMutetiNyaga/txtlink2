import { maskGatewayJobId } from '@/lib/services/sms-gateway/phone-status-routes'

export function logGatewayJobAction(params: {
  route: string
  jobId?: string
  deviceName?: string
  statusBefore?: string | null
  statusAfter?: string | null
  responseCode: number
  message?: string
  extra?: Record<string, unknown>
}) {
  console.log(
    '[sms-gateway]',
    JSON.stringify({
      route: params.route,
      job: params.jobId ? maskGatewayJobId(params.jobId) : undefined,
      deviceName: params.deviceName,
      statusBefore: params.statusBefore,
      statusAfter: params.statusAfter,
      responseCode: params.responseCode,
      message: params.message,
      extra: params.extra,
      at: new Date().toISOString(),
    })
  )
}
