import { describe, it, expect } from 'vitest'
import { prepareSmsForSend } from '@/lib/services/hostpinnacle/sms-encoding'

describe('prepareSmsForSend', () => {
  it('rewrites a curly apostrophe so the message sends as text', () => {
    const prepared = prepareSmsForSend('We\u2019re always ready to help.')
    expect(prepared.msg).toBe("We're always ready to help.")
    expect(prepared.msgType).toBe('text')
  })

  it('sends true unicode as unicode instead of text', () => {
    const prepared = prepareSmsForSend('Habari 😊')
    expect(prepared.msgType).toBe('unicode')
  })

  it('keeps plain English as text', () => {
    const prepared = prepareSmsForSend('Dear Valued Customer, thank you.')
    expect(prepared.msgType).toBe('text')
  })
})
