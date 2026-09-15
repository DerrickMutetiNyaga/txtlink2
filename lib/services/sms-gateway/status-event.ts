/**
 * Stable identity for gateway status callbacks.
 * Duplicate HTTP retries with the same identity must be idempotent.
 */

export type GatewayStatusEventType =
  | 'sending'
  | 'sent'
  | 'delivered'
  | 'failed'
  | 'validate_claim'

export interface GatewayStatusEventIdentity {
  jobId: string
  attemptId: string
  eventType: GatewayStatusEventType
  partIndex: number | null
}

export function parsePartIndex(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    return parseInt(value.trim(), 10)
  }
  return null
}

export function buildStatusEventIdentity(input: {
  jobId: string
  attemptId?: string | null
  eventType: GatewayStatusEventType
  partIndex?: unknown
}): GatewayStatusEventIdentity {
  return {
    jobId: String(input.jobId),
    attemptId: input.attemptId || '',
    eventType: input.eventType,
    partIndex: parsePartIndex(input.partIndex),
  }
}

export function statusEventKey(identity: GatewayStatusEventIdentity): string {
  const part = identity.partIndex == null ? '-' : String(identity.partIndex)
  return `${identity.jobId}:${identity.attemptId || 'legacy'}:${identity.eventType}:${part}`
}
