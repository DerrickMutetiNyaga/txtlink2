import { describe, it, expect } from 'vitest'
import { explainMessageHoldup } from '@/lib/services/sms-history/why-not-sending'
import type { ISmsMessage } from '@/lib/db/models'

function message(partial: Partial<ISmsMessage>): ISmsMessage {
  return partial as ISmsMessage
}

describe('explainMessageHoldup', () => {
  it('says nothing extra for a real delivery', () => {
    expect(explainMessageHoldup(message({ status: 'delivered' }))).toBeNull()
  })

  it('explains a provider failure', () => {
    expect(
      explainMessageHoldup(
        message({ status: 'failed', errorMessage: 'Absent subscriber' })
      )
    ).toBe('Absent subscriber')
  })

  it('explains a phone that has not picked the SMS up', () => {
    expect(
      explainMessageHoldup(message({ status: 'queued', fallbackStatus: 'queued_for_phone' }))
    ).toContain('Waiting for the Android phone')
  })

  it('explains a phone that needs airtime', () => {
    expect(
      explainMessageHoldup(message({ status: 'failed', requiresPhoneTopUp: true }))
    ).toContain('airtime')
  })

  it('explains a message that was only submitted', () => {
    expect(explainMessageHoldup(message({ status: 'sent' }))).toContain('Waiting for a delivery report')
  })
})
