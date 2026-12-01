/**
 * Super Admin: resend one account's SMS, or the failed/pending set.
 * POST /api/super-admin/accounts/[id]/resend
 * body: { messageId?: string, channel: 'provider' | 'phone', view?: 'failed' | 'pending' | 'all' }
 *
 * Credits are charged again for every resent SMS. A failed resend does not return those credits.
 */
import { NextRequest, NextResponse } from 'next/server'
import mongoose from 'mongoose'
import connectDB from '@/lib/db/connect'
import { User } from '@/lib/db/models'
import { requireOwner } from '@/lib/auth/middleware'
import { logAudit } from '@/lib/utils/audit'
import { resendAccountMessage, resendAccountMessages } from '@/lib/services/sms-history/admin-resend'

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> | { id: string } }
) {
  try {
    await connectDB()
    const owner = await requireOwner(request)
    const resolvedParams = await Promise.resolve(params)
    const userId = resolvedParams.id

    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return NextResponse.json({ error: 'Invalid account id' }, { status: 400 })
    }

    const account = await User.findById(userId).select('_id email')
    if (!account) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }

    const body = await request.json().catch(() => ({}))
    const channel = body?.channel === 'phone' ? 'phone' : body?.channel === 'provider' ? 'provider' : null
    if (!channel) {
      return NextResponse.json(
        { error: "channel is required: 'provider' or 'phone'" },
        { status: 400 }
      )
    }

    const objectId = new mongoose.Types.ObjectId(userId)
    const result = body?.messageId
      ? await resendAccountMessage({
          userId: objectId,
          messageId: String(body.messageId),
          channel,
        })
      : await resendAccountMessages({
          userId,
          channel,
          view: body?.view || 'failed',
        })

    if (!result.success) {
      const errorText = 'error' in result ? result.error : undefined
      return NextResponse.json({ error: errorText || 'Could not resend' }, { status: 400 })
    }

    await logAudit('RESEND_ACCOUNT_SMS', 'sms', owner.userId, owner.email, {
      resourceId: userId,
      metadata: {
        accountEmail: account.email,
        channel,
        messageId: body?.messageId || null,
        view: body?.view || (body?.messageId ? 'one' : 'failed'),
      },
      request,
    })

    return NextResponse.json(result)
  } catch (error: any) {
    if (error.message === 'Unauthorized' || error.message?.includes('Forbidden')) {
      return NextResponse.json(
        { error: error.message },
        { status: error.message.includes('Forbidden') ? 403 : 401 }
      )
    }
    console.error('Admin resend SMS error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
