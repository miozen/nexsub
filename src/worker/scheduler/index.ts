import { checkDatabaseWriteGate } from "../db/installation";
import { resolveRuntimeConfig, type WorkerBindings } from "../env";
import { runScheduledCycle, type ScheduledCycleResult } from "./runner";

export interface ScheduledCheckSummary {
  cron: string;
  scheduledTime: string;
  dbStatus: string;
  schemaStatus: string;
  writable: boolean;
  cycle?: ScheduledCycleResult;
}

/**
 * Unified Cron entrypoint (S04):
 * Runs bounded billing, auto-inferred renewals, reminders, Outbox dispatch,
 * and 30-day short-lived cleanup while preserving zero side effects on
 * maintenance / uninitialized / incompatible / automation-paused states.
 */
export async function handleScheduled(
  controller: ScheduledController,
  env: WorkerBindings,
  _ctx: ExecutionContext,
): Promise<ScheduledCheckSummary> {
  const runtime = resolveRuntimeConfig(env);
  const gate = await checkDatabaseWriteGate(
    env.DB,
    runtime.expectedSchemaVersion,
  );

  const cycle = await runScheduledCycle({
    db: env.DB,
    env,
    runKind: "cron",
    now: new Date(controller.scheduledTime || Date.now()),
  });

  const summary: ScheduledCheckSummary = {
    cron: controller.cron,
    scheduledTime: new Date(controller.scheduledTime).toISOString(),
    dbStatus: gate.dbStatus,
    schemaStatus: gate.compatibility.status,
    writable: gate.compatibility.writable,
    cycle,
  };

  console.info("[nexsub:scheduler:cycle]", JSON.stringify(summary));
  return summary;
}
