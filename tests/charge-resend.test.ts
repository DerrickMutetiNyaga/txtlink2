import { describe, it, expect } from 'vitest'
import { creditsForSmsMessage } from '@/lib/services/credits/charge-resend'

describe('creditsForSmsMessage', () => {
  it('charges segments times recipients on a resend', () => {
    expect(creditsForSmsMessage({ segments: 2, toNumbers: ['+254700000001', '+254700000002'] })).toBe(4)
  })

  it('charges at least one credit', () => {
    expect(creditsForSmsMessage({ segments: 0, toNumbers: [] })).toBe(1)
  })
})
