import { getHeapStatistics } from "node:v8"

import "./src/observability/register.js"
import { defineConfig } from "@openworkflow/cli"

import { deleteExpiredAuditEvents } from "./src/auth/audit-events.js"
import { initDb } from "./src/db/client.js"
import { startCrmIntakeSender } from "./src/domain/crm-intake.js"
import { writeModelCosts } from "./src/domain/model-cost-writer.js"
import { startNitroBroker } from "./src/domain/workspaces/nitro-runtime.js"
import { refuseVercelSandboxRows } from "./src/domain/workspaces/sandbox-provider.js"
import {
  checkKnowledgePlaneModelSettings,
  checkModelSettings,
} from "./src/knowledge-plane/model-settings.js"
import { createLogger, flushEvlog, log } from "./src/observability/logger.js"
import { shutdownOtel } from "./src/observability/otel.js"
import { parseOpenWorkflowConcurrency } from "./src/openworkflow/codesearchCapacity.js"
import { stopGuardedStepAttempts } from "./src/openworkflow/crash-loop.js"
import { memoryPressureCheck } from "./src/openworkflow/memory-pressure.js"
import { startQueueDepthReports } from "./src/openworkflow/queue-depth.js"
import { connectOpenWorkflowBackend } from "./src/openworkflow/storable-backend.js"
import { wakeParkedParents } from "./src/openworkflow/wake-parked-parents.js"
import { workerMemoryBytes } from "./src/openworkflow/worker-heap.js"
import { scheduleCodesearchCheckoutGc } from "./src/openworkflow/workflows/codesearch-checkout-gc.js"
import { scheduleSweepsForOrgsNeedingIt } from "./src/openworkflow/workflows/conversation-sandbox-sweep.js"
import { scheduleDailySourcesSync } from "./src/openworkflow/workflows/workspace-sources-daily-sync.js"
import { scheduleWorkspaceTipChecks } from "./src/openworkflow/workflows/workspace-tip-check-schedule.js"
import { scheduleUpgradeScansForAllOrgs } from "./src/openworkflow/workflows/workspace-upgrade-scan.js"

const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) throw new Error("DATABASE_URL is required for the worker")
initDb(databaseUrl)
// Before the worker schedules or runs a job: the config throws, so the CLI
// does not start the worker.
await refuseVercelSandboxRows()
// Nitro: the pool of agent tasks and its sweep (ADR-082). A failed start
// logs an error and tries again each minute.
void startNitroBroker()
// The plane serves each org. Model settings that cannot reach OpenRouter
// (planeModelsReachable) log one error here.
checkKnowledgePlaneModelSettings()
// A model setting with no default for the chosen provider logs its name.
checkModelSettings()
// Queue depth for the dashboard (OTel). A hosted deployment sets
// DEPLOYMENT_ENVIRONMENT and also gets the CloudWatch EMF line that its
// worker autoscaling reads; self-host leaves it unset.
startQueueDepthReports(
  process.env.DEPLOYMENT_ENVIRONMENT?.trim()
    ? (line) => void process.stdout.write(line)
    : undefined,
)
// Restart sandbox sweep chains that a failed schedule or crash left behind,
// and sweep dormant orgs (on Docker each sweep also prunes the host).
void scheduleSweepsForOrgsNeedingIt().catch((error: unknown) =>
  log.error({
    step: "conversation-sandbox-sweep-backstop",
    message: `Startup sandbox sweep failed: ${String(error)}`,
  }),
)
// Start the daily Workspace sources sync chain. The key is per day, so a
// restart on the same day queues nothing new.
void scheduleDailySourcesSync(new Date()).catch((error: unknown) =>
  log.error({
    step: "workspace-sources-daily-sync-start",
    message: `Scheduling the daily sources sync failed: ${String(error)}`,
  }),
)
// Start the hourly chain that deletes old codesearch checkouts. The key is
// per hour, so a restart in the same hour queues nothing new. The first run
// after a deploy collects every repository at once.
void scheduleCodesearchCheckoutGc(new Date()).catch((error: unknown) =>
  log.error({
    step: "codesearch-checkout-gc-start",
    message: `Scheduling the checkout collection failed: ${String(error)}`,
  }),
)
// Find the pending Workspace upgrades of each org after a deploy (ADR-053).
// The key is per org and release, so a restart on the same day queues no
// second scan. The scans only record the upgrades; each one waits for an
// owner or admin.
void scheduleUpgradeScansForAllOrgs().catch((error: unknown) =>
  log.error({
    step: "workspace-upgrade-scan-backstop",
    message: `Scheduling the upgrade scans failed: ${String(error)}`,
  }),
)
// A worker that stops between the end of a child run and the wake of its
// parent leaves the parent asleep. Wake such parents at start and every
// 5 minutes, because the old worker can stop after this one started.
const wakeParents = () =>
  void wakeParkedParents()
    .then((ids) => {
      if (ids.length)
        log.warn({
          step: "openworkflow.wake-parked-parents",
          message: `Woke ${ids.length} parent runs whose child run had ended`,
          runIds: ids.join(","),
        })
    })
    .catch((error: unknown) =>
      log.error({
        step: "openworkflow.wake-parked-parents",
        message: `Waking the parked parent runs failed: ${String(error)}`,
      }),
    )
// Start the hourly chain that queues the tip check of each org with a
// Workspace (ADR-046), at start and every 5 minutes, so a lost run of the
// chain stops it for 5 minutes at most. The key is per hour, so a second
// call in the same hour queues nothing new.
const armTipChecks = () =>
  void scheduleWorkspaceTipChecks(new Date()).catch((error: unknown) =>
    log.error({
      step: "workspace-tip-check-schedule-start",
      message: `Scheduling the hourly tip checks failed: ${String(error)}`,
    }),
  )
wakeParents()
armTipChecks()
// Send the sign-ups of the CRM outbox each minute (CTX-1630). Only hosted
// production has the setting; elsewhere this starts nothing.
startCrmIntakeSender()
// The model cost of each organization, once a minute (CTX-2153).
setInterval(() => void writeModelCosts(), 60_000).unref()
// Delete the audit events that are older than the retention period (ADR-084),
// at start and once an hour.
void deleteExpiredAuditEvents()
setInterval(() => void deleteExpiredAuditEvents(), 60 * 60_000).unref()
// Name the running step in the logs when memory nears its limit (CTX-1615).
// A step can fill the memory in seconds, so check each second.
setInterval(memoryPressureCheck(workerMemoryBytes()), 1000).unref()
setInterval(() => {
  wakeParents()
  armTipChecks()
}, 5 * 60_000).unref()

/**
 * On SIGTERM or SIGINT, mark the guarded step attempts of this process
 * `failed`, so the crash-loop guard does not count the stop as a crash, then
 * flush the logs and traces and stop at once. From the mark on, a guarded
 * step does not end, and a guarded step that starts marks itself `failed`
 * and does not run; the next worker runs these steps again. The process does
 * not wait for the other active runs: a new step could start in that time.
 */
let shuttingDown = false
async function stopWorker() {
  if (shuttingDown) return
  shuttingDown = true
  await stopGuardedStepAttempts().catch((error: unknown) => {
    log.error({
      step: "openworkflow.step-attempts-stopped",
      message: `Marking the step attempts of the stopped worker failed: ${String(error)}`,
    })
  })
  await Promise.all([
    writeModelCosts().then(flushEvlog),
    flushEvlog(),
    shutdownOtel(),
  ])
    .catch(() => {})
    .finally(() => process.exit(0))
}

process.on("SIGINT", () => {
  void stopWorker()
})
process.on("SIGTERM", () => {
  void stopWorker()
})

const workerConcurrency = parseOpenWorkflowConcurrency(
  process.env.OPENWORKFLOW_CONCURRENCY,
)

const bootstrapLog = createLogger({
  component: "openworkflow-worker",
  step: "openworkflow.config-loaded",
  pid: process.pid,
  cwd: process.cwd(),
  nodeEnv: process.env.NODE_ENV,
  concurrency: workerConcurrency,
  heapLimitMib: Math.round(getHeapStatistics().heap_size_limit / 1024 / 1024),
  nodeOptions: process.env.NODE_OPTIONS,
})
bootstrapLog.info("openworkflow worker config loaded")
bootstrapLog.emit()

export default defineConfig({
  backend: await connectOpenWorkflowBackend(databaseUrl),
  dirs: ["./src/openworkflow/workflows"],
  // CLI imports every *.ts under dirs; skip Vitest files (dev-only deps).
  ignorePatterns: ["**/*.test.*", "**/*.spec.*"],
  worker: {
    concurrency: workerConcurrency,
  },
})
