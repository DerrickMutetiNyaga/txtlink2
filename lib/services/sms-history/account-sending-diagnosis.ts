import mongoose from 'mongoose'
import {
  SenderId,
  SmsGatewayDevice,
  SmsMessage,
  SystemSettings,
  User,
  UserSenderId,
} from '@/lib/db/models'
import { FAILED_LIKE_STATUSES } from '@/lib/services/sms-history/constants'
import { resolveHostPinnacleCredentials } from '@/lib/services/hostpinnacle/credentials'
import { computeGatewayConnectionStatus } from '@/lib/services/sms-gateway/status'

export type SendingBlocker = {
  code: string
  message: string
}

export type AccountSendingDiagnosis = {
  blockers: SendingBlocker[]
  failureReasons: Array<{ reason: string; count: number }>
  summary: string
}

export async function diagnoseAccountSending(
  userId: mongoose.Types.ObjectId
): Promise<AccountSendingDiagnosis> {
  const [user, settings, senderLinks, device, failureRows] = await Promise.all([
    User.findById(userId).select('isActive creditsBalance routeAllSmsViaPhoneGateway').lean(),
    SystemSettings.findOne().select('smsSendingEnabled').lean(),
    UserSenderId.find({ userId }).select('senderId').lean(),
    SmsGatewayDevice.findOne({ userId }).lean(),
    SmsMessage.aggregate([
      { $match: { userId, status: { $in: [...FAILED_LIKE_STATUSES] } } },
      {
        $group: {
          _id: { $ifNull: ['$deliveryCause', { $ifNull: ['$errorMessage', '$errorCode'] }] },
          count: { $sum: 1 },
        },
      },
      { $sort: { count: -1 } },
      { $limit: 5 },
    ]),
  ])

  const blockers: SendingBlocker[] = []
  if (!user) {
    return {
      blockers: [{ code: 'missing_account', message: 'This account no longer exists.' }],
      failureReasons: [],
      summary: 'This account no longer exists.',
    }
  }

  if (user.isActive === false) {
    blockers.push({
      code: 'suspended',
      message: 'This account is suspended, so new sends are blocked.',
    })
  }
  if (settings?.smsSendingEnabled === false) {
    blockers.push({
      code: 'sending_disabled',
      message: 'SMS sending is turned off for the whole system in Super Admin settings.',
    })
  }
  if ((user.creditsBalance ?? 0) <= 0) {
    blockers.push({
      code: 'no_credits',
      message: 'This account has no SMS credits, so new messages cannot be sent.',
    })
  }

  const senderIds = senderLinks.map((link) => link.senderId).filter(Boolean)
  const activeSenderCount = senderIds.length
    ? await SenderId.countDocuments({ _id: { $in: senderIds }, status: 'active' })
    : 0
  if (activeSenderCount === 0) {
    blockers.push({
      code: 'no_sender_id',
      message: 'No active Sender ID is assigned to this account.',
    })
  }

  const usesPhone = user.routeAllSmsViaPhoneGateway === true
  if (usesPhone) {
    if (!device) {
      blockers.push({
        code: 'phone_missing',
        message: 'SMS is routed to the phone gateway, but this account has no phone connected.',
      })
    } else {
      const connection = computeGatewayConnectionStatus(device)
      if (device.pausedAt) {
        blockers.push({
          code: 'phone_paused',
          message: device.pauseReason
            ? `The phone gateway is paused: ${device.pauseReason}`
            : 'The phone gateway is paused.',
        })
      }
      if (device.requiresTopUp) {
        blockers.push({
          code: 'phone_topup',
          message: 'The phone gateway needs an airtime reload before it can send.',
        })
      }
      if (device.isSmsPermissionGranted === false) {
        blockers.push({
          code: 'phone_permission',
          message: 'The Android app does not have SMS permission.',
        })
      }
      if (!connection.isOnline) {
        blockers.push({
          code: 'phone_offline',
          message: `The phone gateway is ${connection.connectionStatus.replace('_', ' ')}, so queued SMS will wait.`,
        })
      }
      if (device.lastFailureReason) {
        blockers.push({
          code: 'phone_last_failure',
          message: `Last phone failure: ${device.lastFailureReason}`,
        })
      }
    }
  } else {
    const creds = await resolveHostPinnacleCredentials(userId)
    if (!creds) {
      blockers.push({
        code: 'provider_not_configured',
        message: 'HostPinnacle is not configured, so Sender ID sends cannot leave the server.',
      })
    }
  }

  const failureReasons = failureRows.map((row) => ({
    reason: row._id ? String(row._id) : 'Unknown provider error',
    count: row.count as number,
  }))

  const summary = blockers.length
    ? blockers.map((item) => item.message).join(' ')
    : failureReasons.length
      ? `Sending is set up. Recent failures are mostly: ${failureReasons[0].reason}.`
      : 'No account-level block found. Individual messages below show their own status.'

  return { blockers, failureReasons, summary }
}
