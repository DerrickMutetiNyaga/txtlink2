import { NextRequest, NextResponse } from 'next/server'
import connectDB from '@/lib/db/connect'
import { SmsMessage } from '@/lib/db/models'
import { requireAuth } from '@/lib/auth/middleware'
import mongoose from 'mongoose'
import { parseSmsHistoryQuery } from '@/lib/services/sms-history/query'
import { formatSmsHistoryRow } from '@/lib/services/sms-history/format'
import { loadUserDeliverySnapshot } from '@/lib/services/sms-history/delivery-stats'

function readQueryParams(request: NextRequest, userId: mongoose.Types.ObjectId) {
  const { searchParams } = new URL(request.url)
  return {
    userId,
    page: searchParams.get('page') || undefined,
    limit: searchParams.get('limit') || undefined,
    status: searchParams.get('status') || 'all',
    senderId: searchParams.get('senderId') || 'all',
    campaign: searchParams.get('campaign') || 'all',
    country: searchParams.get('country') || 'all',
    fromDate: searchParams.get('fromDate') || searchParams.get('startDate'),
    toDate: searchParams.get('toDate') || searchParams.get('endDate'),
    search: searchParams.get('search') || '',
  }
}

export async function GET(request: NextRequest) {
  try {
    await connectDB()
    const user = requireAuth(request)
    const userId = new mongoose.Types.ObjectId(user.userId)
    const params = readQueryParams(request, userId)

    // History is a read-only list. Pending status sync happens separately via
    // /api/user/sms/history/sync-pending so the UI can patch individual rows.
    const { filter, page, limit, skip } = parseSmsHistoryQuery(params)

    const [messages, total, senderIds, snapshot] = await Promise.all([
      SmsMessage.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      SmsMessage.countDocuments(filter),
      SmsMessage.distinct('senderName', { userId }),
      loadUserDeliverySnapshot(userId),
    ])

    const totalPages = Math.max(Math.ceil(total / limit), 1)
    const data = messages.map((msg) => formatSmsHistoryRow(msg as Parameters<typeof formatSmsHistoryRow>[0]))
    const { stats, failureInsights } = snapshot

    return NextResponse.json({
      success: true,
      data,
      messages: data,
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      },
      filters: {
        availableSenderIds: senderIds.filter(Boolean).sort(),
        availableCampaigns: ['Send SMS', 'Bulk SMS', 'API', 'System', 'Test'],
      },
      stats,
      failureInsights,
    })
  } catch (error: any) {
    if (error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    console.error('Get SMS history error:', error)
    return NextResponse.json(
      { error: 'Internal server error', details: error.message },
      { status: 500 }
    )
  }
}
