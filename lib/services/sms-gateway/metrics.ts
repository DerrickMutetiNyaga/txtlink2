/**
 * Safe gateway timing metrics. Never log tokens, Authorization, phone numbers,
 * SMS bodies, or claimToken.
 */

import { maskGatewayJobId } from '@/lib/services/sms-gateway/phone-status-routes'
import { elapsedMs, nowMs } from '@/lib/services/sms-gateway/timing'

export type GatewayTimingMetric =
  | 'pendingRouteMs'
  | 'claimMs'
  | 'sendingAckMs'
  | 'sentAckMs'
  | 'deliveredAckMs'
  | 'heartbeatMs'
  | 'validateClaimMs'

export interface GatewayTimingLog {
  metric: GatewayTimingMetric
  ms: number
  jobs?: number
  job?: string
  httpStatus?: number
}

export function logGatewayTiming(entry: GatewayTimingLog): void {
  const safe: Record<string, unknown> = {
    metric: entry.metric,
    ms: Math.max(0, Math.round(entry.ms)),
    at: new Date().toISOString(),
  }
  if (typeof entry.jobs === 'number') safe.jobs = entry.jobs
  if (entry.job) safe.job = maskGatewayJobId(entry.job)
  if (typeof entry.httpStatus === 'number') safe.httpStatus = entry.httpStatus
  console.log('[sms-gateway-timing]', JSON.stringify(safe))
}

export function measureMs(startedAt: number): number {
  return elapsedMs(startedAt)
}

export { nowMs, elapsedMs }
