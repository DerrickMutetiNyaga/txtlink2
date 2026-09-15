export const GATEWAY_SETUP_DEFAULTS = {
  deviceName: 'TXTLINK Phone 1',
  pollIntervalSeconds: 10,
  smsDelaySeconds: 5,
  hourlyLimit: 100,
  dailyLimit: 500,
  pauseOnFailure: true,
  maxFailuresBeforePause: 1,
} as const

/**
 * Authorized super-admin issuance defaults for NEW connection codes.
 * Existing Android apps keep whatever they already stored until a new code is scanned.
 */
export const AUTHORIZED_GATEWAY_RATE_DEFAULTS = {
  pollIntervalSeconds: 10,
  smsDelaySeconds: 3,
  hourlyLimit: 1200,
  dailyLimit: 2000,
} as const

export const CONNECTION_CODE_PREFIX = 'txtlink_gateway_setup'

const LOCALHOST_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]'])

export const INVALID_PUBLIC_ORIGIN_MESSAGE =
  'Invalid public website URL. Reload the page from the public domain and generate a new connection code.'

export interface GatewaySetupPayload {
  type: 'txtlink_gateway_setup'
  apiBaseUrl: string
  deviceToken: string
  deviceName: string
  pollIntervalSeconds: number
  smsDelaySeconds: number
  hourlyLimit: number
  dailyLimit: number
  pauseOnFailure: boolean
  maxFailuresBeforePause: number
}

export function isProductionEnv(): boolean {
  return process.env.NODE_ENV === 'production'
}

export function isLocalhostOrigin(origin: string): boolean {
  try {
    const { hostname } = new URL(origin)
    return (
      LOCALHOST_HOSTS.has(hostname) ||
      hostname.endsWith('.localhost') ||
      /localhost|127\.0\.0\.1|0\.0\.0\.0/i.test(origin)
    )
  } catch {
    return /localhost|127\.0\.0\.1|0\.0\.0\.0/i.test(origin)
  }
}

export function normalizePublicOrigin(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null

  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return null

  try {
    const url = new URL(trimmed)
    return url.origin
  } catch {
    return null
  }
}

export function assertValidPublicOrigin(origin: string): void {
  if (isProductionEnv()) {
    if (isLocalhostOrigin(origin)) {
      throw new Error(INVALID_PUBLIC_ORIGIN_MESSAGE)
    }
    if (!origin.startsWith('https://')) {
      throw new Error(INVALID_PUBLIC_ORIGIN_MESSAGE)
    }
  }
}

export function resolvePublicOriginFromRequest(
  request: { headers: Headers; nextUrl: { origin: string } },
  bodyPublicOrigin?: string | null
): string {
  const candidates: Array<string | null> = [
    normalizePublicOrigin(bodyPublicOrigin),
    normalizePublicOrigin(request.headers.get('origin')),
  ]

  const forwardedProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim()
  const forwardedHost = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim()
  if (forwardedProto && forwardedHost) {
    candidates.push(normalizePublicOrigin(`${forwardedProto}://${forwardedHost}`))
  }

  candidates.push(normalizePublicOrigin(request.nextUrl.origin))

  for (const candidate of candidates) {
    if (!candidate) continue
    if (isProductionEnv() && isLocalhostOrigin(candidate)) continue
    assertValidPublicOrigin(candidate)
    return candidate
  }

  if (isProductionEnv()) {
    throw new Error(INVALID_PUBLIC_ORIGIN_MESSAGE)
  }

  const devOrigin = candidates.find((candidate) => candidate != null)
  if (devOrigin) {
    return devOrigin
  }

  throw new Error(INVALID_PUBLIC_ORIGIN_MESSAGE)
}

export function resolveGatewayApiBaseUrl(origin: string): string {
  const normalizedOrigin = normalizePublicOrigin(origin)
  if (!normalizedOrigin) {
    throw new Error(INVALID_PUBLIC_ORIGIN_MESSAGE)
  }

  assertValidPublicOrigin(normalizedOrigin)

  const apiBaseUrl = `${normalizedOrigin}/api/sms-gateway`

  if (isProductionEnv() && isLocalhostOrigin(apiBaseUrl)) {
    throw new Error(INVALID_PUBLIC_ORIGIN_MESSAGE)
  }

  return apiBaseUrl
}

export function buildGatewaySetupPayload(
  apiBaseUrl: string,
  deviceToken: string,
  rateLimits?: Partial<{
    pollIntervalSeconds: number
    smsDelaySeconds: number
    hourlyLimit: number
    dailyLimit: number
  }>
): GatewaySetupPayload {
  return {
    type: 'txtlink_gateway_setup',
    apiBaseUrl,
    deviceToken,
    ...GATEWAY_SETUP_DEFAULTS,
    ...(rateLimits?.pollIntervalSeconds != null
      ? { pollIntervalSeconds: rateLimits.pollIntervalSeconds }
      : {}),
    ...(rateLimits?.smsDelaySeconds != null ? { smsDelaySeconds: rateLimits.smsDelaySeconds } : {}),
    ...(rateLimits?.hourlyLimit != null ? { hourlyLimit: rateLimits.hourlyLimit } : {}),
    ...(rateLimits?.dailyLimit != null ? { dailyLimit: rateLimits.dailyLimit } : {}),
  }
}

export function encodeConnectionCode(payload: GatewaySetupPayload): string {
  const json = JSON.stringify(payload)
  const base64url = Buffer.from(json, 'utf8').toString('base64url')
  return `${CONNECTION_CODE_PREFIX}:${base64url}`
}

export function decodeConnectionCode(code: string): GatewaySetupPayload {
  const prefix = `${CONNECTION_CODE_PREFIX}:`
  if (!code.startsWith(prefix)) {
    throw new Error('Invalid connection code')
  }
  const json = Buffer.from(code.slice(prefix.length), 'base64url').toString('utf8')
  return JSON.parse(json) as GatewaySetupPayload
}

/** Limits stamped into newly generated connection codes. Does not rewrite existing devices. */
export function resolveIssuedGatewayRateLimits(settings?: {
  gatewayHourlyLimit?: number | null
  gatewayDailyLimit?: number | null
  gatewaySmsDelaySeconds?: number | null
  gatewayPollIntervalSeconds?: number | null
} | null) {
  return {
    hourlyLimit: issuedOrAuthorized(
      settings?.gatewayHourlyLimit,
      GATEWAY_SETUP_DEFAULTS.hourlyLimit,
      AUTHORIZED_GATEWAY_RATE_DEFAULTS.hourlyLimit
    ),
    dailyLimit: issuedOrAuthorized(
      settings?.gatewayDailyLimit,
      GATEWAY_SETUP_DEFAULTS.dailyLimit,
      AUTHORIZED_GATEWAY_RATE_DEFAULTS.dailyLimit
    ),
    smsDelaySeconds: issuedOrAuthorized(
      settings?.gatewaySmsDelaySeconds,
      GATEWAY_SETUP_DEFAULTS.smsDelaySeconds,
      AUTHORIZED_GATEWAY_RATE_DEFAULTS.smsDelaySeconds
    ),
    pollIntervalSeconds:
      settings?.gatewayPollIntervalSeconds ?? AUTHORIZED_GATEWAY_RATE_DEFAULTS.pollIntervalSeconds,
  }
}

function issuedOrAuthorized(
  stored: number | null | undefined,
  legacyDefault: number,
  authorized: number
): number {
  if (stored == null || stored === legacyDefault) return authorized
  return stored
}
