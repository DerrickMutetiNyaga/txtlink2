/**
 * Super-admin resend for one customer account.
 * Provider resends are charged inside retryProviderForMessage.
 * Phone resends are charged here before the message is queued.
 */
import mongoose from 'mongoose'
import { SmsMessage, type ISmsMessage } from '@/lib/db/models'
import { createOrUpdatePhoneFallbackJob } from '@/lib/services/sms-fallback/create-fallback-job'
import { retryProviderForMessage } from '@/lib/services/sms-fallback/provider-retry'
import { bulkRetryActionableSms, type BulkRetryChannel } from '@/lib/services/sms-fallback/bulk-retry'
import { chargeResendCredits } from '@/lib/services/credits/charge-resend'

export async function resendAccountMessage(params: {
  userId: mongoose.Types.ObjectId
  messageId: string
  channel: BulkRetryChannel
}): Promise<{ success: boolean; error?: string; message?: string }> {
  if (!mongoose.Types.ObjectId.isValid(params.messageId)) {
    return { success: false, error: 'Invalid message id' }
  }

  if (params.channel === 'provider') {
    const result = await retryProviderForMessage(params.messageId, params.userId, {
      forceManual: true,
    })
    return result.success
      ? { success: true, message: 'Resent through the Sender ID provider. Credits were charged.' }
      : { success: false, error: result.error || 'Could not resend' }
  }

  const sms = await SmsMessage.findOne({ _id: params.messageId, userId: params.userId }).lean()
  if (!sms) return { success: false, error: 'Message not found' }
  if (sms.status === 'delivered') {
    return { success: false, error: 'Message already delivered' }
  }

  const charged = await chargeResendCredits(params.userId, sms)
  if (!charged.ok) return { success: false, error: charged.error }

  const queued = await createOrUpdatePhoneFallbackJob(sms as ISmsMessage & { _id: unknown }, {
    resetExisting: true,
  })
  if (!queued.ok) return { success: false, error: queued.error || 'Could not queue the phone resend' }

  await SmsMessage.findByIdAndUpdate(sms._id, {
    status: 'queued',
    deliveryMethod: 'android_phone_gateway',
    fallbackStatus: 'queued_for_phone',
    fallbackQueued: true,
    nextCheckAt: null,
    failedAt: null,
    finalizedAt: null,
  })

  return {
    success: true,
    message: 'Queued on the phone gateway. Credits were charged.',
  }
}

export async function resendAccountMessages(params: {
  userId: string
  channel: BulkRetryChannel
  view?: string
}) {
  const result = await bulkRetryActionableSms({
    userId: params.userId,
    channel: params.channel,
    view: params.view || 'failed',
    limit: 500,
  })
  return {
    ...result,
    message: result.started
      ? `${result.message} Each resent SMS is charged.`
      : result.message,
  }
}
