import { describe, it, expect } from 'vitest'
import mongoose from 'mongoose'
import { buildActionableSmsFilter, buildMarkCompletedFilter } from '@/lib/services/sms-history/actionable'
import { bucketStatusCounts } from '@/lib/services/sms-history/delivery-stats'
import { getDisplayStatus } from '@/lib/services/sms-history/format'
import type { ISmsMessage } from '@/lib/db/models'

describe('pending & failed desk filter', () => {
  const userId = new mongoose.Types.ObjectId()

  it('excludes phone-delivered and phone-sent messages', () => {
    const pending = buildActionableSmsFilter(userId, 'pending') as {
      fallbackStatus: { $nin: string[] }
      status: { $ne: string }
    }
    const all = buildActionableSmsFilter(userId, 'all') as {
      fallbackStatus: { $nin: string[] }
    }

    expect(pending.status.$ne).toBe('delivered')
    expect(pending.fallbackStatus.$nin).toEqual(
      expect.arrayContaining(['delivered_via_phone', 'sent_via_phone'])
    )
    expect(all.fallbackStatus.$nin).toEqual(
      expect.arrayContaining(['delivered_via_phone', 'sent_via_phone'])
    )
  })

  it('excludes messages the user marked completed', () => {
    const all = buildActionableSmsFilter(userId, 'all') as {
      deliveryCause: { $ne: string }
    }
    expect(all.deliveryCause.$ne).toBe('manually_completed_by_user')
  })
})

describe('mark completed filter', () => {
  const userId = new mongoose.Types.ObjectId()

  it('marks failed and pending statuses and leaves delivered messages alone', () => {
    const all = buildMarkCompletedFilter(userId, 'all') as {
      status: { $in: string[] }
    }
    expect(all.status.$in).toEqual(
      expect.arrayContaining(['queued', 'sent', 'failed', 'expired'])
    )
    expect(all.status.$in).not.toContain('delivered')
  })

  it('marks only the selected bucket', () => {
    const pending = buildMarkCompletedFilter(userId, 'pending') as {
      status: { $in: string[] }
    }
    const failed = buildMarkCompletedFilter(userId, 'failed') as {
      status: { $in: string[] }
    }
    expect(pending.status.$in).toContain('sent')
    expect(pending.status.$in).not.toContain('failed')
    expect(failed.status.$in).toContain('failed')
    expect(failed.status.$in).not.toContain('sent')
  })
})

describe('delivery card counts', () => {
  it('moves only failed and pending buckets into the card totals', () => {
    const stats = bucketStatusCounts(
      { delivered: 99949, failed: 4, sent: 40, queued: 9 },
      100002
    )
    expect(stats.delivered.count).toBe(99949)
    expect(stats.failed.count).toBe(4)
    expect(stats.pending.count).toBe(49)
    expect(stats.delivered.percentage).toBe(100)
    expect(stats.failed.percentage).toBe(0)
    expect(stats.pending.percentage).toBe(0)
  })
})

describe('getDisplayStatus', () => {
  it('does not label sent-via-phone as delivered', () => {
    expect(
      getDisplayStatus({
        status: 'sent',
        fallbackStatus: 'sent_via_phone',
        deliveryMethod: 'android_phone_gateway',
      } as ISmsMessage)
    ).toBe('Sent via Phone')
  })

  it('labels confirmed phone delivery as delivered via phone', () => {
    expect(
      getDisplayStatus({
        status: 'delivered',
        fallbackStatus: 'delivered_via_phone',
        deliveryMethod: 'android_phone_gateway',
      } as ISmsMessage)
    ).toBe('Delivered via Phone')
  })
})
