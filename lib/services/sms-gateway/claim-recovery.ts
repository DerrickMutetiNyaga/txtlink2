import { SmsFallbackJob } from '@/lib/db/models'
import { getClaimLeaseMs } from '@/lib/services/sms-gateway/claim-lease'
import { JOB_STATUS_BY_CANONICAL } from '@/lib/services/sms-gateway/canonical-status'
import { fireAndForget } from '@/lib/services/sms-gateway/side-effects'

export { computeClaimExpiresAt, getClaimLeaseSeconds, getClaimLeaseMs } from '@/lib/services/sms-gateway/claim-lease'

export interface ClaimRecoveryResult {
  safeReclaimed: number
  markedUnknown: number
}

const lastReclaimByUser = new Map<string, number>()
const lastNotifiedPromoteByUser = new Map<string, number>()
const RECLAIM_MIN_INTERVAL_MS = 15_000

/**
 * Expired claim safety:
 *
 * SAFE — claim expired AND modem submission never started
 *   → return to pending (QUEUED_FOR_PHONE)
 *
 * UNSAFE — /sending was received OR submission may have occurred
 *   → SUBMISSION_UNKNOWN (never auto-return to pending)
 *
 * Never blindly reset old "Sending" jobs to Pending.
 */
export async function reclaimExpiredClaims(userId: unknown): Promise<ClaimRecoveryResult> {
  const now = new Date()
  const legacyCutoff = new Date(now.getTime() - getClaimLeaseMs())

  const safe = await SmsFallbackJob.updateMany(
    {
      userId,
      status: 'claimed',
      claimExpiresAt: { $lte: now },
      $or: [{ submissionStartedAt: null }, { submissionStartedAt: { $exists: false } }],
    },
    {
      $set: {
        status: JOB_STATUS_BY_CANONICAL.QUEUED_FOR_PHONE,
        phoneStatus: 'pending',
        canonicalStatus: 'QUEUED_FOR_PHONE',
        resetReason: 'safe_expired_claim_reclaim',
      },
      $unset: {
        claimToken: 1,
        attemptId: 1,
        claimedAt: 1,
        claimedByDeviceId: 1,
        claimExpiresAt: 1,
        lockedAt: 1,
        lockedBy: 1,
        sendingAt: 1,
        submissionStartedAt: 1,
      },
      $inc: { serverRevision: 1 },
    }
  )

  const unknownFromSending = await SmsFallbackJob.updateMany(
    {
      userId,
      status: 'sending',
      $or: [
        { claimExpiresAt: { $lte: now } },
        {
          claimExpiresAt: null,
          sendingAt: { $lte: legacyCutoff },
        },
        {
          claimExpiresAt: { $exists: false },
          sendingAt: { $lte: legacyCutoff },
        },
      ],
    },
    {
      $set: {
        status: JOB_STATUS_BY_CANONICAL.SUBMISSION_UNKNOWN,
        phoneStatus: 'sending',
        canonicalStatus: 'SUBMISSION_UNKNOWN',
        resetReason: 'unsafe_expired_submission',
      },
      $inc: { serverRevision: 1 },
    }
  )

  const unknownFromClaimed = await SmsFallbackJob.updateMany(
    {
      userId,
      status: 'claimed',
      claimExpiresAt: { $lte: now },
      submissionStartedAt: { $ne: null },
    },
    {
      $set: {
        status: JOB_STATUS_BY_CANONICAL.SUBMISSION_UNKNOWN,
        phoneStatus: 'sending',
        canonicalStatus: 'SUBMISSION_UNKNOWN',
        resetReason: 'unsafe_expired_claim_after_submission',
      },
      $inc: { serverRevision: 1 },
    }
  )

  return {
    safeReclaimed: safe.modifiedCount || 0,
    markedUnknown:
      (unknownFromSending.modifiedCount || 0) + (unknownFromClaimed.modifiedCount || 0),
  }
}

function shouldRunThrottled(map: Map<string, number>, userId: unknown, intervalMs: number): boolean {
  const key = String(userId)
  const now = Date.now()
  const last = map.get(key) || 0
  if (now - last < intervalMs) return false
  map.set(key, now)
  return true
}

export async function promoteNotifiedJobs(userId: unknown): Promise<number> {
  const result = await SmsFallbackJob.updateMany(
    { userId, status: 'notified' },
    {
      $set: {
        status: 'pending',
        phoneStatus: 'pending',
        canonicalStatus: 'QUEUED_FOR_PHONE',
      },
    }
  )
  return result.modifiedCount || 0
}

/**
 * Fire-and-forget maintenance so /pending is not blocked by reclaim scans.
 */
export function schedulePendingQueueMaintenance(userId: unknown): void {
  if (shouldRunThrottled(lastNotifiedPromoteByUser, userId, RECLAIM_MIN_INTERVAL_MS)) {
    fireAndForget(promoteNotifiedJobs(userId), 'sms-gateway-notified-promote')
  }
  if (shouldRunThrottled(lastReclaimByUser, userId, RECLAIM_MIN_INTERVAL_MS)) {
    fireAndForget(reclaimExpiredClaims(userId), 'sms-gateway-claim-recovery')
  }
}

/** @deprecated Use reclaimExpiredClaims — blind reclaim of sending jobs is unsafe. */
export async function reclaimStaleSendingClaims(userId: unknown): Promise<number> {
  const result = await reclaimExpiredClaims(userId)
  return result.safeReclaimed
}
