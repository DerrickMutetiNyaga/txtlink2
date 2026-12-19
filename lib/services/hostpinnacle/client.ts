/**
 * HostPinnacle API Client
 * Handles all API calls to HostPinnacle SMS portal
 * Reads configuration from database (SystemSettings) with environment variable fallback
 */

import { SystemSettings } from '@/lib/db/models'
import connectDB from '@/lib/db/connect'
import { loadMasterHostPinnacleCredentials } from './credentials'
import { prepareSmsForSend } from './sms-encoding'

// Cache for settings to avoid repeated DB calls
let settingsCache: {
  baseUrl: string
  userId?: string
  password?: string
  apiKey?: string
  statusEndpoint: string
  timeout: number
  smsSendTimeout: number
  statusTimeout: number
  cachedAt: number
} | null = null

const CACHE_TTL = 60000 // Cache for 60 seconds

/**
 * Get HostPinnacle settings from database or environment variables
 */
async function getHostPinnacleSettings() {
  // Return cached settings if still valid
  if (settingsCache && Date.now() - settingsCache.cachedAt < CACHE_TTL) {
    return settingsCache
  }

  try {
    await connectDB()
    const systemSettings = await SystemSettings.findOne().lean()
    const masterCreds = await loadMasterHostPinnacleCredentials()

    if (systemSettings || masterCreds) {
      settingsCache = {
        baseUrl: systemSettings?.hostpinnacleBaseUrl || process.env.HOSTPINNACLE_BASE_URL || 'https://smsportal.hostpinnacle.co.ke',
        userId: masterCreds?.userId,
        password: masterCreds?.password,
        apiKey: masterCreds?.apiKey,
        statusEndpoint: systemSettings?.hostpinnacleStatusEndpoint || process.env.HOSTPINNACLE_STATUS_ENDPOINT || '/SMSApi/report/status',
        timeout: systemSettings?.hostpinnacleTimeout || parseInt(process.env.HOSTPINNACLE_TIMEOUT || '30000'),
        smsSendTimeout: systemSettings?.hostpinnacleSmsSendTimeout || parseInt(process.env.HOSTPINNACLE_SMS_SEND_TIMEOUT || '45000'),
        statusTimeout: systemSettings?.hostpinnacleStatusTimeout || parseInt(process.env.HOSTPINNACLE_STATUS_TIMEOUT || '15000'),
        cachedAt: Date.now(),
      }
      return settingsCache
    }
  } catch (error) {
    console.warn('Failed to load HostPinnacle settings from database, using env vars:', error)
  }

  // Fallback to environment variables only
  settingsCache = {
    baseUrl: process.env.HOSTPINNACLE_BASE_URL || 'https://smsportal.hostpinnacle.co.ke',
    userId: process.env.HOSTPINNACLE_USERID || process.env.HOSTPINNACLE_USER_ID,
    password: process.env.HOSTPINNACLE_PASSWORD,
    apiKey: process.env.HOSTPINNACLE_API_KEY || process.env.HOSTPINNACLE_APIKEY,
    statusEndpoint: process.env.HOSTPINNACLE_STATUS_ENDPOINT || '/SMSApi/report/status',
    timeout: parseInt(process.env.HOSTPINNACLE_TIMEOUT || '30000'),
    smsSendTimeout: parseInt(process.env.HOSTPINNACLE_SMS_SEND_TIMEOUT || '45000'),
    statusTimeout: parseInt(process.env.HOSTPINNACLE_STATUS_TIMEOUT || '15000'),
    cachedAt: Date.now(),
  }
  return settingsCache
}

// Clear cache when settings are updated (call this from settings API)
export function clearHostPinnacleSettingsCache() {
  settingsCache = null
}

interface HostPinnacleRequestOptions {
  apiKey?: string
  userId?: string
  password?: string
}

interface HostPinnacleResponse {
  success: boolean
  data?: any
  error?: string
  message?: string
  httpStatus?: number
  /** True for 502/503/504, HTML error pages, timeouts — safe to retry */
  transient?: boolean
}

const TRANSIENT_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504])

function detectHttpStatusFromHtml(text: string): number | undefined {
  const match = text.match(/\b(502|503|504)\s+Service\b/i) || text.match(/<h1>\s*(502|503|504)\b/i)
  if (!match) return undefined
  return parseInt(match[1], 10)
}

function isTransientProviderFailure(result: HostPinnacleResponse): boolean {
  if (result.transient) return true
  if (result.httpStatus && TRANSIENT_HTTP_STATUSES.has(result.httpStatus)) return true
  const err = (result.error || result.message || '').toLowerCase()
  return (
    err.includes('timeout') ||
    err.includes('503') ||
    err.includes('502') ||
    err.includes('504') ||
    err.includes('service unavailable') ||
    err.includes('no server is available') ||
    err.includes('temporarily unavailable') ||
    (err.includes('invalid response') && err.includes('<html'))
  )
}

function normStatus(value: unknown): string {
  return String(value ?? '').trim().toLowerCase()
}

function isSuccessStatus(value: unknown): boolean {
  const s = normStatus(value)
  return s === 'success' || s === 'ok'
}

function isErrorStatus(value: unknown): boolean {
  const s = normStatus(value)
  return s === 'error' || s === 'failed' || s === 'fail'
}

/** Pull a human-readable provider message from any HostPinnacle JSON shape. */
function extractProviderMessage(obj: any): string | undefined {
  if (!obj || typeof obj !== 'object') return undefined

  for (const key of ['reason', 'Reason', 'msg', 'Msg', 'message', 'Message', 'error', 'description', 'Description']) {
    const value = obj[key]
    if (typeof value === 'string' && value.trim() && normStatus(value) !== 'success') {
      return value.trim()
    }
  }

  const code = obj.statusCode ?? obj.code ?? obj.errorCode
  if (code != null && isErrorStatus(obj.status ?? obj.Status)) {
    return `HostPinnacle error (code ${code})`
  }

  return undefined
}

function extractAnyProviderMessage(data: any): string | undefined {
  if (!data || typeof data !== 'object') return undefined
  return (
    extractProviderMessage(data) ||
    extractProviderMessage(data.response) ||
    undefined
  )
}

function applyHostPinnacleAuth(
  formData: URLSearchParams,
  headers: Record<string, string>,
  options: HostPinnacleRequestOptions,
  settings: { userId?: string; password?: string; apiKey?: string }
) {
  // HostPinnacle docs: authenticate with userId+password OR apiKey — not both.
  // Prefer userId+password when both are configured; a stale apiKey in settings
  // was causing immediate send failures while password auth would have worked.
  if (options.userId && options.password) {
    formData.append('userid', options.userId)
    formData.append('password', options.password)
    return
  }
  if (settings.userId && settings.password) {
    formData.append('userid', settings.userId)
    formData.append('password', settings.password)
    return
  }
  if (options.apiKey) {
    headers['apiKey'] = options.apiKey
    return
  }
  if (settings.apiKey) {
    headers['apiKey'] = settings.apiKey
  }
}

function parseHostPinnacleResponse(
  endpoint: string,
  data: any,
  httpOk: boolean,
  httpStatus?: number
): HostPinnacleResponse {
  if (!httpOk) {
    const message =
      extractAnyProviderMessage(data) ||
      (httpStatus ? `HostPinnacle returned HTTP ${httpStatus}` : 'HTTP error')
    return { success: false, error: message, message, httpStatus }
  }

  // Nested { response: { status, msg, ... } } — sender ID and admin APIs
  if (data?.response && typeof data.response === 'object') {
    const inner = data.response
    if (isSuccessStatus(inner.status ?? inner.Status)) {
      return { success: true, data: inner }
    }
    if (isErrorStatus(inner.status ?? inner.Status)) {
      const message = extractProviderMessage(inner) || 'HostPinnacle request failed'
      console.warn(`[HostPinnacle] ${endpoint} provider error:`, {
        status: inner.status ?? inner.Status,
        code: inner.code ?? inner.statusCode,
        reason: inner.reason ?? inner.msg,
      })
      return { success: false, error: message, message }
    }
  }

  // Flat { status, transactionId, reason } — SMS send API
  if (isSuccessStatus(data?.status ?? data?.Status) || data?.success === true) {
    return { success: true, data: data.data ?? data.result ?? data }
  }

  if (isErrorStatus(data?.status ?? data?.Status)) {
    const message = extractProviderMessage(data) || 'HostPinnacle request failed'
    console.warn(`[HostPinnacle] ${endpoint} provider error:`, {
      status: data.status ?? data.Status,
      code: data.statusCode ?? data.code,
      reason: data.reason ?? data.msg,
    })
    return { success: false, error: message, message }
  }

  if (typeof data?.error === 'string' && data.error.trim()) {
    return { success: false, error: data.error.trim(), message: data.message }
  }

  // No explicit status — assume success (legacy/plain responses)
  return { success: true, data }
}

/**
 * Make a form-urlencoded POST request to HostPinnacle
 */
async function requestForm(
  endpoint: string,
  body: Record<string, string | number>,
  options: HostPinnacleRequestOptions & { timeout?: number } = {}
): Promise<HostPinnacleResponse> {
  const settings = await getHostPinnacleSettings()
  const url = `${settings.baseUrl}${endpoint}`

  // Build form data
  const formData = new URLSearchParams()
  for (const [key, value] of Object.entries(body)) {
    formData.append(key, String(value))
  }

  // Authenticate (userId+password preferred over apiKey — see applyHostPinnacleAuth)
  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
  }
  applyHostPinnacleAuth(formData, headers, options, settings)

  // Use custom timeout if provided, otherwise use default from settings
  const timeout = options.timeout || settings.timeout

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: formData.toString(),
      signal: AbortSignal.timeout(timeout),
    })

    const text = await response.text()

    // Concise, PII-free log: never dump the raw body (it can contain
    // customer phone numbers) or headers.
    console.log(
      `[HostPinnacle] ${endpoint} -> HTTP ${response.status} (${text.length} bytes)`
    )

    let data: any

    try {
      data = JSON.parse(text)
    } catch {
      const htmlStatus = detectHttpStatusFromHtml(text) || (!response.ok ? response.status : undefined)
      const transient =
        (htmlStatus != null && TRANSIENT_HTTP_STATUSES.has(htmlStatus)) ||
        /service unavailable|no server is available|bad gateway|gateway time/i.test(text)

      console.error(
        `[HostPinnacle] ${endpoint} returned non-JSON response HTTP ${response.status} (${text.length} bytes)` +
          (transient ? ' [transient]' : '')
      )

      const friendly =
        htmlStatus != null
          ? `HostPinnacle temporarily unavailable (HTTP ${htmlStatus})`
          : `Invalid response: ${text.substring(0, 100)}`

      return {
        success: false,
        error: friendly,
        message: friendly,
        httpStatus: htmlStatus || response.status,
        transient,
      }
    }

    if (!response.ok) {
      const parsed = parseHostPinnacleResponse(endpoint, data, false, response.status)
      const transient = TRANSIENT_HTTP_STATUSES.has(response.status)
      return {
        ...parsed,
        error: parsed.error || `HTTP ${response.status}`,
        httpStatus: response.status,
        transient,
      }
    }

    return parseHostPinnacleResponse(endpoint, data, true, response.status)
  } catch (error: any) {
    if (error.name === 'AbortError' || error.message?.includes('timeout') || error.message?.includes('aborted')) {
      return {
        success: false,
        error: `Request timeout after ${timeout}ms. The HostPinnacle API may be slow or unavailable. Please try again.`,
        transient: true,
      }
    }
    return {
      success: false,
      error: error.message || 'Network error',
      transient: true,
    }
  }
}

/**
 * Read SMS delivery status by message ID (uuid/msgid)
 * HostPinnacle requires at least: userid, password/apiKey, uuid (or msgid), output=json
 * PHP example uses 'uuid' parameter, but we support both for compatibility
 */
export async function readSmsStatus(params: {
  msgid?: string
  uuid?: string
  options?: HostPinnacleRequestOptions
}): Promise<HostPinnacleResponse> {
  const body: Record<string, string> = {
    output: 'json',
  }

  // Use uuid if provided (matching PHP example), otherwise use msgid
  if (params.uuid) {
    body.uuid = params.uuid
  } else if (params.msgid) {
    body.msgid = params.msgid
    // Also try uuid with the same value (some endpoints accept both)
    body.uuid = params.msgid
  } else {
    return {
      success: false,
      error: 'Either msgid or uuid must be provided',
    }
  }

  const settings = await getHostPinnacleSettings()

  // Ensure userid is always sent for status checks to avoid error 213
  const authOptions = { ...params.options }
  if (!authOptions.userId && settings.userId) {
    authOptions.userId = settings.userId
  }
  if (!authOptions.password && settings.password) {
    authOptions.password = settings.password
  }
  if (!authOptions.apiKey && settings.apiKey) {
    authOptions.apiKey = settings.apiKey
  }

  const result = await requestForm(settings.statusEndpoint, body, {
    ...authOptions,
    timeout: settings.statusTimeout, // Use shorter timeout for status checks
  })

  console.log(
    `[HostPinnacle] status lookup uuid=${body.uuid} success=${result.success}` +
      (result.error ? ` error=${result.error}` : '')
  )

  return result
}

/**
 * Create a sub-user (customer) in HostPinnacle
 */
export async function createSubUser(params: {
  userLoginName: string
  email: string
  mobileNo: string
  fullName: string
  address?: string
  city?: string
  expiryDate?: string // Format: YYYY-MM-DD
  options?: HostPinnacleRequestOptions
}): Promise<HostPinnacleResponse> {
  const body: Record<string, string> = {
    userloginname: params.userLoginName,
    usertype: 'customer',
    email: params.email,
    mobileno: params.mobileNo,
    fullname: params.fullName,
    expirydate: params.expiryDate || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().split('T')[0], // 1 year from now
  }

  if (params.address) body.address = params.address
  if (params.city) body.city = params.city
  body.output = 'json'

  return requestForm('/SMSApi/reseller/createuser', body, params.options)
}

/**
 * Add credits to a sub-user
 */
export async function addCredits(params: {
  userLoginName: string
  credits: number
  transactionType?: string
  comment?: string
  options?: HostPinnacleRequestOptions
}): Promise<HostPinnacleResponse> {
  const body: Record<string, string | number> = {
    userloginname: params.userLoginName,
    product: 'SMS',
    transactiontype: params.transactionType || 'credit',
    credits: params.credits,
    comment: params.comment || 'Credits added via reseller API',
    output: 'json',
  }

  return requestForm('/SMSApi/reseller/addcredit', body, params.options)
}

/**
 * Create a Sender ID
 */
export async function createSenderId(params: {
  senderId: string
  options?: HostPinnacleRequestOptions
}): Promise<HostPinnacleResponse> {
  const body: Record<string, string> = {
    senderid: params.senderId,
    output: 'json',
  }

  return requestForm('/SMSApi/senderid/create', body, params.options)
}

/**
 * Read Sender IDs for a user
 */
export async function readSenderIds(params: {
  options?: HostPinnacleRequestOptions
}): Promise<HostPinnacleResponse> {
  const body: Record<string, string> = {
    output: 'json',
  }

  return requestForm('/SMSApi/senderid/read', body, params.options)
}

/**
 * Send SMS batch
 * Retries on timeouts and transient provider outages (502/503/504 HTML pages).
 */
export async function sendSms(params: {
  mobile: string | string[] // Comma-separated or array
  msg: string
  senderid: string
  msgType?: string
  options?: HostPinnacleRequestOptions
  retries?: number // Extra attempts after the first (default: 3 for outage resilience)
}): Promise<HostPinnacleResponse> {
  const mobileStr = Array.isArray(params.mobile) ? params.mobile.join(',') : params.mobile
  // Always match msgType to the body. A fixed "text" type is rejected when the
  // message contains characters HostPinnacle treats as unicode.
  const prepared = prepareSmsForSend(params.msg)

  const body: Record<string, string> = {
    sendMethod: 'quick',
    mobile: mobileStr,
    msg: prepared.msg,
    senderid: params.senderid,
    msgType: prepared.msgType,
    output: 'json',
  }

  const maxRetries = params.retries ?? 3
  let lastError: HostPinnacleResponse | null = null

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const result = await requestForm('/SMSApi/send', body, {
      ...params.options,
      timeout: (await getHostPinnacleSettings()).smsSendTimeout,
    })

    if (result.success) {
      return result
    }

    if (isTransientProviderFailure(result) && attempt < maxRetries) {
      lastError = result
      const waitTime = Math.min(1500 * Math.pow(2, attempt), 12000)
      console.log(
        `[HostPinnacle] transient send failure (${result.httpStatus || result.error}), ` +
          `retrying in ${waitTime}ms (attempt ${attempt + 1}/${maxRetries + 1})...`
      )
      await new Promise((resolve) => setTimeout(resolve, waitTime))
      continue
    }

    return result
  }

  return (
    lastError || {
      success: false,
      error: 'Request failed after multiple retries',
      transient: true,
    }
  )
}

export { isTransientProviderFailure }

/**
 * Create webhook for delivery reports
 */
export async function createWebhook(params: {
  smsWebhook: string // Your webhook URL
  smsWebhookRate?: number // TPS rate
  options?: HostPinnacleRequestOptions
}): Promise<HostPinnacleResponse> {
  const body: Record<string, string | number> = {
    smswebhook: params.smsWebhook,
    smswebhookrate: params.smsWebhookRate || 10,
    output: 'json',
  }

  return requestForm('/SMSApi/webhook/create', body, params.options)
}

/**
 * Update an existing DLR webhook URL (use when create fails because one already exists).
 */
export async function updateWebhook(params: {
  smsWebhook: string
  smsWebhookRate?: number
  options?: HostPinnacleRequestOptions
}): Promise<HostPinnacleResponse> {
  const body: Record<string, string | number> = {
    smswebhook: params.smsWebhook,
    smswebhookrate: params.smsWebhookRate || 10,
    output: 'json',
  }

  return requestForm('/SMSApi/webhook/update', body, params.options)
}

/** Create webhook, falling back to update when HostPinnacle already has one registered. */
export async function registerWebhook(params: {
  smsWebhook: string
  smsWebhookRate?: number
  options?: HostPinnacleRequestOptions
}): Promise<HostPinnacleResponse & { action?: 'create' | 'update' }> {
  const createResult = await createWebhook(params)
  if (createResult.success) {
    return { ...createResult, action: 'create' }
  }

  const updateResult = await updateWebhook(params)
  if (updateResult.success) {
    return { ...updateResult, action: 'update' }
  }

  const createMsg = createResult.error || createResult.message || 'create failed'
  const updateMsg = updateResult.error || updateResult.message || 'update failed'
  return {
    success: false,
    error: `Create: ${createMsg}. Update: ${updateMsg}`,
    message: updateResult.message || createResult.message,
    httpStatus: updateResult.httpStatus ?? createResult.httpStatus,
  }
}

export const hostPinnacleClient = {
  createSubUser,
  addCredits,
  createSenderId,
  readSenderIds,
  sendSms,
  readSmsStatus,
  createWebhook,
  updateWebhook,
  registerWebhook,
}

