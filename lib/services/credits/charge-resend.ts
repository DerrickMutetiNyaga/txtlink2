/**
 * Every resend is a new SMS attempt and must deduct credits up front.
 * If the resend later fails, the charge stays.
 */
import mongoose from 'mongoose'
import { User, type ISmsMessage } from '@/lib/db/models'
import { queueLowBalanceAlertSync } from '@/lib/services/sms/low-balance-alert'

export function creditsForSmsMessage(sms: Pick<ISmsMessage, 'segments' | 'toNumbers'>): number {
  const recipients = Array.isArray(sms.toNumbers) && sms.toNumbers.length > 0 ? sms.toNumbers.length : 1
  const segments = sms.segments > 0 ? sms.segments : 1
  return segments * recipients
}

export async function chargeResendCredits(
  userId: mongoose.Types.ObjectId | string,
  sms: Pick<ISmsMessage, 'segments' | 'toNumbers'>
): Promise<{ ok: true; credits: number; balance: number } | { ok: false; credits: number; error: string }> {
  const credits = creditsForSmsMessage(sms)
  const updated = await User.findOneAndUpdate(
    { _id: userId, creditsBalance: { $gte: credits } },
    { $inc: { creditsBalance: -credits } },
    { new: true }
  )

  if (!updated) {
    return {
      ok: false,
      credits,
      error: `Insufficient SMS credits. This resend needs ${credits} credit${credits === 1 ? '' : 's'}.`,
    }
  }

  queueLowBalanceAlertSync(userId, updated.creditsBalance || 0)
  return { ok: true, credits, balance: updated.creditsBalance || 0 }
}
