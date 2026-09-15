/**
 * 500-job Phone Gateway load + race tests.
 *
 * These measure in-process handler/claim logic with an atomic in-memory store.
 * They do not claim live MongoDB or HTTP latency. Timings below are labeled
 * IN_PROCESS so they cannot be mistaken for production API numbers.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'
import mongoose from 'mongoose'
import { NextRequest } from 'next/server'
import {
  generateAttemptId,
  generateClaimToken,
} from '@/lib/services/sms-gateway/atomic-claim'
import {
  precheckPhoneSentStatus,
  precheckPhoneDeliveredStatus,
  parseGatewayStatusBody,
} from '@/lib/services/sms-gateway/phone-status-routes'
import { canTransitionCanonical } from '@/lib/services/sms-gateway/canonical-status'
import { getClaimLeaseSeconds } from '@/lib/services/sms-gateway/claim-lease'
import { SERVER_FETCH_BATCH_SIZE } from '@/lib/services/sms-gateway/pending-query'
import { buildStatusEventIdentity, statusEventKey } from '@/lib/services/sms-gateway/status-event'
import { nowMs, elapsedMs } from '@/lib/services/sms-gateway/timing'

interface MemJob {
  _id: mongoose.Types.ObjectId
  userId: mongoose.Types.ObjectId
  status: string
  canonicalStatus: string
  assignedDeviceId: string | null
  claimedByDeviceId: string | null
  lockedBy: string | null
  claimToken: string | null
  attemptId: string | null
  attempts: number
  requiresTopUp: boolean
  cancelledAt: Date | null
  submissionStartedAt: Date | null
  claimExpiresAt: Date | null
  createdAt: Date
  failureCode?: string | null
  serverRevision: number
  isTest: boolean
  message: string
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

class AtomicJobStore {
  jobs: MemJob[] = []
  private lock: Promise<void> = Promise.resolve()

  private async withLock<T>(fn: () => T): Promise<T> {
    const previous = this.lock
    let release: () => void = () => undefined
    this.lock = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return fn()
    } finally {
      release()
    }
  }

  seed(count: number, userId: mongoose.Types.ObjectId): void {
    const base = Date.now()
    for (let i = 0; i < count; i++) {
      this.jobs.push({
        _id: new mongoose.Types.ObjectId(),
        userId,
        status: 'pending',
        canonicalStatus: 'QUEUED_FOR_PHONE',
        assignedDeviceId: null,
        claimedByDeviceId: null,
        lockedBy: null,
        claimToken: null,
        attemptId: null,
        attempts: 0,
        requiresTopUp: false,
        cancelledAt: null,
        submissionStartedAt: null,
        claimExpiresAt: null,
        createdAt: new Date(base + i),
        serverRevision: 0,
        isTest: true,
        message: 'test',
      })
    }
  }

  claimNext(userId: mongoose.Types.ObjectId, deviceId: string): Promise<MemJob | null> {
    return this.withLock(() => {
      const job = this.jobs
        .filter(
          (j) =>
            j.userId.equals(userId) &&
            j.status === 'pending' &&
            j.requiresTopUp !== true &&
            j.cancelledAt == null &&
            (!j.assignedDeviceId || j.assignedDeviceId === deviceId)
        )
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0]
      if (!job) return null
      job.status = 'claimed'
      job.canonicalStatus = 'CLAIMED_FOR_PHONE'
      job.claimedByDeviceId = deviceId
      job.assignedDeviceId = deviceId
      job.lockedBy = deviceId
      job.claimToken = generateClaimToken()
      job.attemptId = generateAttemptId()
      job.attempts += 1
      job.claimExpiresAt = new Date(Date.now() + getClaimLeaseSeconds() * 1000)
      job.serverRevision += 1
      return { ...job }
    })
  }

  markSending(jobId: string, deviceId: string, attemptId: string): MemJob | null {
    const job = this.jobs.find((j) => String(j._id) === jobId)
    if (!job) return null
    if (job.attemptId !== attemptId) return null
    if (job.claimedByDeviceId !== deviceId) return null
    if (job.status === 'submission_unknown') return null
    if (job.status === 'sending') return { ...job }
    if (job.status !== 'claimed') return null
    job.status = 'sending'
    job.canonicalStatus = 'SUBMISSION_STARTED'
    job.submissionStartedAt = new Date()
    job.serverRevision += 1
    return { ...job }
  }

  markSent(jobId: string, deviceId: string, attemptId: string): { job: MemJob; duplicate: boolean } | null {
    const job = this.jobs.find((j) => String(j._id) === jobId)
    if (!job) return null
    const parsed = parseGatewayStatusBody({ attemptId }, 'sent')
    const pre = precheckPhoneSentStatus(job as any, parsed, deviceId)
    if (!pre.ok) return null
    if (pre.duplicate) return { job: { ...job }, duplicate: true }
    job.status = 'sent'
    job.canonicalStatus = 'SENT_VIA_PHONE'
    job.serverRevision += 1
    return { job: { ...job }, duplicate: false }
  }

  markDelivered(
    jobId: string,
    deviceId: string,
    attemptId: string
  ): { job: MemJob; duplicate: boolean } | null {
    const job = this.jobs.find((j) => String(j._id) === jobId)
    if (!job) return null
    const parsed = parseGatewayStatusBody({ attemptId }, 'delivered')
    const pre = precheckPhoneDeliveredStatus(job as any, parsed, deviceId)
    if (!pre.ok) return null
    if (pre.duplicate) return { job: { ...job }, duplicate: true }
    job.status = 'delivered'
    job.canonicalStatus = 'DELIVERED_VIA_PHONE'
    job.serverRevision += 1
    return { job: { ...job }, duplicate: false }
  }

  expireUnstartedClaims(): { safeReclaimed: number; markedUnknown: number } {
    const now = Date.now()
    let safeReclaimed = 0
    let markedUnknown = 0
    for (const job of this.jobs) {
      if (!job.claimExpiresAt || job.claimExpiresAt.getTime() > now) continue
      if (job.status === 'claimed' && !job.submissionStartedAt) {
        job.status = 'pending'
        job.canonicalStatus = 'QUEUED_FOR_PHONE'
        job.claimToken = null
        job.attemptId = null
        job.claimedByDeviceId = null
        job.claimExpiresAt = null
        safeReclaimed++
      } else if (job.status === 'sending' || (job.status === 'claimed' && job.submissionStartedAt)) {
        job.status = 'submission_unknown'
        job.canonicalStatus = 'SUBMISSION_UNKNOWN'
        markedUnknown++
      }
    }
    return { safeReclaimed, markedUnknown }
  }
}

describe('500 JOB TEST', () => {
  const userId = new mongoose.Types.ObjectId()
  const store = new AtomicJobStore()

  beforeEach(() => {
    store.jobs = []
    store.seed(500, userId)
  })

  it('two devices never claim the same job; 500 unique claims', async () => {
    const pendingMs: number[] = []
    const claimedIds = new Set<string>()
    let totalClaims = 0
    let duplicateClaims = 0

    const poll = async (deviceId: string) => {
      const started = nowMs()
      const batch: MemJob[] = []
      for (let i = 0; i < SERVER_FETCH_BATCH_SIZE; i++) {
        const job = await store.claimNext(userId, deviceId)
        if (!job) break
        batch.push(job)
      }
      pendingMs.push(elapsedMs(started))
      return batch
    }

    while (store.jobs.some((j) => j.status === 'pending')) {
      const [a, b] = await Promise.all([poll('device-a'), poll('device-b')])
      for (const job of [...a, ...b]) {
        totalClaims++
        const id = String(job._id)
        if (claimedIds.has(id)) duplicateClaims++
        claimedIds.add(id)
      }
      if (a.length === 0 && b.length === 0) break
    }

    const uniqueJobs = claimedIds.size
    expect(duplicateClaims).toBe(0)
    expect(uniqueJobs).toBe(500)
    expect(totalClaims).toBe(500)
    expect(store.jobs.filter((j) => j.status === 'pending')).toHaveLength(0)
    expect(store.jobs.filter((j) => j.status === 'claimed')).toHaveLength(500)

    const owners = new Map<string, string>()
    for (const job of store.jobs) {
      const id = String(job._id)
      if (owners.has(id) && owners.get(id) !== job.claimedByDeviceId) {
        throw new Error('job claimed by two devices')
      }
      owners.set(id, job.claimedByDeviceId || '')
    }

    console.log(
      JSON.stringify({
        report: '500 JOB TEST (in-process atomic store)',
        TOTAL_CLAIMS: totalClaims,
        UNIQUE_JOBS: uniqueJobs,
        DUPLICATE_CLAIMS: duplicateClaims,
        IN_PROCESS_P50_PENDING_BATCH_MS: percentile(pendingMs, 50),
        IN_PROCESS_P95_PENDING_BATCH_MS: percentile(pendingMs, 95),
      })
    )
  })

  it('full lifecycle /sending /sent /delivered is idempotent and never regresses', async () => {
    const sendingMs: number[] = []
    const sentMs: number[] = []
    const deliveredMs: number[] = []
    const eventKeys = new Set<string>()
    let backendErrors = 0
    let submissionUnknown = 0

    const jobs: MemJob[] = []
    for (let i = 0; i < 500; i++) {
      const job = await store.claimNext(userId, 'device-a')
      if (!job) break
      jobs.push(job)
    }
    expect(jobs).toHaveLength(500)

    for (const claimed of jobs) {
      const t0 = nowMs()
      const sending = store.markSending(String(claimed._id), 'device-a', claimed.attemptId!)
      sendingMs.push(elapsedMs(t0))
      if (!sending) {
        backendErrors++
        continue
      }
      const sendingAgain = store.markSending(String(claimed._id), 'device-a', claimed.attemptId!)
      expect(sendingAgain?.attempts).toBe(claimed.attempts)

      const t1 = nowMs()
      const sent = store.markSent(String(claimed._id), 'device-a', claimed.attemptId!)
      sentMs.push(elapsedMs(t1))
      if (!sent) backendErrors++
      const sentDup = store.markSent(String(claimed._id), 'device-a', claimed.attemptId!)
      expect(sentDup?.duplicate).toBe(true)

      const t2 = nowMs()
      const delivered = store.markDelivered(String(claimed._id), 'device-a', claimed.attemptId!)
      deliveredMs.push(elapsedMs(t2))
      if (!delivered) backendErrors++
      const delDup = store.markDelivered(String(claimed._id), 'device-a', claimed.attemptId!)
      expect(delDup?.duplicate).toBe(true)

      const regress = store.markSent(String(claimed._id), 'device-a', claimed.attemptId!)
      expect(regress).toBeNull()
      expect(
        canTransitionCanonical('DELIVERED_VIA_PHONE', 'SENT_VIA_PHONE')
      ).toBe(false)

      const identity = buildStatusEventIdentity({
        jobId: String(claimed._id),
        attemptId: claimed.attemptId,
        eventType: 'sent',
      })
      const key = statusEventKey(identity)
      expect(eventKeys.has(key)).toBe(false)
      eventKeys.add(key)
    }

    submissionUnknown = store.jobs.filter((j) => j.status === 'submission_unknown').length
    expect(store.jobs.every((j) => j.status === 'delivered')).toBe(true)
    expect(backendErrors).toBe(0)
    expect(submissionUnknown).toBe(0)

    console.log(
      JSON.stringify({
        SUBMISSION_UNKNOWN: submissionUnknown,
        BACKEND_ERRORS: backendErrors,
        IN_PROCESS_P95_SENDING_MS: percentile(sendingMs, 95),
        IN_PROCESS_P95_SENT_MS: percentile(sentMs, 95),
        IN_PROCESS_P95_DELIVERED_MS: percentile(deliveredMs, 95),
      })
    )
  })

  it('expired unstarted claims reclaim; submission-started become SUBMISSION_UNKNOWN and do not resend', async () => {
    const a = await store.claimNext(userId, 'device-a')
    const b = await store.claimNext(userId, 'device-a')
    expect(a && b).toBeTruthy()
    store.markSending(String(b!._id), 'device-a', b!.attemptId!)
    a!.claimExpiresAt = new Date(Date.now() - 1000)
    b!.claimExpiresAt = new Date(Date.now() - 1000)
    const liveA = store.jobs.find((j) => j._id.equals(a!._id))!
    const liveB = store.jobs.find((j) => j._id.equals(b!._id))!
    liveA.claimExpiresAt = new Date(Date.now() - 1000)
    liveB.claimExpiresAt = new Date(Date.now() - 1000)

    const recovery = store.expireUnstartedClaims()
    expect(recovery.safeReclaimed).toBeGreaterThanOrEqual(1)
    expect(recovery.markedUnknown).toBeGreaterThanOrEqual(1)
    expect(liveA.status).toBe('pending')
    expect(liveB.status).toBe('submission_unknown')
    expect(store.markSending(String(liveB._id), 'device-a', b!.attemptId!)).toBeNull()
    expect(canTransitionCanonical('SUBMISSION_UNKNOWN', 'QUEUED_FOR_PHONE')).toBe(false)
  })

  it('stale attempt and network retry do not create a second attempt', async () => {
    const job = await store.claimNext(userId, 'device-a')
    expect(job).toBeTruthy()
    const attemptsBefore = job!.attempts
    store.markSending(String(job!._id), 'device-a', job!.attemptId!)
    expect(store.markSent(String(job!._id), 'device-a', generateAttemptId())).toBeNull()
    const retry = store.markSent(String(job!._id), 'device-a', job!.attemptId!)
    expect(retry?.duplicate || retry?.job.status === 'sent').toBe(true)
    expect(store.jobs.find((j) => j._id.equals(job!._id))!.attempts).toBe(attemptsBefore)
  })
})

describe('route handler 500-job drain (mocked DB, measured in-process)', () => {
  it('pending route mock drain documents batch size 50', async () => {
    vi.resetModules()
    const userId = new mongoose.Types.ObjectId()
    const deviceMongoId = new mongoose.Types.ObjectId()
    const jobs: Array<{ _id: mongoose.Types.ObjectId; status: string; claimedBy?: string }> = []
    for (let i = 0; i < 500; i++) {
      jobs.push({ _id: new mongoose.Types.ObjectId(), status: 'pending' })
    }

    vi.doMock('@/lib/db/connect', () => ({ default: vi.fn().mockResolvedValue(undefined) }))
    vi.doMock('@/lib/services/sms-gateway/auth', () => ({
      validateGatewayDevice: vi.fn().mockResolvedValue({
        ok: true,
        device: {
          _id: deviceMongoId,
          userId,
          boundDeviceName: 'Pixel',
          boundSimLabel: 'SIM 1',
          requiresTopUp: false,
        },
        identity: { deviceId: 'android-1', deviceName: 'Pixel', simLabel: 'SIM 1' },
      }),
      gatewayAuthErrorResponse: vi.fn(),
    }))
    vi.doMock('@/lib/services/sms-gateway/diagnostics', () => ({
      recordGatewayConnectionDiagnostic: vi.fn().mockResolvedValue(undefined),
    }))
    vi.doMock('@/lib/services/sms-gateway/claim-recovery', () => ({
      schedulePendingQueueMaintenance: vi.fn(),
      reclaimExpiredClaims: vi.fn().mockResolvedValue({ safeReclaimed: 0, markedUnknown: 0 }),
    }))
    vi.doMock('@/lib/db/models', () => ({
      SmsFallbackJob: {
        findOneAndUpdate: vi.fn(async (filter: any, update: any) => {
          const job = jobs.find((j) => {
            if (j.status !== 'pending') return false
            if (filter._id?.$nin && filter._id.$nin.some((id: any) => String(id) === String(j._id))) {
              return false
            }
            return true
          })
          if (!job) return null
          job.status = 'claimed'
          job.claimedBy = String(deviceMongoId)
          return {
            _id: job._id,
            originalSmsId: `test_${job._id}`,
            recipientPhone: '254700000000',
            normalizedPhone: '254700000000',
            message: 'test',
            status: 'claimed',
            isTest: true,
            createdAt: new Date(),
            attempts: 1,
            claimToken: generateClaimToken(),
            attemptId: generateAttemptId(),
            claimExpiresAt: new Date(Date.now() + 600000),
            assignedDeviceId: String(deviceMongoId),
            claimedByDeviceId: String(deviceMongoId),
            canonicalStatus: 'CLAIMED_FOR_PHONE',
            serverRevision: 1,
            ...(update.$set || {}),
          }
        }),
        updateMany: vi.fn().mockResolvedValue({ modifiedCount: 0 }),
      },
      SmsMessage: { findById: vi.fn(), findByIdAndUpdate: vi.fn() },
      SmsGatewayDevice: { updateOne: vi.fn() },
    }))

    const { GET } = await import('@/app/api/sms-gateway/jobs/pending/route')
    const pendingMs: number[] = []
    let unique = 0
    for (let round = 0; round < 12; round++) {
      const started = nowMs()
      const req = new NextRequest('https://txtlink.co.ke/api/sms-gateway/jobs/pending?limit=50', {
        headers: { authorization: 'Bearer gw_live_test' },
      })
      const res = await GET(req)
      pendingMs.push(elapsedMs(started))
      expect(res.status).toBe(200)
      const json = await res.json()
      unique += json.jobs.length
      if (json.jobs.length === 0) break
      expect(json.jobs.length).toBeLessThanOrEqual(50)
    }

    expect(unique).toBe(500)
    console.log(
      JSON.stringify({
        IN_PROCESS_ROUTE_P50_PENDING_MS: percentile(pendingMs, 50),
        IN_PROCESS_ROUTE_P95_PENDING_MS: percentile(pendingMs, 95),
        MONGODB_FULL_SCANS: 'not measured (no live MongoDB explain in unit tests)',
      })
    )
  })
})
