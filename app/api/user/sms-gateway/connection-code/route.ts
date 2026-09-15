import { NextRequest, NextResponse } from 'next/server'
import connectDB from '@/lib/db/connect'
import { SmsGatewayDevice, SystemSettings } from '@/lib/db/models'
import { requireAuth } from '@/lib/auth/middleware'
import {
  generateGatewayToken,
  hashGatewayToken,
  clearGatewayTokenActivationFields,
} from '@/lib/services/sms-gateway/auth'
import {
  buildGatewaySetupPayload,
  encodeConnectionCode,
  INVALID_PUBLIC_ORIGIN_MESSAGE,
  resolveGatewayApiBaseUrl,
  resolveIssuedGatewayRateLimits,
  resolvePublicOriginFromRequest,
} from '@/lib/services/sms-gateway/connection-code'
import mongoose from 'mongoose'

export async function POST(request: NextRequest) {
  try {
    await connectDB()
    const user = requireAuth(request)
    const userId = new mongoose.Types.ObjectId(user.userId)

    const body = await request.json().catch(() => ({}))
    const replaceOldToken =
      body.replaceOldActiveToken !== false && body.replaceOldToken !== false

    const existing = await SmsGatewayDevice.findOne({ userId })

    if (existing?.isActive && !replaceOldToken) {
      return NextResponse.json(
        {
          error:
            'An active token already exists. Enable "Replace old active token" to generate a new connection code.',
        },
        { status: 400 }
      )
    }

    const publicOrigin = resolvePublicOriginFromRequest(request, body.publicOrigin)
    const apiBaseUrl = resolveGatewayApiBaseUrl(publicOrigin)

    const plainToken = generateGatewayToken()
    const tokenHash = hashGatewayToken(plainToken)

    const settings = await SystemSettings.findOne()
      .select('gatewayHourlyLimit gatewayDailyLimit gatewaySmsDelaySeconds gatewayPollIntervalSeconds')
      .lean()

    const rateLimits = resolveIssuedGatewayRateLimits(settings)

    if (existing) {
      existing.tokenHash = tokenHash
      existing.isActive = true
      if (rateLimits.hourlyLimit != null) existing.hourlyLimit = rateLimits.hourlyLimit
      if (rateLimits.dailyLimit != null) existing.dailyLimit = rateLimits.dailyLimit
      if (rateLimits.smsDelaySeconds != null) existing.smsDelaySeconds = rateLimits.smsDelaySeconds
      clearGatewayTokenActivationFields(existing)
      await existing.save()
    } else {
      await SmsGatewayDevice.create({
        userId,
        tokenHash,
        label: 'Phone Gateway',
        simLabel: '',
        isActive: true,
        hourlyLimit: rateLimits.hourlyLimit,
        dailyLimit: rateLimits.dailyLimit,
        smsDelaySeconds: rateLimits.smsDelaySeconds,
      })
    }

    const payload = buildGatewaySetupPayload(apiBaseUrl, plainToken, rateLimits)
    const connectionCode = encodeConnectionCode(payload)

    return NextResponse.json({
      success: true,
      connectionCode,
      apiBaseUrl,
      message: 'Connection code generated. Copy it now.',
    })
  } catch (error: any) {
    if (error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    if (error.message === INVALID_PUBLIC_ORIGIN_MESSAGE) {
      return NextResponse.json({ error: INVALID_PUBLIC_ORIGIN_MESSAGE }, { status: 400 })
    }
    console.error('Generate SMS gateway connection code error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
