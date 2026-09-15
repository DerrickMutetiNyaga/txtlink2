/**
 * Phone gateway SMS rate-limit configuration and throughput conflict reporting.
 *
 * Do NOT silently raise user/device limits. Admin-configured values win;
 * otherwise the published connection-code defaults apply.
 *
 * 500 single-part SMS / 30 minutes requires:
 *   hourlyLimit >= 1000 (or unset)
 *   dailyLimit  >= 500
 *   smsDelaySeconds <= 3.6
 */

import { GATEWAY_SETUP_DEFAULTS } from '@/lib/services/sms-gateway/connection-code'

export const TARGET_SMS_PER_30_MIN = 500
export const TARGET_SMS_PER_60_MIN = 500
export const TARGET_30_MIN_WINDOW_SECONDS = 30 * 60
export const TARGET_60_MIN_WINDOW_SECONDS = 60 * 60

/** Minimum hourly cap that can mathematically admit 500 SMS in 30 minutes. */
export const HOURLY_LIMIT_FOR_500_PER_30_MIN = 1000

export interface GatewayRateLimitConfig {
  hourlyLimit: number
  dailyLimit: number
  smsDelaySeconds: number
  source: 'device' | 'system' | 'default'
}

export interface GatewayThroughputConflict {
  field: 'hourlyLimit' | 'dailyLimit' | 'smsDelaySeconds'
  value: number
  window: '30min' | '60min'
  maxAchievable: number
  required: number
  message: string
}

export interface GatewayThroughputReport {
  config: GatewayRateLimitConfig
  maxIn30Min: number
  maxIn60Min: number
  maxPerHourFromDelay: number
  canMeet500In30Min: boolean
  canMeet500In60Min: boolean
  conflicts: GatewayThroughputConflict[]
}

export function clampPositiveInt(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(parsed) || parsed < 0) return fallback
  return Math.floor(parsed)
}

export function normalizeGatewayRateLimits(input: {
  hourlyLimit?: unknown
  dailyLimit?: unknown
  smsDelaySeconds?: unknown
  source?: GatewayRateLimitConfig['source']
}): GatewayRateLimitConfig {
  return {
    hourlyLimit: clampPositiveInt(input.hourlyLimit, GATEWAY_SETUP_DEFAULTS.hourlyLimit),
    dailyLimit: clampPositiveInt(input.dailyLimit, GATEWAY_SETUP_DEFAULTS.dailyLimit),
    smsDelaySeconds: clampPositiveInt(
      input.smsDelaySeconds,
      GATEWAY_SETUP_DEFAULTS.smsDelaySeconds
    ),
    source: input.source || 'default',
  }
}

function maxFromDelay(smsDelaySeconds: number, windowSeconds: number): number {
  if (smsDelaySeconds <= 0) return windowSeconds
  return Math.floor(windowSeconds / smsDelaySeconds)
}

function maxFromHourly(hourlyLimit: number, windowSeconds: number): number {
  if (hourlyLimit <= 0) return Number.POSITIVE_INFINITY
  return Math.floor((hourlyLimit * windowSeconds) / 3600)
}

export function maxSmsInWindow(config: GatewayRateLimitConfig, windowSeconds: number): number {
  const fromDelay = maxFromDelay(config.smsDelaySeconds, windowSeconds)
  const fromHourly = maxFromHourly(config.hourlyLimit, windowSeconds)
  const fromDaily = config.dailyLimit > 0 ? config.dailyLimit : Number.POSITIVE_INFINITY
  return Math.min(fromDelay, fromHourly, fromDaily)
}

export function analyzeGatewayThroughput(
  config: GatewayRateLimitConfig
): GatewayThroughputReport {
  const maxIn30Min = maxSmsInWindow(config, TARGET_30_MIN_WINDOW_SECONDS)
  const maxIn60Min = maxSmsInWindow(config, TARGET_60_MIN_WINDOW_SECONDS)
  const maxPerHourFromDelay = maxFromDelay(config.smsDelaySeconds, 3600)
  const conflicts: GatewayThroughputConflict[] = []

  if (config.hourlyLimit > 0 && maxFromHourly(config.hourlyLimit, TARGET_30_MIN_WINDOW_SECONDS) < TARGET_SMS_PER_30_MIN) {
    conflicts.push({
      field: 'hourlyLimit',
      value: config.hourlyLimit,
      window: '30min',
      maxAchievable: maxFromHourly(config.hourlyLimit, TARGET_30_MIN_WINDOW_SECONDS),
      required: HOURLY_LIMIT_FOR_500_PER_30_MIN,
      message: `${config.hourlyLimit} SMS/hour cannot satisfy 500 SMS in 30 minutes (needs ≥ ${HOURLY_LIMIT_FOR_500_PER_30_MIN}/hour).`,
    })
  }

  if (config.hourlyLimit > 0 && maxFromHourly(config.hourlyLimit, TARGET_60_MIN_WINDOW_SECONDS) < TARGET_SMS_PER_60_MIN) {
    conflicts.push({
      field: 'hourlyLimit',
      value: config.hourlyLimit,
      window: '60min',
      maxAchievable: maxFromHourly(config.hourlyLimit, TARGET_60_MIN_WINDOW_SECONDS),
      required: TARGET_SMS_PER_60_MIN,
      message: `${config.hourlyLimit} SMS/hour cannot satisfy 500 SMS in 60 minutes (needs ≥ ${TARGET_SMS_PER_60_MIN}/hour).`,
    })
  }

  if (config.dailyLimit > 0 && config.dailyLimit < TARGET_SMS_PER_30_MIN) {
    conflicts.push({
      field: 'dailyLimit',
      value: config.dailyLimit,
      window: '30min',
      maxAchievable: config.dailyLimit,
      required: TARGET_SMS_PER_30_MIN,
      message: `dailyLimit ${config.dailyLimit} is below 500 SMS.`,
    })
  }

  const delayMax30 = maxFromDelay(config.smsDelaySeconds, TARGET_30_MIN_WINDOW_SECONDS)
  if (config.smsDelaySeconds > 0 && delayMax30 < TARGET_SMS_PER_30_MIN) {
    const maxDelayFor30 = TARGET_30_MIN_WINDOW_SECONDS / TARGET_SMS_PER_30_MIN
    conflicts.push({
      field: 'smsDelaySeconds',
      value: config.smsDelaySeconds,
      window: '30min',
      maxAchievable: delayMax30,
      required: maxDelayFor30,
      message: `${config.smsDelaySeconds}s pacing allows at most ${delayMax30} SMS in 30 minutes (need ≤ ${maxDelayFor30.toFixed(1)}s for 500).`,
    })
  }

  const delayMax60 = maxFromDelay(config.smsDelaySeconds, TARGET_60_MIN_WINDOW_SECONDS)
  if (config.smsDelaySeconds > 0 && delayMax60 < TARGET_SMS_PER_60_MIN) {
    const maxDelayFor60 = TARGET_60_MIN_WINDOW_SECONDS / TARGET_SMS_PER_60_MIN
    conflicts.push({
      field: 'smsDelaySeconds',
      value: config.smsDelaySeconds,
      window: '60min',
      maxAchievable: delayMax60,
      required: maxDelayFor60,
      message: `${config.smsDelaySeconds}s pacing allows at most ${delayMax60} SMS in 60 minutes (need ≤ ${maxDelayFor60.toFixed(1)}s for 500).`,
    })
  }

  return {
    config,
    maxIn30Min,
    maxIn60Min,
    maxPerHourFromDelay,
    canMeet500In30Min: maxIn30Min >= TARGET_SMS_PER_30_MIN,
    canMeet500In60Min: maxIn60Min >= TARGET_SMS_PER_60_MIN,
    conflicts,
  }
}
