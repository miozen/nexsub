import { checkDatabaseWriteGate } from "../db/installation";
import { resolveRuntimeConfig, type WorkerBindings } from "../env";

export interface ScheduledCheckSummary {
  cron: string;
  scheduledTime: string;
  dbStatus: string;
  schemaStatus: string;
  writable: boolean;
}

/**
 * Unified Cron entrypoint for S01.1.
 * Strictly read-only: performs only non-sensitive status verification and
 * generates zero bills, payments, or Telegram notifications.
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

  const summary: ScheduledCheckSummary = {
    cron: controller.cron,
    scheduledTime: new Date(controller.scheduledTime).toISOString(),
    dbStatus: gate.dbStatus,
    schemaStatus: gate.compatibility.status,
    writable: gate.compatibility.writable,
  };

  console.info("[nexsub:scheduler:noop]", JSON.stringify(summary));
  return summary;
}
