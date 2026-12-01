import type { ISmsMessage } from '@/lib/db/models'
import { MANUAL_COMPLETED_CAUSE } from '@/lib/services/sms-history/actionable'
import { getFailureReason } from '@/lib/services/sms-history/format'

/**
 * Plain reason an SMS is not confirmed delivered. Delivered messages return null.
 */
export function explainMessageHoldup(msg: Pick<
  ISmsMessage,
  | 'status'
  | 'deliveryCause'
  | 'errorMessage'
  | 'errorCode'
  | 'fallbackStatus'
  | 'fallbackFailureReason'
  | 'requiresPhoneTopUp'
  | 'providerStatus'
  | 'deliveryMethod'
>): string | null {
  if (msg.status === 'delivered' && msg.deliveryCause === MANUAL_COMPLETED_CAUSE) {
    return 'Marked completed manually. The network did not confirm delivery.'
  }
  if (msg.status === 'delivered') return null

  if (msg.requiresPhoneTopUp || msg.fallbackStatus === 'phone_requires_topup') {
    return 'The Android phone needs airtime before it can send.'
  }
  if (msg.fallbackStatus === 'phone_failed' || msg.deliveryMethod === 'android_phone_gateway_failed') {
    return msg.fallbackFailureReason || msg.errorMessage || 'The phone gateway failed to send this SMS.'
  }
  if (msg.fallbackStatus === 'queued_for_phone') {
    return 'Waiting for the Android phone. It has not picked this SMS up yet.'
  }
  if (msg.fallbackStatus === 'sending_via_phone') {
    return 'The phone is sending this SMS now.'
  }
  if (msg.fallbackStatus === 'sent_via_phone') {
    return 'The phone reported sent. The handset delivery is not confirmed yet.'
  }
  if (msg.fallbackStatus === 'retrying_provider') {
    return 'A resend through the Sender ID provider is in progress.'
  }

  const failedLike = ['failed', 'expired', 'rejected', 'undeliverable', 'provider_timeout'].includes(msg.status)
  if (failedLike) {
    return (
      getFailureReason(msg as ISmsMessage) ||
      msg.errorMessage ||
      msg.deliveryCause ||
      msg.errorCode ||
      'The provider rejected this SMS and did not return a reason.'
    )
  }

  if (msg.status === 'sent') {
    return msg.providerStatus
      ? `Submitted to the provider (${msg.providerStatus}). Waiting for a delivery report.`
      : 'Submitted to the provider. Waiting for a delivery report.'
  }

  if (msg.status === 'queued' || msg.status === 'processing' || msg.status === 'retrying') {
    return msg.errorMessage || 'Still in the send queue. It has not been accepted by the provider or phone yet.'
  }

  return msg.errorMessage || msg.deliveryCause || 'This SMS has not been delivered.'
}
