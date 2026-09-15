/**
 * MongoDB Models for SMS Reseller Platform
 * Using Mongoose for MongoDB
 */

import mongoose, { Schema, Model } from 'mongoose'

// User Model
export interface IUser {
  _id?: string
  name: string
  email: string
  passwordHash?: string
  phone?: string
  /** Permanent Lipa na M-Pesa account number. Assigned once and never changed or reused. */
  paybillAccount?: string
  role: 'admin' | 'user'
  credits: number // Legacy wallet balance (in KSh) - kept for backward compatibility
  creditsBalance?: number // Wallet balance in SMS credits (integer; 1 credit = 1 SMS segment up to 153 chars)
  /** Thresholds (200/100/50/10) already SMS-alerted until the user tops up above them */
  lowBalanceAlertedThresholds?: number[]
  smsPriceUsdOverride?: number // (Deprecated) was used for USD pricing; no longer in active use
  isActive: boolean
  /** Max SMS history records to keep; null = unlimited */
  smsHistoryRetentionLimit?: number | null
  /** Completed phone fallback queue jobs auto-delete after this many days (max 3) */
  smsFallbackRetentionDays?: number
  /** When true, ALL SMS for this user skip HostPinnacle and are queued straight to the Android phone gateway */
  routeAllSmsViaPhoneGateway?: boolean
  /** Google OAuth subject ID */
  googleId?: string
  /** Auth methods linked to this account, e.g. ["password", "google"] */
  authProviders?: string[]
  /** Whether the user's email has been verified (password signup or Google) */
  emailVerified?: boolean
  /** Profile picture URL from OAuth provider */
  avatarUrl?: string
  /** Primary auth provider for accounts created via OAuth */
  provider?: string
  /** Last successful login timestamp */
  lastLoginAt?: Date
  /** When true, this user can access the super-admin portal (in addition to the env OWNER) */
  isSuperAdmin?: boolean
  createdAt: Date
  updatedAt: Date
}

const UserSchema = new Schema<IUser>(
  {
    name: { type: String, required: true },
    email: { type: String, required: true, unique: true },
    passwordHash: { type: String },
    phone: { type: String },
    paybillAccount: { type: String, trim: true },
    googleId: { type: String, sparse: true, unique: true },
    authProviders: { type: [String], default: undefined },
    emailVerified: { type: Boolean, default: false },
    avatarUrl: { type: String },
    provider: { type: String },
    lastLoginAt: { type: Date },
    isSuperAdmin: { type: Boolean, default: false },
    role: { type: String, enum: ['admin', 'user'], default: 'user' },
    credits: { type: Number, default: 0 },
    creditsBalance: { type: Number, default: 0 },
    lowBalanceAlertedThresholds: { type: [Number], default: [] },
    smsPriceUsdOverride: { type: Number },
    isActive: { type: Boolean, default: true },
    smsHistoryRetentionLimit: { type: Number, default: 10000 },
    smsFallbackRetentionDays: { type: Number, default: 3, min: 1, max: 3 },
    routeAllSmsViaPhoneGateway: { type: Boolean, default: false },
  },
  { timestamps: true }
)

UserSchema.index({ isSuperAdmin: 1 })
UserSchema.index({ phone: 1 })
UserSchema.index({ paybillAccount: 1 }, { unique: true, sparse: true })

/** Every PayBill account number ever issued. Never deleted, so numbers are never reused. */
export interface IPaybillAccountReservation {
  _id?: string
  account: string
  userId: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

const PaybillAccountReservationSchema = new Schema<IPaybillAccountReservation>(
  {
    account: { type: String, required: true, unique: true, trim: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  },
  { timestamps: true }
)

// HostPinnacle Account Model
export interface IHostPinnacleAccount {
  _id?: string
  userId: mongoose.Types.ObjectId
  hpUserLoginName: string
  hpApiKeyEncrypted?: string
  hpPasswordEncrypted?: string
  createdAt: Date
  updatedAt: Date
}

const HostPinnacleAccountSchema = new Schema<IHostPinnacleAccount>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    hpUserLoginName: { type: String, required: true },
    hpApiKeyEncrypted: { type: String },
    hpPasswordEncrypted: { type: String },
  },
  { timestamps: true }
)

// Sender ID Model
export interface ISenderId {
  _id?: string
  senderName: string
  provider: string // 'hostpinnacle'
  status: 'pending' | 'active' | 'rejected'
  hpSenderId?: string // HostPinnacle's internal sender ID if available
  createdAt: Date
  updatedAt: Date
}

const SenderIdSchema = new Schema<ISenderId>(
  {
    senderName: { type: String, required: true, unique: true },
    provider: { type: String, default: 'hostpinnacle' },
    status: { type: String, enum: ['pending', 'active', 'rejected'], default: 'pending' },
    hpSenderId: { type: String },
  },
  { timestamps: true }
)

// User-Sender ID Pivot (Many-to-Many)
export interface IUserSenderId {
  _id?: string
  userId: mongoose.Types.ObjectId
  senderId: mongoose.Types.ObjectId
  isDefault: boolean
  createdAt: Date
}

const UserSenderIdSchema = new Schema<IUserSenderId>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    senderId: { type: Schema.Types.ObjectId, ref: 'SenderId', required: true },
    isDefault: { type: Boolean, default: false },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
)

// Ensure only one default per user
UserSenderIdSchema.index({ userId: 1, isDefault: 1 }, { unique: true, partialFilterExpression: { isDefault: true } })
// Same sender ID can be shared across multiple users; each user links at most once per sender ID
UserSenderIdSchema.index({ userId: 1, senderId: 1 }, { unique: true })
UserSenderIdSchema.index({ senderId: 1 })

export type SenderIdRequestStatus =
  | 'draft'
  | 'payment_pending'
  | 'submitted'
  | 'under_review'
  | 'approved'
  | 'rejected'

export interface ISenderIdRequest {
  _id?: string
  userId: mongoose.Types.ObjectId
  workspaceId?: mongoose.Types.ObjectId
  desiredSenderId: string
  businessCertificateUrl?: string
  businessCertificateSecureUrl?: string
  businessCertificatePublicId?: string
  businessCertificateFileName?: string
  businessCertificateMimeType?: string
  businessCertificateSize?: number
  /** Filled, stamped Sender ID authorization letter */
  authorizationLetterUrl?: string
  authorizationLetterSecureUrl?: string
  authorizationLetterPublicId?: string
  authorizationLetterFileName?: string
  authorizationLetterMimeType?: string
  authorizationLetterSize?: number
  contactPerson: string
  phoneNumber: string
  email: string
  smsUseCase: string
  sampleSmsMessage: string
  industry: string
  status: SenderIdRequestStatus
  invoiceId?: mongoose.Types.ObjectId
  reviewNotes?: string
  rejectionReason?: string
  approvedSenderId?: string
  createdAt: Date
  updatedAt: Date
}

const SenderIdRequestSchema = new Schema<ISenderIdRequest>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User' },
    desiredSenderId: { type: String, uppercase: true, trim: true, default: '' },
    businessCertificateUrl: { type: String },
    businessCertificateSecureUrl: { type: String },
    businessCertificatePublicId: { type: String },
    businessCertificateFileName: { type: String },
    businessCertificateMimeType: { type: String },
    businessCertificateSize: { type: Number },
    authorizationLetterUrl: { type: String },
    authorizationLetterSecureUrl: { type: String },
    authorizationLetterPublicId: { type: String },
    authorizationLetterFileName: { type: String },
    authorizationLetterMimeType: { type: String },
    authorizationLetterSize: { type: Number },
    contactPerson: { type: String, trim: true, default: '' },
    phoneNumber: { type: String, trim: true, default: '' },
    email: { type: String, trim: true, lowercase: true, default: '' },
    smsUseCase: { type: String, trim: true, default: '' },
    sampleSmsMessage: { type: String, trim: true, default: '' },
    industry: { type: String, trim: true, default: '' },
    status: {
      type: String,
      enum: ['draft', 'payment_pending', 'submitted', 'under_review', 'approved', 'rejected'],
      default: 'draft',
      index: true,
    },
    invoiceId: { type: Schema.Types.ObjectId, ref: 'Invoice' },
    reviewNotes: { type: String },
    rejectionReason: { type: String },
    approvedSenderId: { type: String, uppercase: true, trim: true },
  },
  { timestamps: true }
)

SenderIdRequestSchema.index({ userId: 1, status: 1, createdAt: -1 })
SenderIdRequestSchema.index({ desiredSenderId: 1 })

// SMS Message Model

/** Statuses that mean the message is still in-flight and must be checked by the status worker */
export const SMS_PENDING_STATUSES = ['queued', 'sent', 'processing', 'retrying'] as const
/** Statuses that are terminal - the worker never checks these again */
export const SMS_FINAL_STATUSES = [
  'delivered',
  'failed',
  'expired',
  'rejected',
  'undeliverable',
  'provider_timeout',
] as const

export type SmsPendingStatus = (typeof SMS_PENDING_STATUSES)[number]
export type SmsFinalStatus = (typeof SMS_FINAL_STATUSES)[number]
export type SmsStatus = SmsPendingStatus | SmsFinalStatus

export interface ISmsMessage {
  _id?: string
  userId: mongoose.Types.ObjectId
  senderName: string
  toNumbers: string[] // Array of phone numbers
  message: string
  /** Canonical SMS body — actual text sent to recipient */
  messageBody?: string
  originalMessageBody?: string
  renderedMessageBody?: string
  messageRedacted?: boolean
  messageRedactedAt?: Date
  segments: number
  costPerSegment: number
  totalCost: number
  hpTransactionId?: string // HostPinnacle transaction ID
  externalMsgId?: string // Alias for provider's message ID (for status API)
  providerStatus?: string // Raw status returned by provider (DELIVERED/SUBMITTED/FAILED/etc)
  providerError?: string // Last provider/transport error encountered during a status check
  deliveryCause?: string // Failure/delivery cause from provider
  creditDeducted?: boolean // Guard flag to prevent double credit deduction
  channel?: string // e.g. 'sms'
  email?: string // User email snapshot (for admin notifications)
  source?: 'dashboard' | 'bulk' | 'api_key' | 'username_password' | 'external_client' | 'system' | 'test'
  authMethod?: 'api_key' | 'username_password' | 'session' | 'system'
  apiKeyId?: mongoose.Types.ObjectId
  apiKeyName?: string
  clientId?: mongoose.Types.ObjectId
  clientUsername?: string
  clientName?: string
  campaignName?: string
  normalizedPhone?: string
  deliveryStatus?: string
  status: SmsStatus
  // Delivery-status worker fields
  nextCheckAt?: Date | null // When the status worker should check this message next (null once final)
  lastCheckedAt?: Date | null // Last time the provider status API was queried for this message
  statusCheckAttempts?: number // How many times the status worker has checked
  statusCheckLockedUntil?: Date | null // Lease: message is claimed by a worker until this time
  statusCheckWorkerId?: string | null // ID of the worker instance holding the lease
  finalizedAt?: Date | null // When the message reached a final status
  errorCode?: string
  errorMessage?: string
  sentAt?: Date
  deliveredAt?: Date
  failedAt?: Date
  refunded: boolean
  // Pricing fields
  encoding?: 'gsm7' | 'ucs2'
  parts?: number
  chargedKes?: number
  providerCostKes?: number
  profitKes?: number
  refundAmountKes?: number
  // Phone gateway fallback metadata (does not replace core status)
  fallbackQueued?: boolean
  fallbackStatus?:
    | 'not_needed'
    | 'retrying_provider'
    | 'retry_waiting_delivery'
    | 'queued_for_phone'
    | 'sending_via_phone'
    | 'delivered_via_phone'
    | 'sent_via_phone'
    | 'phone_failed'
    | 'phone_requires_topup'
    | 'fallback_error_missing_message_body'
    | 'cancelled'
  fallbackJobId?: string
  fallbackQueuedAt?: Date
  fallbackSentAt?: Date
  fallbackDeliveredAt?: Date
  fallbackFailedAt?: Date
  fallbackFailureReason?: string
  fallbackFailureCode?: string
  fallbackProvider?: string
  requiresPhoneTopUp?: boolean
  deliveryMethod?: 'provider' | 'android_phone_gateway' | 'android_phone_gateway_failed'
  providerRetryAttempted?: boolean
  providerRetrySmsId?: string
  providerRetryAttemptedAt?: Date
  providerRetryStatus?: 'not_started' | 'sent' | 'delivered' | 'failed' | 'timeout'
  providerRetrySentAt?: Date
  providerRetryDeliveredAt?: Date
  providerRetryFailedAt?: Date
  providerRetryFailureReason?: string
  /** Set once when auto-resending after HostPinnacle 503/outage failures */
  providerOutageResendAt?: Date
  /**
   * When true, UI may show delivered (auto-mark) but the status worker still
   * polls HostPinnacle — a later FAILED must override delivered.
   */
  awaitingProviderConfirmation?: boolean
  /** Set when a failure-alert SMS was sent to the super-admin phone (once per message). */
  failureAlertSentAt?: Date
  createdAt: Date
  updatedAt: Date
}

const SmsMessageSchema = new Schema<ISmsMessage>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    senderName: { type: String, required: true },
    toNumbers: { type: [String], required: true },
    message: { type: String, required: true },
    messageBody: { type: String },
    originalMessageBody: { type: String },
    renderedMessageBody: { type: String },
    messageRedacted: { type: Boolean, default: false },
    messageRedactedAt: { type: Date },
    segments: { type: Number, required: true },
    costPerSegment: { type: Number, required: true },
    totalCost: { type: Number, required: true },
    hpTransactionId: { type: String },
    externalMsgId: { type: String },
    providerStatus: { type: String },
    providerError: { type: String },
    deliveryCause: { type: String },
    creditDeducted: { type: Boolean, default: false },
    channel: { type: String },
    email: { type: String },
    source: {
      type: String,
      enum: ['dashboard', 'bulk', 'api_key', 'username_password', 'external_client', 'system', 'test'],
    },
    authMethod: {
      type: String,
      enum: ['api_key', 'username_password', 'session', 'system'],
    },
    apiKeyId: { type: Schema.Types.ObjectId, ref: 'ApiKey' },
    apiKeyName: { type: String },
    clientId: { type: Schema.Types.ObjectId, ref: 'User' },
    clientUsername: { type: String },
    clientName: { type: String },
    campaignName: { type: String },
    normalizedPhone: { type: String },
    deliveryStatus: { type: String },
    status: {
      type: String,
      enum: [...SMS_PENDING_STATUSES, ...SMS_FINAL_STATUSES],
      default: 'queued',
    },
    // Delivery-status worker fields
    nextCheckAt: { type: Date, default: null },
    lastCheckedAt: { type: Date, default: null },
    statusCheckAttempts: { type: Number, default: 0 },
    statusCheckLockedUntil: { type: Date, default: null },
    statusCheckWorkerId: { type: String, default: null },
    finalizedAt: { type: Date, default: null },
    awaitingProviderConfirmation: { type: Boolean, default: false },
    failureAlertSentAt: { type: Date },
    errorCode: { type: String },
    errorMessage: { type: String },
    sentAt: { type: Date },
    deliveredAt: { type: Date },
    failedAt: { type: Date },
    refunded: { type: Boolean, default: false },
    // Pricing fields
    encoding: { type: String, enum: ['gsm7', 'ucs2'] },
    parts: { type: Number },
    chargedKes: { type: Number },
    providerCostKes: { type: Number },
    profitKes: { type: Number },
    refundAmountKes: { type: Number },
    fallbackQueued: { type: Boolean, default: false },
    fallbackStatus: { type: String },
    fallbackJobId: { type: String },
    fallbackQueuedAt: { type: Date },
    fallbackSentAt: { type: Date },
    fallbackDeliveredAt: { type: Date },
    fallbackFailedAt: { type: Date },
    fallbackFailureReason: { type: String },
    fallbackFailureCode: { type: String },
    fallbackProvider: { type: String },
    requiresPhoneTopUp: { type: Boolean, default: false },
    deliveryMethod: {
      type: String,
      enum: ['provider', 'android_phone_gateway', 'android_phone_gateway_failed'],
    },
    providerRetryAttempted: { type: Boolean, default: false },
    providerRetrySmsId: { type: String },
    providerRetryAttemptedAt: { type: Date },
    providerRetryStatus: { type: String },
    providerRetrySentAt: { type: Date },
    providerRetryDeliveredAt: { type: Date },
    providerRetryFailedAt: { type: Date },
    providerRetryFailureReason: { type: String },
    providerOutageResendAt: { type: Date },
  },
  { timestamps: true }
)

// ─── SMS indexes (collection may hold tens of millions of docs; the worker must never collscan) ───

// Partial index covering the worker's claim query: pending messages due for a check.
// Keeps the index small because final messages (the vast majority over time) are excluded.
SmsMessageSchema.index(
  { nextCheckAt: 1, status: 1, createdAt: 1 },
  {
    name: 'pending_status_check',
    partialFilterExpression: { status: { $in: [...SMS_PENDING_STATUSES] } },
  }
)
// Auto-mark verification: delivered rows that still need HostPinnacle confirmation
SmsMessageSchema.index(
  { nextCheckAt: 1, awaitingProviderConfirmation: 1 },
  {
    name: 'awaiting_provider_confirmation_check',
    partialFilterExpression: { awaitingProviderConfirmation: true },
  }
)
// General status + schedule access pattern (admin dashboards, ops queries)
SmsMessageSchema.index({ status: 1, nextCheckAt: 1, createdAt: 1 })
// Provider message ID lookup (DLR webhook, manual sync by transaction ID)
SmsMessageSchema.index({ hpTransactionId: 1 }, { sparse: true })
SmsMessageSchema.index({ externalMsgId: 1 }, { sparse: true })
// User history / reports
SmsMessageSchema.index({ userId: 1, createdAt: -1 })
// Global recency queries (admin analytics)
SmsMessageSchema.index({ createdAt: -1 })
// Lease expiry scans / ops visibility into locked messages
SmsMessageSchema.index({ statusCheckLockedUntil: 1 }, { sparse: true })
// Phone-fallback surge scan: undelivered / not-yet-queued messages by age
SmsMessageSchema.index(
  { fallbackQueued: 1, status: 1, createdAt: 1 },
  {
    name: 'phone_fallback_scan',
    partialFilterExpression: {
      fallbackQueued: { $ne: true },
      deliveredAt: null,
    },
  }
)

// Pricing Rule Model
export interface IPricingRule {
  _id?: string
  scope: 'global' | 'user'
  userId?: mongoose.Types.ObjectId
  currency: string
  mode: 'per_part' | 'per_sms' | 'per_char_block' | 'per_character' | 'tiered'
  // SMS provider segmentation (actual SMS parts)
  gsm7Part1: number // 160
  gsm7PartN: number // 153
  ucs2Part1: number // 70
  ucs2PartN: number // 67
  // Per-part / per-SMS pricing
  pricePerPart?: number
  pricePerSms?: number
  // Per character block billing (custom billing unit)
  charsPerBlock?: number
  pricePerBlock?: number
  ucs2CharsPerBlock?: number
  ucs2PricePerBlock?: number
  // Per individual character billing
  pricePerCharacter?: number
  ucs2PricePerCharacter?: number
  // Shared billing options
  samePriceForEncodings?: boolean
  roundPartialBlocks?: boolean
  minimumChargePerMessage?: number
  tiers?: Array<{ from: number; to: number; pricePerPart: number }>
  // Settings
  chargeFailed: boolean
  refundOnFail: boolean
  updatedBy: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

const PricingRuleSchema = new Schema<IPricingRule>(
  {
    scope: { type: String, enum: ['global', 'user'], required: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User' },
    currency: { type: String, default: 'KES' },
    mode: { type: String, enum: ['per_part', 'per_sms', 'per_char_block', 'per_character', 'tiered'], required: true },
    gsm7Part1: { type: Number, default: 160 },
    gsm7PartN: { type: Number, default: 153 },
    ucs2Part1: { type: Number, default: 70 },
    ucs2PartN: { type: Number, default: 67 },
    pricePerPart: { type: Number },
    pricePerSms: { type: Number },
    charsPerBlock: { type: Number },
    pricePerBlock: { type: Number },
    ucs2CharsPerBlock: { type: Number },
    ucs2PricePerBlock: { type: Number },
    pricePerCharacter: { type: Number },
    ucs2PricePerCharacter: { type: Number },
    samePriceForEncodings: { type: Boolean, default: true },
    roundPartialBlocks: { type: Boolean, default: true },
    minimumChargePerMessage: { type: Number },
    tiers: [{
      from: { type: Number },
      to: { type: Number },
      pricePerPart: { type: Number },
    }],
    chargeFailed: { type: Boolean, default: false },
    refundOnFail: { type: Boolean, default: false },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true }
)

// Audit Log Model
export interface IAuditLog {
  _id?: string
  action: string
  resource: string
  resourceId?: string
  userId: mongoose.Types.ObjectId
  userEmail: string
  changes?: Record<string, any>
  metadata?: Record<string, any>
  ipAddress?: string
  userAgent?: string
  createdAt: Date
}

const AuditLogSchema = new Schema<IAuditLog>(
  {
    action: { type: String, required: true },
    resource: { type: String, required: true },
    resourceId: { type: String },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    userEmail: { type: String, required: true },
    changes: { type: Schema.Types.Mixed },
    metadata: { type: Schema.Types.Mixed },
    ipAddress: { type: String },
    userAgent: { type: String },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
)

// User Webhook Configuration Model
export interface IUserWebhook {
  _id?: string
  userId: mongoose.Types.ObjectId
  name?: string // Optional name for identification
  product: 'SMS' | 'WhatsApp' // Product type
  serverSendMethod: 'POST' | 'GET' | 'JSON' | 'XML' // HTTP method/format
  reportType: 'DLR' | 'MO' // Report type (MO disabled for SMS)
  wabaNumber?: string // WhatsApp Business Account number (WhatsApp only)
  url: string // Webhook URL endpoint
  // Parameter name mappings (what parameter names to use when sending)
  transactionIdParam?: string
  messageIdParam?: string
  errorCodeParam?: string
  mobileNumberParam?: string
  receivedTimeParam?: string
  deliveredTimeParam?: string
  readTimeParam?: string // WhatsApp only
  statusParam?: string // WhatsApp only
  // Custom parameters and headers
  customParameters?: Array<{ name: string; value: string }>
  customHeaders?: Array<{ name: string; value: string }>
  // Legacy fields (for backward compatibility)
  events?: string[] // Array of event types like ['sms.delivered', 'sms.failed']
  secret: string // Webhook secret for signature verification
  status: 'active' | 'inactive'
  lastTriggeredAt?: Date
  lastTestResponse?: string // Store test webhook response
  createdAt: Date
  updatedAt: Date
}

const UserWebhookSchema = new Schema<IUserWebhook>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    name: { type: String },
    product: { type: String, enum: ['SMS', 'WhatsApp'], required: true },
    serverSendMethod: { type: String, enum: ['POST', 'GET', 'JSON', 'XML'], required: true },
    reportType: { type: String, enum: ['DLR', 'MO'], required: true },
    wabaNumber: { type: String },
    url: { type: String, required: true },
    // Parameter mappings
    transactionIdParam: { type: String },
    messageIdParam: { type: String },
    errorCodeParam: { type: String },
    mobileNumberParam: { type: String },
    receivedTimeParam: { type: String },
    deliveredTimeParam: { type: String },
    readTimeParam: { type: String },
    statusParam: { type: String },
    // Custom parameters and headers
    customParameters: [{
      name: { type: String, required: true },
      value: { type: String, required: true },
    }],
    customHeaders: [{
      name: { type: String, required: true },
      value: { type: String, required: true },
    }],
    // Legacy fields
    events: { type: [String] },
    secret: { type: String, required: true },
    status: { type: String, enum: ['active', 'inactive'], default: 'active' },
    lastTriggeredAt: { type: Date },
    lastTestResponse: { type: String },
  },
  { timestamps: true }
)

// Index for faster lookups
UserWebhookSchema.index({ userId: 1, status: 1 })

// Webhook Log Model
export interface IWebhookLog {
  _id?: string
  transactionId?: string
  provider: string
  eventType: string
  payload: Record<string, any>
  processed: boolean
  processedAt?: Date
  error?: string
  createdAt: Date
}

const WebhookLogSchema = new Schema<IWebhookLog>(
  {
    transactionId: { type: String, index: true },
    provider: { type: String, default: 'hostpinnacle' },
    eventType: { type: String, required: true },
    payload: { type: Schema.Types.Mixed, required: true },
    processed: { type: Boolean, default: false },
    processedAt: { type: Date },
    error: { type: String },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
)

// System Settings Model (Singleton - only one document)
export interface ISystemSettings {
  _id?: string
  // Platform Configuration
  platformName: string
  defaultCurrency: string
  timezone: string
  dateFormat: string
  environment: 'production' | 'sandbox'
  
  // SMS Provider Settings
  providerName: string
  providerApiKey: string // Encrypted
  defaultProviderCostPerPart: number
  retryPolicy: number // 0-3
  deliveryReportWebhookEnabled: boolean
  /** When true, messages accepted by the provider are immediately finalized as 'delivered' instead of waiting for a DLR */
  autoMarkSentAsDelivered?: boolean
  /**
   * Super-admin phone (E.164 / Kenya format) for SMS alerts when HostPinnacle
   * reports a delivery failure — including failures that override auto-marked delivered.
   */
  failureAlertPhone?: string
  /** Public app URL for DLR/M-Pesa callbacks (overrides NEXT_PUBLIC_BASE_URL) */
  dlrWebhookBaseUrl?: string
  
  // Pricing & Cost Controls
  globalDefaultPricePerPart: number
  globalProviderCostPerPart: number
  defaultChargeOnFailure: boolean
  defaultRefundOnFailure: boolean
  exchangeRateKesPerUsd?: number
  
  // Security & Compliance
  requireSenderIdApproval: boolean
  logAllAdminActions: boolean
  lockPricingEditsToSuperAdmin: boolean
  enableIpLogging: boolean
  
  // System Defaults
  defaultSmsEncoding: 'auto' | 'gsm7' | 'ucs2'
  defaultSenderIdBehavior: string
  defaultAccountCreditLimit: number
  /** Auto-assign a sender ID when a new user registers */
  autoAssignSenderIdOnSignup?: boolean
  /** Sender ID document to assign on signup (shared across new users) */
  signupDefaultSenderId?: mongoose.Types.ObjectId

  // Danger Zone Flags
  smsSendingEnabled: boolean

  /** Phone gateway connection-code defaults (admin-configurable). Not applied silently to existing devices. */
  gatewayHourlyLimit?: number
  gatewayDailyLimit?: number
  gatewaySmsDelaySeconds?: number
  gatewayPollIntervalSeconds?: number
  
  // M-Pesa Configuration
  mpesaConsumerKey?: string
  mpesaConsumerSecret?: string
  mpesaPasskey?: string
  mpesaShortcode?: string // Paybill/Till Number
  /** Shared Lipa na M-Pesa account number for all users (default SMS) */
  mpesaPaybillAccount?: string
  mpesaConfirmationUrl?: string
  mpesaValidationUrl?: string
  mpesaCallbackUrl?: string // For STK Push
  mpesaEnvironment?: 'sandbox' | 'production'
  mpesaEnabled?: boolean
  /** Blank Sender ID authorization letter shown on /app/sender-ids/request */
  senderIdAuthorizationTemplateUrl?: string
  senderIdAuthorizationTemplateSecureUrl?: string
  senderIdAuthorizationTemplatePublicId?: string
  senderIdAuthorizationTemplateFileName?: string
  senderIdAuthorizationTemplateMimeType?: string
  senderIdAuthorizationTemplateSize?: number
  
  // HostPinnacle Configuration
  hostpinnacleBaseUrl?: string
  hostpinnacleUserId?: string
  hostpinnaclePassword?: string // Encrypted
  hostpinnacleApiKey?: string // Encrypted
  hostpinnacleStatusEndpoint?: string
  hostpinnacleTimeout?: number // Default timeout in milliseconds
  hostpinnacleSmsSendTimeout?: number // SMS send timeout in milliseconds
  hostpinnacleStatusTimeout?: number // Status check timeout in milliseconds
  
  updatedBy: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

const SystemSettingsSchema = new Schema<ISystemSettings>(
  {
    platformName: { type: String, default: 'TXTLINK' },
    defaultCurrency: { type: String, default: 'KES' },
    timezone: { type: String, default: 'Africa/Nairobi' },
    dateFormat: { type: String, default: 'YYYY-MM-DD' },
    environment: { type: String, enum: ['production', 'sandbox'], default: 'production' },
    
    providerName: { type: String, default: 'HostPinnacle' },
    providerApiKey: { type: String, default: '' },
    defaultProviderCostPerPart: { type: Number, default: 1.5 },
    retryPolicy: { type: Number, default: 1, min: 0, max: 3 },
    deliveryReportWebhookEnabled: { type: Boolean, default: true },
    autoMarkSentAsDelivered: { type: Boolean, default: false },
    failureAlertPhone: { type: String, trim: true },
    dlrWebhookBaseUrl: { type: String, trim: true },
    
    globalDefaultPricePerPart: { type: Number, default: 2.0 },
    globalProviderCostPerPart: { type: Number, default: 1.5 },
    defaultChargeOnFailure: { type: Boolean, default: false },
    defaultRefundOnFailure: { type: Boolean, default: false },
    
    requireSenderIdApproval: { type: Boolean, default: true },
    logAllAdminActions: { type: Boolean, default: true },
    lockPricingEditsToSuperAdmin: { type: Boolean, default: true },
    enableIpLogging: { type: Boolean, default: true },
    
    defaultSmsEncoding: { type: String, enum: ['auto', 'gsm7', 'ucs2'], default: 'auto' },
    defaultSenderIdBehavior: { type: String, default: 'require_approval' },
    defaultAccountCreditLimit: { type: Number, default: 0 },
    autoAssignSenderIdOnSignup: { type: Boolean, default: false },
    signupDefaultSenderId: { type: Schema.Types.ObjectId, ref: 'SenderId' },

    exchangeRateKesPerUsd: { type: Number, default: 130 },
    
    smsSendingEnabled: { type: Boolean, default: true },
    gatewayHourlyLimit: { type: Number, default: 1200 },
    gatewayDailyLimit: { type: Number, default: 2000 },
    gatewaySmsDelaySeconds: { type: Number, default: 3 },
    gatewayPollIntervalSeconds: { type: Number, default: 10 },
    
    // M-Pesa Configuration
    mpesaConsumerKey: { type: String },
    mpesaConsumerSecret: { type: String },
    mpesaPasskey: { type: String },
    mpesaShortcode: { type: String },
    mpesaPaybillAccount: { type: String, default: 'SMS' },
    mpesaConfirmationUrl: { type: String },
    mpesaValidationUrl: { type: String },
    mpesaCallbackUrl: { type: String },
    mpesaEnvironment: { type: String, enum: ['sandbox', 'production'], default: 'sandbox' },
    mpesaEnabled: { type: Boolean, default: false },
    senderIdAuthorizationTemplateUrl: { type: String },
    senderIdAuthorizationTemplateSecureUrl: { type: String },
    senderIdAuthorizationTemplatePublicId: { type: String },
    senderIdAuthorizationTemplateFileName: { type: String },
    senderIdAuthorizationTemplateMimeType: { type: String },
    senderIdAuthorizationTemplateSize: { type: Number },
    
    // HostPinnacle Configuration
    hostpinnacleBaseUrl: { type: String, default: 'https://smsportal.hostpinnacle.co.ke' },
    hostpinnacleUserId: { type: String },
    hostpinnaclePassword: { type: String }, // Will be encrypted
    hostpinnacleApiKey: { type: String }, // Will be encrypted
    hostpinnacleStatusEndpoint: { type: String, default: '/SMSApi/report/status' },
    hostpinnacleTimeout: { type: Number, default: 30000 }, // 30 seconds (reduced from 60s)
    hostpinnacleSmsSendTimeout: { type: Number, default: 45000 }, // 45 seconds (reduced from 90s)
    hostpinnacleStatusTimeout: { type: Number, default: 15000 }, // 15 seconds (reduced from 30s)
    
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true }
)

// Ensure only one system settings document exists
// We'll handle this in the API by using findOneAndUpdate with upsert

// API Key Model
export interface IApiKey {
  _id?: string
  userId: mongoose.Types.ObjectId
  name: string
  keyHash: string // Hashed API key for authentication
  keyEncrypted?: string // Encrypted full key for owner re-view
  keyPrefix: string // Prefix + first 8 random chars for display (e.g., "sk_live_abc12345")
  type: 'live' | 'test'
  status: 'active' | 'revoked'
  lastUsedAt?: Date
  createdAt: Date
  updatedAt: Date
}

const ApiKeySchema = new Schema<IApiKey>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    name: { type: String, required: true },
    keyHash: { type: String, required: true, unique: true },
    keyEncrypted: { type: String },
    keyPrefix: { type: String, required: true },
    type: { type: String, enum: ['live', 'test'], required: true },
    status: { type: String, enum: ['active', 'revoked'], default: 'active' },
    lastUsedAt: { type: Date },
  },
  { timestamps: true }
)

// Index for faster lookups
ApiKeySchema.index({ userId: 1, status: 1 })
// Note: keyHash already has an index from unique: true, so we don't need to add it again

// Transaction Model (for billing/transactions)
export interface ITransaction {
  _id?: string
  userId: mongoose.Types.ObjectId
  type: 'top-up' | 'charge' | 'refund'
  amount: number // Positive for top-ups/refunds, negative for charges
  description: string
  reference: string // Unique transaction reference
  status: 'pending' | 'completed' | 'failed'
  metadata?: Record<string, any> // Additional data (e.g., payment method, SMS message ID for charges)
  createdAt: Date
  updatedAt: Date
}

const TransactionSchema = new Schema<ITransaction>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    type: { type: String, enum: ['top-up', 'charge', 'refund'], required: true },
    amount: { type: Number, required: true },
    description: { type: String, required: true },
    reference: { type: String, required: true, unique: true },
    status: { type: String, enum: ['pending', 'completed', 'failed'], default: 'completed' },
    metadata: { type: Schema.Types.Mixed },
  },
  { timestamps: true }
)

// Index for faster lookups
TransactionSchema.index({ userId: 1, createdAt: -1 })
TransactionSchema.index({ userId: 1, type: 1 })
TransactionSchema.index({ type: 1, status: 1, createdAt: -1 })
// Note: reference already has an index from unique: true, so we don't need to add it again

// Payment Method Model
export interface IPaymentMethod {
  _id?: string
  userId: mongoose.Types.ObjectId
  type: 'mpesa' | 'card' | 'bank'
  name: string
  details: string // Phone number for M-Pesa, masked card number for card, account number for bank
  expiry?: string // For cards: MM/YYYY
  isDefault: boolean
  createdAt: Date
  updatedAt: Date
}

const PaymentMethodSchema = new Schema<IPaymentMethod>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    type: { type: String, enum: ['mpesa', 'card', 'bank'], required: true },
    name: { type: String, required: true },
    details: { type: String, required: true },
    expiry: { type: String },
    isDefault: { type: Boolean, default: false },
  },
  { timestamps: true }
)

// Ensure only one default payment method per user
PaymentMethodSchema.index({ userId: 1, isDefault: 1 }, { unique: true, partialFilterExpression: { isDefault: true } })

// Billing Invoice Model
export type InvoiceType = 'sms_topup' | 'sender_id_application'
export type InvoiceStatus = 'unpaid' | 'pending_payment' | 'paid' | 'failed' | 'cancelled'

export interface IInvoice {
  _id?: string
  userId: mongoose.Types.ObjectId
  workspaceId?: mongoose.Types.ObjectId
  type: InvoiceType
  description: string
  amount: number
  currency: string
  status: InvoiceStatus
  senderIdRequestId?: mongoose.Types.ObjectId
  mpesaCheckoutRequestId?: string
  mpesaMerchantRequestId?: string
  mpesaReceiptNumber?: string
  paymentReference?: string
  phoneNumber?: string
  createdAt: Date
  updatedAt: Date
  paidAt?: Date
  failedAt?: Date
  failureReason?: string
}

const InvoiceSchema = new Schema<IInvoice>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    workspaceId: { type: Schema.Types.ObjectId, ref: 'User' },
    type: { type: String, enum: ['sms_topup', 'sender_id_application'], required: true },
    description: { type: String, required: true },
    amount: { type: Number, required: true },
    currency: { type: String, default: 'KES' },
    status: {
      type: String,
      enum: ['unpaid', 'pending_payment', 'paid', 'failed', 'cancelled'],
      default: 'unpaid',
      index: true,
    },
    senderIdRequestId: { type: Schema.Types.ObjectId, ref: 'SenderIdRequest' },
    mpesaCheckoutRequestId: { type: String },
    mpesaMerchantRequestId: { type: String },
    mpesaReceiptNumber: { type: String },
    paymentReference: { type: String },
    phoneNumber: { type: String },
    paidAt: { type: Date },
    failedAt: { type: Date },
    failureReason: { type: String },
  },
  { timestamps: true }
)

InvoiceSchema.index({ userId: 1, status: 1, createdAt: -1 })
InvoiceSchema.index({ senderIdRequestId: 1 })

// M-Pesa Transaction Model
export type MpesaPaymentType = 'sms_topup' | 'sender_id_application'

export interface IMpesaTransaction {
  _id?: string
  transactionType: 'STK' | 'C2B'
  paymentType?: MpesaPaymentType
  transactionId?: string // M-Pesa transaction ID
  checkoutRequestId?: string // For STK Push
  merchantRequestId?: string // For STK Push
  amount: number
  phoneNumber: string
  accountReference: string
  status: 'pending' | 'success' | 'failed' | 'cancelled' | 'timeout'
  responseCode?: string
  resultDesc?: string
  mpesaReceiptNumber?: string
  rawResponse?: Record<string, any> // JSON response from M-Pesa
  userId?: mongoose.Types.ObjectId // Link to user if available
  invoiceId?: string // M-Pesa receipt reference (legacy top-up field)
  billingInvoiceId?: mongoose.Types.ObjectId // Link to billing Invoice document
  senderIdRequestId?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

const MpesaTransactionSchema = new Schema<IMpesaTransaction>(
  {
    transactionType: { type: String, enum: ['STK', 'C2B'], required: true },
    paymentType: { type: String, enum: ['sms_topup', 'sender_id_application'], default: 'sms_topup' },
    transactionId: { type: String },
    checkoutRequestId: { type: String },
    merchantRequestId: { type: String },
    amount: { type: Number, required: true },
    phoneNumber: { type: String, required: true, default: 'UNKNOWN' },
    accountReference: { type: String, required: true },
    status: { type: String, enum: ['pending', 'success', 'failed', 'cancelled', 'timeout'], default: 'pending' },
    responseCode: { type: String },
    resultDesc: { type: String },
    mpesaReceiptNumber: { type: String },
    rawResponse: { type: Schema.Types.Mixed },
    userId: { type: Schema.Types.ObjectId, ref: 'User' },
    invoiceId: { type: String },
    billingInvoiceId: { type: Schema.Types.ObjectId, ref: 'Invoice' },
    senderIdRequestId: { type: Schema.Types.ObjectId, ref: 'SenderIdRequest' },
  },
  { timestamps: true }
)

// Indexes for faster lookups
MpesaTransactionSchema.index({ phoneNumber: 1, createdAt: -1 })
MpesaTransactionSchema.index({ accountReference: 1 })
MpesaTransactionSchema.index({ checkoutRequestId: 1 })
MpesaTransactionSchema.index({ merchantRequestId: 1 })
MpesaTransactionSchema.index({ transactionId: 1 })
MpesaTransactionSchema.index({ status: 1, createdAt: -1 })
MpesaTransactionSchema.index({ userId: 1, createdAt: -1 })
MpesaTransactionSchema.index({ transactionType: 1, createdAt: -1 })

// Payment Gateway Model
export interface IPaymentGateway {
  _id?: string
  name: string
  type: 'mpesa' | 'card' | 'bank' | 'other'
  isActive: boolean
  configuration?: Record<string, any> // Gateway-specific configuration
  createdAt: Date
  updatedAt: Date
}

const PaymentGatewaySchema = new Schema<IPaymentGateway>(
  {
    name: { type: String, required: true, unique: true },
    type: { type: String, enum: ['mpesa', 'card', 'bank', 'other'], required: true },
    isActive: { type: Boolean, default: true },
    configuration: { type: Schema.Types.Mixed },
  },
  { timestamps: true }
)

// Marketing Pricing Model (for public pricing page)
export interface IMarketingPricing {
  _id?: string
  // Pricing Tiers
  tiers: Array<{
    name: string
    price: string
    priceDecimal?: string
    unit: string
    description: string
    icon: string // Icon name (e.g., 'Rocket', 'ShieldCheck', 'Building2')
    accentColor: 'teal' | 'indigo' | 'slate'
    features: Array<{
      text: string
      category: string
      highlight: boolean
    }>
    cta: string
    ctaSecondary: string
    highlighted: boolean
    highlightReason?: string
  }>
  // Volume Discounts
  volumeDiscounts: Array<{
    volume: string
    discount: string
    price: string
  }>
  // Page Settings
  pageTitle: string
  pageSubtitle: string
  updatedBy: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

const MarketingPricingSchema = new Schema<IMarketingPricing>(
  {
    tiers: [{
      name: { type: String, required: true },
      price: { type: String, required: true },
      priceDecimal: { type: String },
      unit: { type: String, required: true },
      description: { type: String, required: true },
      icon: { type: String, required: true },
      accentColor: { type: String, enum: ['teal', 'indigo', 'slate'], default: 'teal' },
      features: [{
        text: { type: String, required: true },
        category: { type: String, required: true },
        highlight: { type: Boolean, default: false },
      }],
      cta: { type: String, required: true },
      ctaSecondary: { type: String, required: true },
      highlighted: { type: Boolean, default: false },
      highlightReason: { type: String },
    }],
    volumeDiscounts: [{
      volume: { type: String, required: true },
      discount: { type: String, required: true },
      price: { type: String, required: true },
    }],
    pageTitle: { type: String, default: 'Simple, Transparent Pricing' },
    pageSubtitle: { type: String, default: 'Scale your messaging without hidden fees. Only pay for what you send.' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true }
)

// Ensure only one marketing pricing document exists (singleton)
MarketingPricingSchema.index({}, { unique: true })

// Sender ID Advertisement Model (Singleton - only one active ad)
export interface ISenderIdAd {
  _id?: string
  // Ad Content
  title: string
  description: string
  senderIdName: string // The sender ID being advertised
  price: number // Price in KSh
  priceUnit: string // e.g., "per month", "one-time"
  ctaText: string // Call-to-action button text
  ctaLink: string // Where the CTA button links to
  
  // Display Settings
  isActive: boolean
  displayFrequency: 'low' | 'medium' | 'high' // How often to show
  showOnPages: string[] // Pages to show on: ['dashboard', 'send-sms', 'smshistory', etc.]
  
  // Design
  backgroundColor: string // Hex color
  textColor: string // Hex color
  accentColor: string // Hex color for buttons/accents
  icon?: string // Icon name (optional)
  
  // Tracking
  views: number
  clicks: number
  updatedBy: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

const SenderIdAdSchema = new Schema<ISenderIdAd>(
  {
    title: { type: String, required: true },
    description: { type: String, required: true },
    senderIdName: { type: String, required: true },
    price: { type: Number, required: true },
    priceUnit: { type: String, default: 'per month' },
    ctaText: { type: String, default: 'Get Started' },
    ctaLink: { type: String, default: '/app/sender-ids' },
    
    isActive: { type: Boolean, default: false },
    displayFrequency: { type: String, enum: ['low', 'medium', 'high'], default: 'medium' },
    showOnPages: { type: [String], default: ['dashboard', 'send-sms'] },
    
    backgroundColor: { type: String, default: '#ECFDF5' }, // emerald-50
    textColor: { type: String, default: '#065F46' }, // emerald-900
    accentColor: { type: String, default: '#0F766E' }, // teal-600
    icon: { type: String },
    
    views: { type: Number, default: 0 },
    clicks: { type: Number, default: 0 },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true }
)

// Ensure only one active ad at a time
SenderIdAdSchema.index({ isActive: 1 }, { partialFilterExpression: { isActive: true } })

// SMS Gateway Device Model (Android phone gateway)
export interface ISmsGatewayDevice {
  _id?: string
  userId: mongoose.Types.ObjectId
  tokenHash: string
  label: string
  simLabel: string
  isActive: boolean
  boundDeviceFingerprint?: string
  boundDeviceName?: string
  boundSimLabel?: string
  lastHeartbeatAt?: Date
  lastSeenAt?: Date
  lastSyncAt?: Date
  /** Last Android pending-job poll (any HTTP result). */
  lastPendingRequestAt?: Date
  /** Last successful pending-job response (2xx). */
  lastPendingSuccessAt?: Date
  /** Jobs returned in the last successful pending poll. */
  lastPendingJobsReturned?: number
  /** Last Android HTTPS interaction with this gateway API. */
  lastHttpAt?: Date
  lastHttpRoute?: string
  lastHttpStatus?: number
  lastHttpDurationMs?: number
  lastDbQueryDurationMs?: number
  /** Last successful SENT/FAILED status report from Android. */
  lastStatusUpdateAt?: Date
  lastIp?: string
  lastUserAgent?: string
  appVersion?: string
  batteryLevel?: number
  isSmsPermissionGranted?: boolean
  isGatewayRunning?: boolean
  hourlyLimit?: number
  dailyLimit?: number
  smsDelaySeconds?: number
  requiresTopUp?: boolean
  topUpAlertDismissed?: boolean
  lastFailureAt?: Date
  lastFailureReason?: string
  lastFailureCode?: string
  pausedAt?: Date
  pauseReason?: string
  createdAt: Date
  updatedAt: Date
}

const SmsGatewayDeviceSchema = new Schema<ISmsGatewayDevice>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    tokenHash: { type: String, required: true, unique: true },
    label: { type: String, default: 'Phone Gateway' },
    simLabel: { type: String, default: '' },
    isActive: { type: Boolean, default: true },
    boundDeviceFingerprint: { type: String },
    boundDeviceName: { type: String },
    boundSimLabel: { type: String },
    lastHeartbeatAt: { type: Date },
    lastSeenAt: { type: Date },
    lastSyncAt: { type: Date },
    lastPendingRequestAt: { type: Date },
    lastPendingSuccessAt: { type: Date },
    lastPendingJobsReturned: { type: Number },
    lastHttpAt: { type: Date },
    lastHttpRoute: { type: String },
    lastHttpStatus: { type: Number },
    lastHttpDurationMs: { type: Number },
    lastDbQueryDurationMs: { type: Number },
    lastStatusUpdateAt: { type: Date },
    lastIp: { type: String },
    lastUserAgent: { type: String },
    appVersion: { type: String },
    batteryLevel: { type: Number },
    isSmsPermissionGranted: { type: Boolean },
    isGatewayRunning: { type: Boolean },
    hourlyLimit: { type: Number },
    dailyLimit: { type: Number },
    smsDelaySeconds: { type: Number },
    requiresTopUp: { type: Boolean, default: false },
    topUpAlertDismissed: { type: Boolean, default: false },
    lastFailureAt: { type: Date },
    lastFailureReason: { type: String },
    lastFailureCode: { type: String },
    pausedAt: { type: Date },
    pauseReason: { type: String },
  },
  { timestamps: true }
)

SmsGatewayDeviceSchema.index({ isActive: 1 })
SmsGatewayDeviceSchema.index({ lastHeartbeatAt: 1 })
SmsGatewayDeviceSchema.index({ lastSeenAt: 1 })
SmsGatewayDeviceSchema.index({ lastHttpAt: 1 })

// SMS Fallback Job Model (phone gateway queue)
export interface ISmsFallbackJob {
  _id?: string
  userId: mongoose.Types.ObjectId
  originalSmsId: string
  retrySmsId?: string
  retryAttempted: boolean
  retryAttemptedAt?: Date
  retryProviderMessageId?: string
  retryStatus?: 'not_started' | 'sending' | 'sent' | 'delivered' | 'failed' | 'timeout'
  retrySentAt?: Date
  retryDeliveredAt?: Date
  retryFailedAt?: Date
  retryFailureReason?: string
  recipientName?: string
  recipientPhone: string
  normalizedPhone: string
  message: string
  originalStatus?: string
  originalProviderMessageId?: string
  originalSentAt?: Date
  originalDeliveredAt?: Date
  originalFailureReason?: string
  status:
    | 'waiting_retry'
    | 'retrying_provider'
    | 'retry_sent_waiting_delivery'
    | 'pending'
    | 'claimed'
    | 'sending'
    | 'delivered'
    | 'sent'
    | 'submission_unknown'
    | 'failed'
    | 'blocked'
    | 'cancelled'
  phoneStatus?:
    | 'pending'
    | 'sending'
    | 'sent'
    | 'delivered'
    | 'failed'
    | 'requires_topup'
    | 'cancelled'
  /** Canonical phone pipeline status (see canonical-status.ts). */
  canonicalStatus?: string
  source?: 'dashboard' | 'bulk' | 'api_key' | 'username_password' | 'external_client' | 'system' | 'test'
  authMethod?: 'api_key' | 'username_password' | 'session' | 'system'
  apiKeyId?: mongoose.Types.ObjectId
  apiKeyName?: string
  clientId?: mongoose.Types.ObjectId
  clientUsername?: string
  clientName?: string
  attempts: number
  maxAttempts?: number
  deviceId?: string
  deviceName?: string
  simLabel?: string
  localMessageId?: string
  lockedAt?: Date
  lockedBy?: string
  sendingAt?: Date
  /** Atomic claim fields */
  claimToken?: string
  attemptId?: string
  claimedByDeviceId?: string
  claimedAt?: Date
  claimExpiresAt?: Date
  assignedDeviceId?: string
  assignedSubscriptionId?: string
  submissionStartedAt?: Date | null
  serverRevision?: number
  phoneSentAt?: Date
  phoneDeliveredAt?: Date
  sentAt?: Date
  deliveredAt?: Date
  failedAt?: Date
  failureReason?: string
  failureCode?: string
  requiresTopUp?: boolean
  cancelReason?: string
  cancelledAt?: Date
  resetReason?: string
  isTest?: boolean
  createdAt: Date
  updatedAt: Date
}

const SmsFallbackJobSchema = new Schema<ISmsFallbackJob>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    originalSmsId: { type: String, required: true, unique: true },
    retrySmsId: { type: String },
    retryAttempted: { type: Boolean, default: false },
    retryAttemptedAt: { type: Date },
    retryProviderMessageId: { type: String },
    retryStatus: { type: String },
    retrySentAt: { type: Date },
    retryDeliveredAt: { type: Date },
    retryFailedAt: { type: Date },
    retryFailureReason: { type: String },
    recipientName: { type: String },
    recipientPhone: { type: String, required: true },
    normalizedPhone: { type: String, required: true },
    message: { type: String, required: true },
    originalStatus: { type: String },
    originalProviderMessageId: { type: String },
    originalSentAt: { type: Date },
    originalDeliveredAt: { type: Date },
    originalFailureReason: { type: String },
    status: {
      type: String,
      enum: [
        'waiting_retry',
        'retrying_provider',
        'retry_sent_waiting_delivery',
        'pending',
        'claimed',
        'sending',
        'delivered',
        'sent',
        'submission_unknown',
        'failed',
        'blocked',
        'cancelled',
      ],
      default: 'waiting_retry',
    },
    phoneStatus: {
      type: String,
      enum: ['pending', 'sending', 'sent', 'delivered', 'failed', 'requires_topup', 'cancelled'],
    },
    canonicalStatus: { type: String },
    source: {
      type: String,
      enum: ['dashboard', 'bulk', 'api_key', 'username_password', 'external_client', 'system', 'test'],
    },
    authMethod: {
      type: String,
      enum: ['api_key', 'username_password', 'session', 'system'],
    },
    apiKeyId: { type: Schema.Types.ObjectId, ref: 'ApiKey' },
    apiKeyName: { type: String },
    clientId: { type: Schema.Types.ObjectId, ref: 'User' },
    clientUsername: { type: String },
    clientName: { type: String },
    attempts: { type: Number, default: 0 },
    maxAttempts: { type: Number, default: 3 },
    deviceId: { type: String },
    deviceName: { type: String },
    simLabel: { type: String },
    localMessageId: { type: String },
    lockedAt: { type: Date },
    lockedBy: { type: String },
    sendingAt: { type: Date },
    claimToken: { type: String },
    attemptId: { type: String },
    claimedByDeviceId: { type: String },
    claimedAt: { type: Date },
    claimExpiresAt: { type: Date },
    assignedDeviceId: { type: String },
    assignedSubscriptionId: { type: String },
    submissionStartedAt: { type: Date },
    serverRevision: { type: Number, default: 0 },
    phoneSentAt: { type: Date },
    phoneDeliveredAt: { type: Date },
    sentAt: { type: Date },
    deliveredAt: { type: Date },
    failedAt: { type: Date },
    failureReason: { type: String },
    failureCode: { type: String },
    requiresTopUp: { type: Boolean, default: false },
    cancelReason: { type: String },
    cancelledAt: { type: Date },
    resetReason: { type: String },
    isTest: { type: Boolean, default: false },
  },
  { timestamps: true }
)

SmsFallbackJobSchema.index({ createdAt: -1 })
SmsFallbackJobSchema.index({ retryStatus: 1 })
// Pending claim: user + pending + oldest-first (covers userId+status prefix queries)
SmsFallbackJobSchema.index({ userId: 1, status: 1, createdAt: 1 })
SmsFallbackJobSchema.index({ userId: 1, status: 1, claimExpiresAt: 1 })
SmsFallbackJobSchema.index({ userId: 1, status: 1, sendingAt: 1 })
SmsFallbackJobSchema.index({ userId: 1, assignedDeviceId: 1, status: 1, createdAt: 1 })
SmsFallbackJobSchema.index({ userId: 1, claimedByDeviceId: 1, status: 1 })
SmsFallbackJobSchema.index({ claimToken: 1 }, { sparse: true })
SmsFallbackJobSchema.index({ attemptId: 1 }, { sparse: true })

// Export models
export const User: Model<IUser> = mongoose.models.User || mongoose.model<IUser>('User', UserSchema)
export const PaybillAccountReservation: Model<IPaybillAccountReservation> =
  mongoose.models.PaybillAccountReservation ||
  mongoose.model<IPaybillAccountReservation>('PaybillAccountReservation', PaybillAccountReservationSchema)
export const HostPinnacleAccount: Model<IHostPinnacleAccount> =
  mongoose.models.HostPinnacleAccount || mongoose.model<IHostPinnacleAccount>('HostPinnacleAccount', HostPinnacleAccountSchema)
export const SenderId: Model<ISenderId> = mongoose.models.SenderId || mongoose.model<ISenderId>('SenderId', SenderIdSchema)
export const UserSenderId: Model<IUserSenderId> =
  mongoose.models.UserSenderId || mongoose.model<IUserSenderId>('UserSenderId', UserSenderIdSchema)
export const SenderIdRequest: Model<ISenderIdRequest> =
  mongoose.models.SenderIdRequest ||
  mongoose.model<ISenderIdRequest>('SenderIdRequest', SenderIdRequestSchema)
export const SmsMessage: Model<ISmsMessage> =
  mongoose.models.SmsMessage || mongoose.model<ISmsMessage>('SmsMessage', SmsMessageSchema)
export const PricingRule: Model<IPricingRule> =
  mongoose.models.PricingRule || mongoose.model<IPricingRule>('PricingRule', PricingRuleSchema)
export const AuditLog: Model<IAuditLog> =
  mongoose.models.AuditLog || mongoose.model<IAuditLog>('AuditLog', AuditLogSchema)
export const UserWebhook: Model<IUserWebhook> =
  mongoose.models.UserWebhook || mongoose.model<IUserWebhook>('UserWebhook', UserWebhookSchema)
export const WebhookLog: Model<IWebhookLog> =
  mongoose.models.WebhookLog || mongoose.model<IWebhookLog>('WebhookLog', WebhookLogSchema)
export const SystemSettings: Model<ISystemSettings> =
  mongoose.models.SystemSettings || mongoose.model<ISystemSettings>('SystemSettings', SystemSettingsSchema)
export const ApiKey: Model<IApiKey> =
  mongoose.models.ApiKey || mongoose.model<IApiKey>('ApiKey', ApiKeySchema)
export const Transaction: Model<ITransaction> =
  mongoose.models.Transaction || mongoose.model<ITransaction>('Transaction', TransactionSchema)
export const PaymentMethod: Model<IPaymentMethod> =
  mongoose.models.PaymentMethod || mongoose.model<IPaymentMethod>('PaymentMethod', PaymentMethodSchema)
export const Invoice: Model<IInvoice> =
  mongoose.models.Invoice || mongoose.model<IInvoice>('Invoice', InvoiceSchema)
export const MpesaTransaction: Model<IMpesaTransaction> =
  mongoose.models.MpesaTransaction || mongoose.model<IMpesaTransaction>('MpesaTransaction', MpesaTransactionSchema)
export const PaymentGateway: Model<IPaymentGateway> =
  mongoose.models.PaymentGateway || mongoose.model<IPaymentGateway>('PaymentGateway', PaymentGatewaySchema)
export const MarketingPricing: Model<IMarketingPricing> =
  mongoose.models.MarketingPricing || mongoose.model<IMarketingPricing>('MarketingPricing', MarketingPricingSchema)
// Sender ID Pricing Model (for marketing pages)
export interface ISenderIdPricing {
  _id?: string
  registrationFee: number // One-time registration fee in KSh
  approvalTimeline: string // e.g., "3-5 business days"
  requiredDocuments: string[] // Array of required documents
  description: string // Description text
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

const SenderIdPricingSchema = new Schema<ISenderIdPricing>(
  {
    registrationFee: { type: Number, required: true, default: 5000 },
    approvalTimeline: { type: String, required: true, default: '3-5 business days after document submission' },
    requiredDocuments: {
      type: [String],
      required: true,
      default: [
        'Business registration certificate',
        'Company letterhead',
        'Authorized signatory ID',
      ],
    },
    description: {
      type: String,
      required: true,
      default: 'One-time setup fee for new Sender ID registration and approval processing. No annual renewal fees.',
    },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
)

// Ensure only one Sender ID pricing document exists (singleton)
SenderIdPricingSchema.index({}, { unique: true })

export const SenderIdAd: Model<ISenderIdAd> =
  mongoose.models.SenderIdAd || mongoose.model<ISenderIdAd>('SenderIdAd', SenderIdAdSchema)
export const SenderIdPricing: Model<ISenderIdPricing> =
  mongoose.models.SenderIdPricing || mongoose.model<ISenderIdPricing>('SenderIdPricing', SenderIdPricingSchema)
export const SmsGatewayDevice: Model<ISmsGatewayDevice> =
  mongoose.models.SmsGatewayDevice ||
  mongoose.model<ISmsGatewayDevice>('SmsGatewayDevice', SmsGatewayDeviceSchema)
export const SmsFallbackJob: Model<ISmsFallbackJob> =
  mongoose.models.SmsFallbackJob ||
  mongoose.model<ISmsFallbackJob>('SmsFallbackJob', SmsFallbackJobSchema)

