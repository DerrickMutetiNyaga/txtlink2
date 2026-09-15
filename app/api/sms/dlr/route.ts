/**
 * Delivery Report Webhook Handler
 * POST /api/sms/dlr
 *
 * Receives delivery status updates from HostPinnacle.
 * HostPinnacle "Update Webhook" parameters (use exact names):
 * Transaction ID: Transactionid | Message ID: Messageid | Error Code: ErrorCode
 * Mobile Number: mobileNo | Received Time: ReceivedTime | Delivered Time: DeliveredTime
 * If you use WEBHOOK_SECRET, add it to the URL in HostPinnacle: https://yourdomain.com/api/sms/dlr?secret=YOUR_SECRET
 */

import { NextRequest, NextResponse } from 'next/server'
import connectDB from '@/lib/db/connect'
import { SmsMessage, WebhookLog, UserWebhook } from '@/lib/db/models'
import { sendWebhook } from '@/lib/services/webhook/delivery'
import { getSharedSynchronizer } from '@/lib/services/sms-status/build-synchronizer'
import { resolveHostPinnacleDlrStatus } from '@/lib/services/sms-status/status-mapper'
import { maskPhone } from '@/lib/utils/log-sanitize'

const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET

export async function POST(request: NextRequest) {
  // Always return 200 so HostPinnacle does not show 400. Some gateways expect status/success in body.
  const ok = (body: object = { received: true, status: 'ok', success: true }) => NextResponse.json(body)

  try {
    await connectDB()
  } catch (dbErr: any) {
    console.error('DLR connectDB error:', dbErr)
    return ok()
  }

  const secret = request.headers.get('x-webhook-secret') || request.nextUrl.searchParams.get('secret')
  if (WEBHOOK_SECRET && secret !== WEBHOOK_SECRET) {
    // Still return 200 so HostPinnacle test doesn't "refuse". Log the reject.
    console.warn('DLR webhook rejected: invalid or missing secret')
    return ok()
  }

  function normalizePayload(data: Record<string, unknown>): Record<string, unknown> {
  const keyMap: Record<string, string> = {
    Transactionid: 'transactionId',
    Messageid: 'messageId',
    ErrorCode: 'errorCode',
    mobileNo: 'mobileNumber',
    MobileNumber: 'mobileNumber',
    ReceivedTime: 'receivedTime',
    DeliveredTime: 'deliveredTime',
    // HostPinnacle portal columns / alternate webhook param names
    Status: 'status',
    DLRStatus: 'status',
    dlrstatus: 'status',
    Cause: 'cause',
    ErrorCause: 'cause',
    errorCause: 'cause',
  }
  const out = { ...data }
  for (const [k, v] of Object.entries(keyMap)) {
    if (data[k] !== undefined && out[v] === undefined) (out as any)[v] = data[k]
  }
  return out
}

  try {
    let data: any
    const contentType = request.headers.get('content-type')

    if (contentType?.includes('application/x-www-form-urlencoded')) {
      const formData = await request.formData()
      data = Object.fromEntries(formData.entries())
    } else {
      try {
        data = await request.json()
      } catch {
        data = {}
      }
    }

    data = normalizePayload(data)

    const messageId =
      data.messageId ??
      data.Messageid ??
      data.messageid ??
      data.MessageId ??
      data.uuid ??
      data.UUID ??
      data.msgid

    const transactionId =
      data.transactionId ??
      data.Transactionid ??
      data.transactionid ??
      data.trans_id ??
      data.txnid ??
      data.id

    const status =
      data.status ??
      data.Status ??
      data.delivery_status ??
      data.dlrstatus ??
      data.DLRStatus

    const deliveredTime = data.deliveredTime ?? data.DeliveredTime
    const errorCode = data.errorCode ?? data.ErrorCode
    const cause =
      data.cause ??
      data.Cause ??
      data.errorMessage ??
      data.errormessage ??
      data.message ??
      undefined

    try {
      await WebhookLog.create({
        transactionId: transactionId ?? undefined,
        provider: 'hostpinnacle',
        eventType: 'dlr',
        payload: data,
        processed: false,
      })
    } catch (logErr) {
      console.warn('WebhookLog create failed:', logErr)
    }

    if (!transactionId && !messageId) {
      console.log('DLR received but no transaction/message ID in payload (keys:', Object.keys(data).join(','), ')')
      return ok()
    }

    const idCandidates = [
      messageId ? String(messageId) : null,
      transactionId ? String(transactionId) : null,
    ].filter(Boolean) as string[]

    let smsMessage =
      idCandidates.length > 0
        ? await SmsMessage.findOne({
            $or: [
              { hpTransactionId: { $in: idCandidates } },
              { externalMsgId: { $in: idCandidates } },
            ],
          })
        : null

    // If not found, try alternative lookups
    if (!smsMessage) {
      // Try finding by phone number + recent timestamp (within last 7 days)
      const mobileNumber = data.mobileNumber || data.MobileNumber || data.mobileNo
      if (mobileNumber) {
        // Normalize phone number (remove +, handle 254 prefix)
        const normalizedMobile = String(mobileNumber).replace(/^\+/, '').replace(/^254/, '254')
        const phoneVariations = [
          normalizedMobile,
          `+${normalizedMobile}`,
          `0${normalizedMobile.substring(3)}`, // Convert 254... to 0...
        ]

        // Look for messages sent in the last 7 days to this number
        const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
        smsMessage = await SmsMessage.findOne({
          toNumbers: { $in: phoneVariations },
          createdAt: { $gte: sevenDaysAgo },
          status: { $in: ['queued', 'sent', 'processing', 'retrying', 'delivered'] },
        }).sort({ createdAt: -1 })
      }

      // If still not found, log for debugging
      if (!smsMessage) {
        console.warn('DLR received but no matching SMS message found:', {
          transactionId: String(transactionId),
          mobileNumber: maskPhone(String(data.mobileNumber || data.MobileNumber || data.mobileNo || '')),
        })
        // Still mark the webhook log as processed even if we can't match it
        await WebhookLog.findOneAndUpdate(
          { transactionId: String(transactionId) },
          {
            processed: true,
            processedAt: new Date(),
            error: 'No matching SMS message found for this transaction ID',
          }
        ).catch(() => {})
        return ok()
      } else {
        await SmsMessage.findByIdAndUpdate(smsMessage._id, {
          ...(messageId ? { externalMsgId: String(messageId) } : {}),
          ...(transactionId ? { hpTransactionId: String(transactionId) } : {}),
        }).catch(() => {})
      }
    }

    if (smsMessage && messageId && transactionId) {
      await SmsMessage.findByIdAndUpdate(smsMessage._id, {
        externalMsgId: String(messageId),
        hpTransactionId: String(transactionId),
      }).catch(() => {})
    }

    // HostPinnacle Status is authoritative. Their portal fills Delivered Time
    // even on FAILED rows (often same as Submitted Time) — never infer
    // DELIVERED from DeliveredTime alone.
    const providerStatusRaw = resolveHostPinnacleDlrStatus({
      status: status != null ? String(status) : null,
      errorCode,
      cause: cause != null ? String(cause) : null,
      deliveredTime,
    })

    // Apply the status through the shared synchronizer - the same code path
    // used by the background worker and admin manual sync (failed SMS never
    // refund credits; finalization and rescheduling live in exactly one place).
    const { synchronizer } = await getSharedSynchronizer()

    const applyIds = [
      messageId ? String(messageId) : null,
      smsMessage.externalMsgId,
      smsMessage.hpTransactionId,
      transactionId ? String(transactionId) : null,
    ].filter(Boolean) as string[]

    let applyResult: { applied: boolean; status?: string } = { applied: false, status: 'sent' }
    for (const id of [...new Set(applyIds)]) {
      applyResult = await synchronizer.applyProviderStatus(
        id,
        providerStatusRaw,
        cause ? String(cause) : undefined
      )
      if (applyResult.applied) break
    }

    if (!applyResult.applied) {
      applyResult = await synchronizer.applyStatusToMessageId(
        String(smsMessage._id),
        providerStatusRaw,
        cause ? String(cause) : undefined
      )
    }

    const mappedStatus = applyResult.status || 'sent'

    // Preserve the provider's exact delivery timestamp when supplied
    if (mappedStatus === 'delivered' && deliveredTime) {
      const deliveredTimeNum = Number(deliveredTime)
      const deliveredAt =
        !isNaN(deliveredTimeNum) && deliveredTimeNum > 1000000000000
          ? new Date(deliveredTimeNum) // Unix timestamp in milliseconds
          : new Date(deliveredTime)
      if (!isNaN(deliveredAt.getTime())) {
        await SmsMessage.updateOne({ _id: smsMessage._id }, { $set: { deliveredAt } })
      }
    }
    if (mappedStatus !== 'delivered' && errorCode != null && errorCode !== '' && errorCode !== '0') {
      await SmsMessage.updateOne(
        { _id: smsMessage._id },
        { $set: { errorCode: String(errorCode) } }
      )
    }

    // Mark webhook log as processed
    await WebhookLog.findOneAndUpdate(
      { transactionId: String(transactionId) },
      { processed: true, processedAt: new Date() }
    ).catch(() => {})

    console.log('DLR processed successfully:', {
      transactionId: String(transactionId),
      messageId: smsMessage._id?.toString(),
      status: mappedStatus,
      mobileNumber: maskPhone(smsMessage.toNumbers?.[0]),
    })

    // Trigger user webhooks for DLR
    try {
      const userWebhooks = await UserWebhook.find({
        userId: smsMessage.userId,
        product: 'SMS',
        reportType: 'DLR',
        status: 'active',
      })

      const webhookData = {
        transactionId: String(transactionId),
        messageId: smsMessage._id?.toString(),
        errorCode: errorCode || (mappedStatus === 'failed' ? '1' : '0'),
        mobileNumber: smsMessage.toNumbers?.[0] || '',
        receivedTime: data.receivedTime || new Date().toISOString(),
        deliveredTime: deliveredTime || (mappedStatus === 'delivered' ? new Date().toISOString() : undefined),
        status: mappedStatus,
      }

      // Send webhooks asynchronously (don't wait for them)
      Promise.all(
        userWebhooks.map(async (webhook) => {
          try {
            const result = await sendWebhook(webhook, webhookData)
            await UserWebhook.findByIdAndUpdate(webhook._id, {
              lastTriggeredAt: new Date(),
            })
            return result
          } catch (err) {
            console.error(`Failed to send webhook ${webhook._id}:`, err)
            return { success: false, error: String(err) }
          }
        })
      ).catch((err) => {
        console.error('Error sending user webhooks:', err)
      })
    } catch (webhookErr) {
      console.error('Error triggering user webhooks:', webhookErr)
      // Don't fail the DLR processing if webhook sending fails
    }

    return ok()
  } catch (error: any) {
    console.error('DLR webhook error:', error)
    return ok()
  }
}

export async function GET(request: NextRequest) {
  return NextResponse.json({ status: 'ok' })
}

