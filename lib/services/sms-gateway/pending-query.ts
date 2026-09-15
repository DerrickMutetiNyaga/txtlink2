/** Pending-job poll helpers for Android HTTPS gateway. */

export const SERVER_FETCH_BATCH_SIZE = 50
export const PENDING_JOB_DEFAULT_LIMIT = SERVER_FETCH_BATCH_SIZE
export const PENDING_JOB_MAX_LIMIT = SERVER_FETCH_BATCH_SIZE

/**
 * Clamp Android batch size.
 * Maximum is always 50 unless intentionally changed here.
 */
export function clampPendingJobLimit(raw: string | null | undefined): number {
  const parsed = parseInt(raw || String(PENDING_JOB_DEFAULT_LIMIT), 10)
  const base = Number.isFinite(parsed) && parsed > 0 ? parsed : PENDING_JOB_DEFAULT_LIMIT
  return Math.min(base, PENDING_JOB_MAX_LIMIT)
}

/**
 * Max atomic claim attempts per poll when some claims are released after body checks.
 * Never exceeds PENDING_JOB_MAX_LIMIT * 2, and never implies a response batch > 50.
 */
export function pendingClaimAttemptBudget(limit: number): number {
  return Math.min(Math.max(limit * 2, limit), PENDING_JOB_MAX_LIMIT * 2)
}

/** @deprecated Prefer atomic claim loop — kept for tests/docs. */
export function pendingFetchLimit(limit: number): number {
  return pendingClaimAttemptBudget(limit)
}

/** Indexed query used before atomic claim (eligibility). */
export function buildPendingJobsQuery(userId: unknown, deviceId?: string) {
  const base: Record<string, unknown> = { userId, status: 'pending' as const }
  if (!deviceId) return base
  return {
    ...base,
    $or: [
      { assignedDeviceId: { $exists: false } },
      { assignedDeviceId: null },
      { assignedDeviceId: '' },
      { assignedDeviceId: deviceId },
    ],
  }
}

export const PENDING_JOBS_SORT = { createdAt: 1 as const }

/** Compound indexes that cover claim + reclaim filters. Do not duplicate prefixes. */
export const PENDING_QUERY_INDEX_HINTS = [
  { userId: 1, status: 1, createdAt: 1 },
  { userId: 1, status: 1, claimExpiresAt: 1 },
  { userId: 1, status: 1, sendingAt: 1 },
  { userId: 1, assignedDeviceId: 1, status: 1, createdAt: 1 },
  { userId: 1, claimedByDeviceId: 1, status: 1 },
] as const

/** Winning index for the normal pending claim query (user + pending + oldest-first). */
export const ATOMIC_CLAIM_INDEX_HINT = { userId: 1, status: 1, createdAt: 1 } as const

export const CLAIMED_JOB_PROJECTION = {
  _id: 1,
  originalSmsId: 1,
  recipientPhone: 1,
  normalizedPhone: 1,
  message: 1,
  status: 1,
  isTest: 1,
  createdAt: 1,
  attempts: 1,
  claimToken: 1,
  attemptId: 1,
  claimExpiresAt: 1,
  assignedDeviceId: 1,
  claimedByDeviceId: 1,
  assignedSubscriptionId: 1,
  simLabel: 1,
  canonicalStatus: 1,
  serverRevision: 1,
} as const
