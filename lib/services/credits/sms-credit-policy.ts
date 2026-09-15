/**
 * SMS credit policy: once credits are deducted for a send, they are kept.
 * Failed provider submits, DLR failures, phone-gateway queue failures, and
 * async errors must never return credits to the user.
 */

export const SMS_FAILED_SEND_REFUNDS_ENABLED = false

export function shouldRefundFailedSmsCredits(): boolean {
  return SMS_FAILED_SEND_REFUNDS_ENABLED
}
