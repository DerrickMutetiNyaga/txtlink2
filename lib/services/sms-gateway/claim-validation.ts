import { SmsFallbackJob, type ISmsFallbackJob } from '@/lib/db/models'
import { computeClaimExpiresAt } from '@/lib/services/sms-gateway/claim-lease'
import {
  canTransitionCanonical,
  toCanonicalStatus,
  type CanonicalPhoneStatus,
} from '@/lib/services/sms-gateway/canonical-status'

export interface ClaimValidationInput {
  jobId: unknown
  userId: unknown
  deviceId: string
  claimToken?: string | null
  attemptId?: string | null
  /** When true, extend claimExpiresAt if the claim is valid. */
  renew?: boolean
}

export interface ClaimValidationResult {
  valid: boolean
  reason?: string
  job?: Pick<
    ISmsFallbackJob,
    | 'status'
    | 'canonicalStatus'
    | 'claimToken'
    | 'attemptId'
    | 'claimedByDeviceId'
    | 'assignedDeviceId'
    | 'lockedBy'
    | 'deviceId'
    | 'claimExpiresAt'
    | 'serverRevision'
  > | null
  canonicalStatus?: CanonicalPhoneStatus | null
  claimExpiresAt?: Date | null
  serverRevision?: number | null
}

const VALIDATE_CLAIM_PROJECTION = {
  status: 1,
  canonicalStatus: 1,
  claimToken: 1,
  attemptId: 1,
  claimedByDeviceId: 1,
  assignedDeviceId: 1,
  lockedBy: 1,
  deviceId: 1,
  claimExpiresAt: 1,
  serverRevision: 1,
} as const

export async function validateJobClaim(
  input: ClaimValidationInput
): Promise<ClaimValidationResult> {
  const job = await SmsFallbackJob.findOne({
    _id: input.jobId,
    userId: input.userId,
  })
    .select(VALIDATE_CLAIM_PROJECTION)
    .lean()

  if (!job) {
    return { valid: false, reason: 'JOB_NOT_FOUND' }
  }

  const canonical = toCanonicalStatus(job.status, job.canonicalStatus)

  if (canonical === 'CANCELLED' || job.status === 'cancelled') {
    return {
      valid: false,
      reason: 'CANCELLED',
      job,
      canonicalStatus: canonical,
      claimExpiresAt: job.claimExpiresAt || null,
      serverRevision: job.serverRevision ?? null,
    }
  }

  if (canonical === 'SENT_VIA_PHONE' || job.status === 'sent') {
    return {
      valid: false,
      reason: 'ALREADY_SENT',
      job,
      canonicalStatus: canonical,
      claimExpiresAt: job.claimExpiresAt || null,
      serverRevision: job.serverRevision ?? null,
    }
  }

  if (canonical === 'DELIVERED_VIA_PHONE' || job.status === 'delivered') {
    return {
      valid: false,
      reason: 'ALREADY_DELIVERED',
      job,
      canonicalStatus: canonical,
      claimExpiresAt: job.claimExpiresAt || null,
      serverRevision: job.serverRevision ?? null,
    }
  }

  if (canonical === 'SUBMISSION_UNKNOWN' || job.status === 'submission_unknown') {
    return {
      valid: false,
      reason: 'SUBMISSION_UNKNOWN',
      job,
      canonicalStatus: canonical,
      claimExpiresAt: job.claimExpiresAt || null,
      serverRevision: job.serverRevision ?? null,
    }
  }

  const owner =
    job.claimedByDeviceId || job.assignedDeviceId || job.lockedBy || job.deviceId || null
  if (owner && owner !== input.deviceId) {
    return {
      valid: false,
      reason: 'WRONG_DEVICE',
      job,
      canonicalStatus: canonical,
      claimExpiresAt: job.claimExpiresAt || null,
      serverRevision: job.serverRevision ?? null,
    }
  }

  if (input.claimToken) {
    if (!job.claimToken || job.claimToken !== input.claimToken) {
      return {
        valid: false,
        reason: 'CLAIM_TOKEN_MISMATCH',
        job,
        canonicalStatus: canonical,
        claimExpiresAt: job.claimExpiresAt || null,
        serverRevision: job.serverRevision ?? null,
      }
    }
  }

  if (input.attemptId) {
    if (!job.attemptId || job.attemptId !== input.attemptId) {
      return {
        valid: false,
        reason: 'ATTEMPT_ID_MISMATCH',
        job,
        canonicalStatus: canonical,
        claimExpiresAt: job.claimExpiresAt || null,
        serverRevision: job.serverRevision ?? null,
      }
    }
  }

  if (job.claimExpiresAt && new Date(job.claimExpiresAt).getTime() < Date.now()) {
    return {
      valid: false,
      reason: 'CLAIM_EXPIRED',
      job,
      canonicalStatus: canonical,
      claimExpiresAt: job.claimExpiresAt,
      serverRevision: job.serverRevision ?? null,
    }
  }

  let claimExpiresAt = job.claimExpiresAt || null
  let serverRevision = job.serverRevision ?? null

  if (input.renew && (canonical === 'CLAIMED_FOR_PHONE' || canonical === 'SUBMISSION_STARTED')) {
    claimExpiresAt = computeClaimExpiresAt(new Date())
    const renewed = await SmsFallbackJob.findOneAndUpdate(
      {
        _id: input.jobId,
        userId: input.userId,
        status: { $in: ['claimed', 'sending'] },
        ...(input.claimToken ? { claimToken: input.claimToken } : {}),
        ...(input.attemptId ? { attemptId: input.attemptId } : {}),
      },
      {
        $set: { claimExpiresAt },
        $inc: { serverRevision: 1 },
      },
      { new: true, projection: { claimExpiresAt: 1, serverRevision: 1 } }
    )
    if (renewed) {
      claimExpiresAt = renewed.claimExpiresAt || claimExpiresAt
      serverRevision = renewed.serverRevision ?? ((serverRevision || 0) + 1)
    }
  }

  return {
    valid: true,
    job,
    canonicalStatus: canonical,
    claimExpiresAt,
    serverRevision,
  }
}

export function assertTransition(
  from: CanonicalPhoneStatus | null | undefined,
  to: CanonicalPhoneStatus
): boolean {
  return canTransitionCanonical(from, to)
}
