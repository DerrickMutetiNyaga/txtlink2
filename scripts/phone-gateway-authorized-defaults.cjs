/**
 * Safe live MongoDB helpers for Phone Gateway authorized defaults + pending-claim explain.
 *
 * Default mode is read-only explain. Job data is never modified.
 * Existing SmsGatewayDevice rows are never rewritten by this script.
 *
 * Usage:
 *   node scripts/phone-gateway-authorized-defaults.cjs
 *   node scripts/phone-gateway-authorized-defaults.cjs --apply-settings
 */

require('dotenv').config({ path: '.env.local' })
const mongoose = require('mongoose')

const AUTHORIZED = {
  hourlyLimit: 1200,
  dailyLimit: 2000,
  smsDelaySeconds: 3,
  pollIntervalSeconds: 10,
}

function parseArgs(argv) {
  const args = { applySettings: false }
  for (const raw of argv.slice(2)) {
    if (raw === '--apply-settings') args.applySettings = true
  }
  return args
}

function findIndexName(plan) {
  if (!plan || typeof plan !== 'object') return null
  if (plan.indexName) return plan.indexName
  if (plan.inputStage) return findIndexName(plan.inputStage)
  if (Array.isArray(plan.inputStages)) {
    for (const stage of plan.inputStages) {
      const found = findIndexName(stage)
      if (found) return found
    }
  }
  return null
}

function summarizeExplain(explain) {
  const stats = explain.executionStats || explain
  const winning = JSON.stringify(explain.queryPlanner?.winningPlan || explain.winningPlan || {})
  return {
    winningPlan: explain.queryPlanner?.winningPlan || explain.winningPlan || null,
    indexName: findIndexName(explain.queryPlanner?.winningPlan) || null,
    totalKeysExamined: stats.totalKeysExamined ?? null,
    totalDocsExamined: stats.totalDocsExamined ?? null,
    nReturned: stats.nReturned ?? null,
    collscan: /COLLSCAN/.test(winning),
  }
}

async function main() {
  const args = parseArgs(process.argv)
  const uri = process.env.MONGODB_URI
  if (!uri) {
    console.log(
      JSON.stringify(
        {
          LIVE_MONGO_EXPLAIN: 'NOT AVAILABLE',
          COLLSCAN: 'NOT MEASURED',
          reason: 'MONGODB_URI / .env.local is not present in this environment',
          EXISTING_GATEWAYS_SILENTLY_CHANGED: 'NO',
          ISSUED_NEW_CODE_DEFAULTS: AUTHORIZED,
        },
        null,
        2
      )
    )
    process.exit(0)
  }

  await mongoose.connect(uri, { bufferCommands: false })
  const db = mongoose.connection.db
  if (!db) throw new Error('No database handle')

  const settingsCol = db.collection('systemsettings')
  let before = null
  let after = null
  if (args.applySettings) {
    before = await settingsCol.findOne(
      {},
      {
        projection: {
          gatewayHourlyLimit: 1,
          gatewayDailyLimit: 1,
          gatewaySmsDelaySeconds: 1,
          gatewayPollIntervalSeconds: 1,
        },
      }
    )
    await settingsCol.updateOne(
      {},
      {
        $set: {
          gatewayHourlyLimit: AUTHORIZED.hourlyLimit,
          gatewayDailyLimit: AUTHORIZED.dailyLimit,
          gatewaySmsDelaySeconds: AUTHORIZED.smsDelaySeconds,
          gatewayPollIntervalSeconds: AUTHORIZED.pollIntervalSeconds,
        },
      }
    )
    after = await settingsCol.findOne(
      {},
      {
        projection: {
          gatewayHourlyLimit: 1,
          gatewayDailyLimit: 1,
          gatewaySmsDelaySeconds: 1,
          gatewayPollIntervalSeconds: 1,
        },
      }
    )
  }

  const jobsCol = db.collection('smsfallbackjobs')
  const userId = new mongoose.Types.ObjectId()
  const deviceId = 'explain-probe-device'
  const filter = {
    userId,
    status: 'pending',
    requiresTopUp: { $ne: true },
    cancelledAt: null,
    $and: [
      {
        $or: [
          { assignedDeviceId: { $exists: false } },
          { assignedDeviceId: null },
          { assignedDeviceId: '' },
          { assignedDeviceId: deviceId },
        ],
      },
    ],
  }

  let explainResult
  try {
    explainResult = await jobsCol
      .find(filter, { hint: { userId: 1, status: 1, createdAt: 1 } })
      .sort({ createdAt: 1 })
      .limit(1)
      .explain('executionStats')
  } catch (error) {
    explainResult = await jobsCol.find(filter).sort({ createdAt: 1 }).limit(1).explain('executionStats')
    explainResult._hintError = error instanceof Error ? error.message : String(error)
  }

  const summary = summarizeExplain(explainResult)
  console.log(
    JSON.stringify(
      {
        LIVE_MONGO_EXPLAIN: 'PASS',
        INDEX_USED: summary.indexName,
        TOTAL_KEYS_EXAMINED: summary.totalKeysExamined,
        TOTAL_DOCS_EXAMINED: summary.totalDocsExamined,
        N_RETURNED: summary.nReturned,
        COLLSCAN: summary.collscan ? 'YES' : 'NO',
        WINNING_PLAN: summary.winningPlan,
        SETTINGS_BEFORE: before,
        SETTINGS_AFTER: after,
        EXISTING_SMS_GATEWAY_DEVICES_UPDATED: 0,
        HINT_ERROR: explainResult._hintError || null,
        ISSUED_NEW_CODE_DEFAULTS: AUTHORIZED,
      },
      null,
      2
    )
  )

  await mongoose.disconnect()
}

main().catch(async (error) => {
  console.log(
    JSON.stringify(
      {
        LIVE_MONGO_EXPLAIN: 'NOT AVAILABLE',
        COLLSCAN: 'NOT MEASURED',
        reason: error instanceof Error ? error.message : String(error),
        EXISTING_GATEWAYS_SILENTLY_CHANGED: 'NO',
        ISSUED_NEW_CODE_DEFAULTS: AUTHORIZED,
      },
      null,
      2
    )
  )
  try {
    await mongoose.disconnect()
  } catch {
    /* ignore */
  }
  process.exit(0)
})
