import { describe, it, expect } from 'vitest'
import {
  analyzeGatewayThroughput,
  normalizeGatewayRateLimits,
  HOURLY_LIMIT_FOR_500_PER_30_MIN,
  TARGET_SMS_PER_30_MIN,
} from '@/lib/services/sms-gateway/rate-limits'
import {
  AUTHORIZED_GATEWAY_RATE_DEFAULTS,
  GATEWAY_SETUP_DEFAULTS,
  buildGatewaySetupPayload,
  decodeConnectionCode,
  encodeConnectionCode,
  resolveIssuedGatewayRateLimits,
} from '@/lib/services/sms-gateway/connection-code'
import { SERVER_FETCH_BATCH_SIZE } from '@/lib/services/sms-gateway/pending-query'

describe('legacy published fallback is not silently applied to existing Android apps', () => {
  it('keeps GATEWAY_SETUP_DEFAULTS at 100/hour, 500/day, 5s delay', () => {
    expect(GATEWAY_SETUP_DEFAULTS.hourlyLimit).toBe(100)
    expect(GATEWAY_SETUP_DEFAULTS.dailyLimit).toBe(500)
    expect(GATEWAY_SETUP_DEFAULTS.smsDelaySeconds).toBe(5)
  })
})

describe('authorized super-admin issuance defaults', () => {
  it('issues 1200/hour, 2000/day, 3s delay on new connection codes', () => {
    expect(AUTHORIZED_GATEWAY_RATE_DEFAULTS.hourlyLimit).toBe(1200)
    expect(AUTHORIZED_GATEWAY_RATE_DEFAULTS.dailyLimit).toBe(2000)
    expect(AUTHORIZED_GATEWAY_RATE_DEFAULTS.smsDelaySeconds).toBe(3)

    const issued = resolveIssuedGatewayRateLimits(null)
    expect(issued).toEqual({
      hourlyLimit: 1200,
      dailyLimit: 2000,
      smsDelaySeconds: 3,
      pollIntervalSeconds: 10,
    })
  })

  it('does not keep legacy schema defaults of 100/500/5 on newly issued codes', () => {
    const issued = resolveIssuedGatewayRateLimits({
      gatewayHourlyLimit: 100,
      gatewayDailyLimit: 500,
      gatewaySmsDelaySeconds: 5,
    })
    expect(issued.hourlyLimit).toBe(1200)
    expect(issued.dailyLimit).toBe(2000)
    expect(issued.smsDelaySeconds).toBe(3)
  })

  it('preserves an explicit admin override that is not the legacy default', () => {
    const issued = resolveIssuedGatewayRateLimits({
      gatewayHourlyLimit: 1500,
      gatewayDailyLimit: 4000,
      gatewaySmsDelaySeconds: 2,
    })
    expect(issued.hourlyLimit).toBe(1500)
    expect(issued.dailyLimit).toBe(4000)
    expect(issued.smsDelaySeconds).toBe(2)
  })

  it('stamps those limits into an encoded connection-code payload', () => {
    const payload = buildGatewaySetupPayload(
      'https://txtlink.co.ke/api/sms-gateway',
      'gw_live_example_token',
      resolveIssuedGatewayRateLimits(null)
    )
    expect(payload.hourlyLimit).toBe(1200)
    expect(payload.dailyLimit).toBe(2000)
    expect(payload.smsDelaySeconds).toBe(3)
    expect(payload.pollIntervalSeconds).toBe(10)
    expect(payload.pauseOnFailure).toBe(true)
    expect(payload.deviceName).toBe('TXTLINK Phone 1')

    const decoded = decodeConnectionCode(encodeConnectionCode(payload))
    expect(decoded.hourlyLimit).toBe(1200)
    expect(decoded.dailyLimit).toBe(2000)
    expect(decoded.smsDelaySeconds).toBe(3)
    expect(decoded.apiBaseUrl).toBe('https://txtlink.co.ke/api/sms-gateway')
  })

  it('authorized defaults can mathematically meet 500 SMS / 30 minutes', () => {
    const report = analyzeGatewayThroughput(
      normalizeGatewayRateLimits(AUTHORIZED_GATEWAY_RATE_DEFAULTS)
    )
    expect(report.canMeet500In30Min).toBe(true)
    expect(report.conflicts).toHaveLength(0)
  })
})

describe('throughput conflict reporting', () => {
  it('flags the legacy 100/5s fallback as unable to hit 500 SMS / 30 minutes', () => {
    const report = analyzeGatewayThroughput(normalizeGatewayRateLimits(GATEWAY_SETUP_DEFAULTS))
    expect(report.canMeet500In30Min).toBe(false)
    expect(report.maxIn30Min).toBeLessThan(TARGET_SMS_PER_30_MIN)
    expect(report.conflicts.some((c) => c.field === 'hourlyLimit' && c.window === '30min')).toBe(
      true
    )
    expect(report.conflicts.some((c) => c.field === 'smsDelaySeconds' && c.window === '30min')).toBe(
      true
    )
  })

  it('100 SMS/hour cannot satisfy 500 in 30 minutes', () => {
    const report = analyzeGatewayThroughput(
      normalizeGatewayRateLimits({ hourlyLimit: 100, dailyLimit: 10000, smsDelaySeconds: 1 })
    )
    expect(report.canMeet500In30Min).toBe(false)
    expect(report.maxIn30Min).toBe(50)
  })

  it('admin-configured limits that meet 500/30min are not flagged', () => {
    const report = analyzeGatewayThroughput(
      normalizeGatewayRateLimits({
        hourlyLimit: HOURLY_LIMIT_FOR_500_PER_30_MIN,
        dailyLimit: 2000,
        smsDelaySeconds: 3,
      })
    )
    expect(report.canMeet500In30Min).toBe(true)
    expect(report.canMeet500In60Min).toBe(true)
    expect(report.conflicts).toHaveLength(0)
  })

  it('does not treat backend batch size as an SMS rate raise', () => {
    expect(SERVER_FETCH_BATCH_SIZE).toBe(50)
  })
})
