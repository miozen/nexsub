import { addDays, parseIsoDate } from "../../domain/cycles/calendar";
import {
  evaluateLocalNotifyWindow,
  sanitizeBotErrorMessage,
} from "../../domain/notifications/reminders";
import { escapeTgHtml, formatMinorAmount } from "../../domain/notifications/templates";
import { computeAccountForecastFromDb, listAccounts } from "../db/accounts";
import { isOwnerInitialized } from "../db/auth";
import { sendEncryptedBackupToAdminDm } from "../db/backup";
import { issueDueBills } from "../db/bills";
import { checkDatabaseWriteGate, fenceBusinessWrites } from "../db/installation";
import { readPreferences } from "../db/settings";
import { readAccountConsumptionCost } from "../db/weightedRates";
import { recordBillPayment } from "../db/settlements";
import {
  acquireJobLease,
  readNotificationRules,
  readTelegramConfig,
  releaseJobLease,
  resolveTelegramCredentials,
} from "../db/telegram";
import { resolveRuntimeConfig, type WorkerBindings } from "../env";
import type { TelegramTransport } from "../telegram/client";
import { resolveNexBotGatewayRuntimeConfig } from "../telegram/nexbotGateway";
import { processOutboxQueue } from "./outbox";

export interface ScheduledCycleResult {
  jobRunId: string | null;
  status:
    | "succeeded"
    | "partial_failed"
    | "failed"
    | "skipped_uninitialized"
    | "skipped_maintenance"
    | "skipped_paused"
    | "skipped_lease";
  generatedBills: number;
  inferredPayments: number;
  scheduledReminders: number;
  outboxSent: number;
  outboxRetried: number;
  outboxDead: number;
  outboxUnknown: number;
}

function diffCalendarDays(fromIsoDate: string, toIsoDate: string): number {
  const from = parseIsoDate(fromIsoDate);
  const to = parseIsoDate(toIsoDate);
  const fromUtc = Date.UTC(from.year, from.month - 1, from.day);
  const toUtc = Date.UTC(to.year, to.month - 1, to.day);
  return Math.round((toUtc - fromUtc) / 86_400_000);
}

export async function claimAndEnqueueReminder(params: {
  db: D1Database;
  dispatchKey: string;
  ruleKind: string;
  entityId: string;
  localDate: string;
  eventType: string;
  targetType: string;
  targetId: string;
  payload: unknown;
  nowIso: string;
}): Promise<boolean> {
  const outboxId = `obx_${crypto.randomUUID().slice(0, 8)}`;
  const results = await params.db.batch([
    params.db
      .prepare(
        `INSERT INTO outbox_events (
           id, event_key, event_type, target_type, target_id, payload_json,
           status, attempts, next_attempt_at, lease_until, last_error, created_at, updated_at
         )
         SELECT ?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, NULL, ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM reminder_dispatches WHERE dispatch_key = ?
         )
         ON CONFLICT(event_key) DO NOTHING`,
      )
      .bind(
        outboxId,
        params.dispatchKey,
        params.eventType,
        params.targetType,
        params.targetId,
        JSON.stringify(params.payload),
        params.nowIso,
        params.nowIso,
        params.nowIso,
        params.dispatchKey,
      ),
    params.db
      .prepare(
        `INSERT INTO reminder_dispatches (dispatch_key, rule_kind, entity_id, local_date, outbox_event_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(dispatch_key) DO NOTHING`,
      )
      .bind(
        params.dispatchKey,
        params.ruleKind,
        params.entityId,
        params.localDate,
        outboxId,
        params.nowIso,
      ),
  ]);

  return (results[0]?.meta?.changes ?? 0) > 0 && (results[1]?.meta?.changes ?? 0) > 0;
}

export async function runScheduledCycle(params: {
  db: D1Database | undefined;
  env: WorkerBindings;
  runKind: "cron" | "manual_cron" | "manual_outbox";
  asOfDate?: string;
  now?: Date;
  forceReminders?: boolean;
  transport?: TelegramTransport;
}): Promise<ScheduledCycleResult> {
  const runtime = resolveRuntimeConfig(params.env);
  const gate = await checkDatabaseWriteGate(
    params.db,
    runtime.expectedSchemaVersion,
  );

  if (!params.db || !gate.compatibility.writable || !gate.installation) {
    return {
      jobRunId: null,
      status: "skipped_maintenance",
      generatedBills: 0,
      inferredPayments: 0,
      scheduledReminders: 0,
      outboxSent: 0,
      outboxRetried: 0,
      outboxDead: 0,
      outboxUnknown: 0,
    };
  }

  const db = fenceBusinessWrites(params.db, gate.installation.runtimeEpoch);
  const initialized = await isOwnerInitialized(db);
  if (!initialized) {
    return {
      jobRunId: null,
      status: "skipped_uninitialized",
      generatedBills: 0,
      inferredPayments: 0,
      scheduledReminders: 0,
      outboxSent: 0,
      outboxRetried: 0,
      outboxDead: 0,
      outboxUnknown: 0,
    };
  }

  const now = params.now ?? new Date();
  const nowIso = now.toISOString();
  const jobRunId = `job_${crypto.randomUUID().slice(0, 8)}`;

  if (gate.installation.automationPaused && params.runKind === "cron") {
    await db
      .prepare(
        `INSERT INTO job_runs (id, run_kind, status, started_at, finished_at, error_summary)
         VALUES (?, ?, 'skipped_paused', ?, ?, '自动化已暂停')`,
      )
      .bind(jobRunId, params.runKind, nowIso, nowIso)
      .run();

    return {
      jobRunId,
      status: "skipped_paused",
      generatedBills: 0,
      inferredPayments: 0,
      scheduledReminders: 0,
      outboxSent: 0,
      outboxRetried: 0,
      outboxDead: 0,
      outboxUnknown: 0,
    };
  }

  const holderId = `cron_${crypto.randomUUID().slice(0, 8)}`;
  const leased = await acquireJobLease({
    db,
    leaseKey: "cron_main",
    holderId,
    ttlSeconds: 240,
  });
  if (!leased) {
    await db
      .prepare(
        `INSERT INTO job_runs (id, run_kind, status, started_at, finished_at, error_summary)
         VALUES (?, ?, 'skipped_lease', ?, ?, '已有调度任务在运行中')`,
      )
      .bind(jobRunId, params.runKind, nowIso, nowIso)
      .run();

    return {
      jobRunId,
      status: "skipped_lease",
      generatedBills: 0,
      inferredPayments: 0,
      scheduledReminders: 0,
      outboxSent: 0,
      outboxRetried: 0,
      outboxDead: 0,
      outboxUnknown: 0,
    };
  }

  await db
    .prepare(
      `INSERT INTO job_runs (id, run_kind, status, started_at)
       VALUES (?, ?, 'running', ?)`,
    )
    .bind(jobRunId, params.runKind, nowIso)
    .run();

  let generatedBills = 0;
  let inferredPayments = 0;
  let scheduledReminders = 0;
  let outboxSent = 0;
  let outboxRetried = 0;
  let outboxDead = 0;
  let outboxUnknown = 0;
  let finalStatus: ScheduledCycleResult["status"] = "succeeded";
  let errorSummary = "";
  let resolvedBotTokenForSanitize: string | null = params.env.TELEGRAM_BOT_TOKEN ?? null;

  try {
    const prefs = await readPreferences(db);
    const rules = await readNotificationRules(db);
    const tgConfig = await readTelegramConfig(db, params.env);
    const gwCfg = await resolveNexBotGatewayRuntimeConfig(db, params.env);
    const isNexBotMode = gwCfg.mode === "nexbot";
    const nexBotReady = Boolean(
      isNexBotMode &&
        (params.env.NEXBOT_SERVICE || gwCfg.apiBaseUrl) &&
        gwCfg.apiToken &&
        gwCfg.adminRouteKey,
    );
    const canNotifyAdmin = isNexBotMode ? nexBotReady : tgConfig.adminBound;
    const notifyEval = evaluateLocalNotifyWindow(
      prefs.timezone,
      prefs.defaultDailyNotifyTime,
      now,
    );
    const localToday = params.asOfDate ?? notifyEval.localDate;

    if (params.runKind !== "manual_outbox") {
      // Phase 1: Business billing ALWAYS runs even if notification rules are disabled (D162, AC-10)
      const issued = await issueDueBills({
        db,
        asOfDate: localToday,
        maxPeriodsPerSchedule: 12,
        requestId: jobRunId,
      });
      generatedBills = issued.generatedPayableCount + issued.generatedReceivableCount;

      // Auto-renew inferred payments for due payables with auto_renew = 1 (D75, D219)
      if (rules.autoInferredEnabled) {
        const autoRows = await db
          .prepare(
            `SELECT b.id AS bill_id, b.remaining_minor, s.default_account_id, pa.currency_code
             FROM bills b
             INNER JOIN subscriptions s ON b.subject_type = 'subscription' AND s.id = b.subject_id
             INNER JOIN payment_accounts pa ON pa.id = s.default_account_id
             WHERE b.direction = 'payable'
               AND b.status = 'pending'
               AND b.remaining_minor > 0
               AND b.net_settled_minor = 0
               AND b.due_date <= ?
               AND s.auto_renew = 1
               AND s.status = 'active'
               AND pa.is_active = 1 AND pa.balance_enabled = 1 AND pa.account_kind <> 'gift_card'
               AND pa.currency_code = b.currency_code
               AND (SELECT COALESCE(SUM(signed_minor), 0) FROM account_ledger WHERE account_id = pa.id) >= b.remaining_minor
               AND s.billing_mode = 'recurring'
             LIMIT 25`,
          )
          .bind(localToday)
          .all<{
            bill_id: string;
            remaining_minor: number;
            default_account_id: string;
            currency_code: string;
          }>();

        for (const row of autoRows.results) {
          if (row.currency_code !== "CNY" && await readAccountConsumptionCost(db, row.default_account_id, row.remaining_minor) === null) continue;
          const inf = await recordBillPayment({
            db,
            billId: row.bill_id,
            billMinor: row.remaining_minor,
            source: "inferred",
            accountId: row.default_account_id,
            note: "自动续费到期推定扣款",
            commandKey: `auto_inferred:${row.bill_id}`,
            requestId: jobRunId,
          });
          if (inf.ok && !inf.replayed) {
            inferredPayments += 1;
          } else if (!inf.ok) {
            finalStatus = "partial_failed";
            errorSummary = "部分自动付款推定失败，请检查待结算账单。";
          }
        }
      }

      // Enqueue initial car bill batches for fresh (non-stale-catchup) open batches
      // only after each batch's local notify time (default 09:00) or explicit forceReminders (D156, D161, D163, D221, D303, AC-M07)
      if (rules.globalEnabled && rules.carBillEnabled) {
        const minBatchDueForInitial = addDays(localToday, -1);
        const freshBatches = await db
          .prepare(
            `SELECT bb.id, bb.due_date, bb.timezone_snapshot, bb.notify_time_snapshot
             FROM bill_batches bb
             INNER JOIN car_notification_configs cnc ON cnc.car_id = bb.car_id
             WHERE bb.status = 'open'
               AND bb.due_date >= ?
               AND cnc.notify_enabled = 1
               AND cnc.target_id IS NOT NULL
               AND NOT EXISTS (
                 SELECT 1 FROM telegram_message_bindings tmb
                 WHERE tmb.bill_batch_id = bb.id
               )
             LIMIT 20`,
          )
          .bind(minBatchDueForInitial)
          .all<{
            id: string;
            due_date: string;
            timezone_snapshot: string | null;
            notify_time_snapshot: string | null;
          }>();

        for (const batch of freshBatches.results) {
          if (!params.forceReminders) {
            const batchWindow = evaluateLocalNotifyWindow(
              batch.timezone_snapshot || prefs.timezone,
              batch.notify_time_snapshot || prefs.defaultDailyNotifyTime,
              now,
            );
            if (!batchWindow.windowReached) {
              continue;
            }
          }
          const dispatchKey = `batch_init:${batch.id}`;
          const enqueued = await claimAndEnqueueReminder({
            db,
            dispatchKey,
            ruleKind: "car_bill_initial",
            entityId: batch.id,
            localDate: localToday,
            eventType: "bill_batch.issued",
            targetType: "bill_batch",
            targetId: batch.id,
            payload: { batchId: batch.id },
            nowIso,
          });
          if (enqueued) {
            scheduledReminders += 1;
          }
        }
      }

      // Phase 2: Scheduled daily/overdue reminders (only after local 09:00 or explicit forceReminders)
      if (rules.globalEnabled && (notifyEval.windowReached || params.forceReminders)) {
        const todoHighlights: string[] = [];

        // 2a) Platform renewal reminders (D154, D293: skip if bound tracked account covers 7-day outflow)
        if (rules.renewalEnabled) {
          const allAccounts = await listAccounts(db);
          const accountById = new Map(allAccounts.map((a) => [a.id, a]));
          const forecast7dCache = new Map<string, { shortfallMinor: number; accountName: string }>();

          const pendingPayables = await db
            .prepare(
              `SELECT b.id, b.title_snapshot, b.due_date, b.remaining_minor, b.currency_code,
                      COALESCE(rc.minor_units, 2) AS minor_units,
                      COALESCE(s.renewal_remind_days_override, ?) AS remind_days,
                      s.default_account_id
               FROM bills b
               INNER JOIN subscriptions s ON b.subject_type = 'subscription' AND s.id = b.subject_id
               LEFT JOIN reference_currencies rc ON rc.code = b.currency_code
               WHERE b.direction = 'payable'
                 AND b.status = 'pending'
                 AND b.remaining_minor > 0
                 AND s.billing_mode <> 'free'
                 AND b.due_date >= ?
               LIMIT 30`,
            )
            .bind(prefs.defaultRenewalRemindDays, localToday)
            .all<{
              id: string;
              title_snapshot: string;
              due_date: string;
              remaining_minor: number;
              currency_code: string;
              minor_units: number;
              remind_days: number;
              default_account_id: string | null;
            }>();

          for (const p of pendingPayables.results) {
            const triggerFrom = addDays(p.due_date, -p.remind_days);
            if (localToday >= triggerFrom && p.due_date >= localToday) {
              let shortfallLine = "";
              if (p.default_account_id) {
                const acct = accountById.get(p.default_account_id);
                if (acct && acct.balanceEnabled && acct.currencyCode === p.currency_code) {
                  let cached = forecast7dCache.get(acct.id);
                  if (!cached) {
                    const fc7 = await computeAccountForecastFromDb({
                      db,
                      accountId: acct.id,
                      windowDays: 7,
                      asOfDate: localToday,
                    });
                    cached = {
                      shortfallMinor: fc7?.suggestedTopUpMinor ?? 0,
                      accountName: acct.name,
                    };
                    forecast7dCache.set(acct.id, cached);
                  }
                  if (cached.shortfallMinor <= 0) {
                    continue;
                  }
                  shortfallLine = `\n⚠️ 账户「${escapeTgHtml(cached.accountName)}」7 天内余额不足，建议补充：<b>${escapeTgHtml(formatMinorAmount(cached.shortfallMinor, p.currency_code, p.minor_units))}</b>`;
                }
              }

              todoHighlights.push(
                `• 续费待办：${p.title_snapshot}（截止 ${p.due_date}，${formatMinorAmount(p.remaining_minor, p.currency_code, p.minor_units)}）`,
              );
              if (canNotifyAdmin) {
                const dKey = `renewal:${p.id}:${p.due_date}`;
                const enqueued = await claimAndEnqueueReminder({
                  db,
                  dispatchKey: dKey,
                  ruleKind: "renewal",
                  entityId: p.id,
                  localDate: localToday,
                  eventType: "admin.reminder",
                  targetType: "admin",
                  targetId: p.id,
                  payload: {
                    text: `📅 <b>平台续费提醒</b>\n订阅账单：${escapeTgHtml(p.title_snapshot)}\n待付金额：<b>${escapeTgHtml(formatMinorAmount(p.remaining_minor, p.currency_code, p.minor_units))}</b>\n到期日：<code>${escapeTgHtml(p.due_date)}</code>${shortfallLine}`,
                  },
                  nowIso,
                });
                if (enqueued) {
                  scheduledReminders += 1;
                }
              }
            }
          }
        }

        // 2b) Account low-balance shortfall reminders merged per account (D155)
        if (rules.lowBalanceEnabled) {
          const accts = await listAccounts(db);
          for (const acct of accts) {
            if (!acct.isActive || !acct.balanceEnabled) continue;
            const forecast = await computeAccountForecastFromDb({
              db,
              accountId: acct.id,
              windowDays: prefs.defaultForecastDays,
              asOfDate: localToday,
            });
            if (!forecast || !forecast.firstShortfallDate || forecast.suggestedTopUpMinor <= 0) {
              continue;
            }
            const remindDays =
              acct.lowBalanceRemindDaysOverride ?? prefs.defaultLowBalanceRemindDays;
            const triggerFrom = addDays(forecast.firstShortfallDate, -remindDays);
            if (localToday >= triggerFrom) {
              todoHighlights.push(
                `• 余额预警：${acct.name} 预计 ${forecast.firstShortfallDate} 缺口（建议充值 ${formatMinorAmount(forecast.suggestedTopUpMinor, acct.currencyCode)}）`,
              );
              if (canNotifyAdmin) {
                const dKey = `low_bal:${acct.id}:${localToday}`;
                const enqueued = await claimAndEnqueueReminder({
                  db,
                  dispatchKey: dKey,
                  ruleKind: "low_balance",
                  entityId: acct.id,
                  localDate: localToday,
                  eventType: "admin.reminder",
                  targetType: "admin",
                  targetId: acct.id,
                  payload: {
                    text: `💰 <b>账户余额不足预警</b>\n账户：<b>${escapeTgHtml(acct.name)}</b>\n预计首次缺口日：<code>${escapeTgHtml(forecast.firstShortfallDate)}</code>\n建议补充：<b>${escapeTgHtml(formatMinorAmount(forecast.suggestedTopUpMinor, acct.currencyCode))}</b>`,
                  },
                  nowIso,
                });
                if (enqueued) {
                  scheduledReminders += 1;
                }
              }
            }
          }
        }

        // 2c) Car overdue reminders: overdue days > 0 and divisible by N (D305)
        if (rules.overdueReminderEnabled) {
          const intervalDays = Math.min(
            30,
            Math.max(1, Math.trunc(rules.overdueReminderIntervalDays || 3)),
          );
          const openBatches = await db
            .prepare(
              `SELECT bb.id, bb.due_date
               FROM bill_batches bb
               INNER JOIN car_notification_configs cnc ON cnc.car_id = bb.car_id
               WHERE bb.status = 'open'
                 AND cnc.notify_enabled = 1
                 AND cnc.target_id IS NOT NULL
                 AND EXISTS (
                   SELECT 1 FROM bills b
                   WHERE b.batch_id = bb.id
                     AND b.status = 'pending'
                     AND b.remaining_minor > 0
                     AND b.leave_conflict = 0
                     AND NOT EXISTS (SELECT 1 FROM payment_claims pc WHERE pc.bill_id = b.id AND pc.status = 'pending')
                 )
               LIMIT 30`,
            )
            .all<{ id: string; due_date: string }>();

          for (const batch of openBatches.results) {
            const overdueDays = diffCalendarDays(batch.due_date, localToday);
            if (overdueDays <= 0 || overdueDays % intervalDays !== 0) continue;

            const dKey = `car_rem:od_${overdueDays}:${batch.id}`;
            const enqueued = await claimAndEnqueueReminder({
              db,
              dispatchKey: dKey,
              ruleKind: "car_reminder",
              entityId: batch.id,
              localDate: localToday,
              eventType: "car_batch.reminder",
              targetType: "bill_batch",
              targetId: batch.id,
              payload: {
                batchId: batch.id,
                reasonLabel: `逾期第 ${overdueDays} 天付款提醒`,
              },
              nowIso,
            });
            if (enqueued) {
              scheduledReminders += 1;
            }
          }
        }

        // 2d) D280: Scheduled leave platform-removal reminders have been retired (leave completes immediately without secondary removal todo).

        // 2e) Optional daily digest (D161: default send only when todos exist)
        if (rules.dailyDigestEnabled && canNotifyAdmin) {
          if (!rules.dailyDigestOnlyWhenTodos || todoHighlights.length > 0) {
            const dKey = `digest:${localToday}`;
            const body =
              todoHighlights.length > 0
                ? `📋 <b>NexSub 每日待办摘要 (${escapeTgHtml(localToday)})</b>\n${todoHighlights.slice(0, 15).map(escapeTgHtml).join("\n")}`
                : `📋 <b>NexSub 每日摘要 (${escapeTgHtml(localToday)})</b>\n今日暂无紧急待办。`;
            const enqueued = await claimAndEnqueueReminder({
              db,
              dispatchKey: dKey,
              ruleKind: "daily_digest",
              entityId: "1",
              localDate: localToday,
              eventType: "admin.digest",
              targetType: "admin",
              targetId: "1",
              payload: { text: body },
              nowIso,
            });
            if (enqueued) {
              scheduledReminders += 1;
            }
          }
        }
      }
    }

    // Phase 3: Dispatch Outbox (bounded batch to stay well within Workers Free subrequest & lease budgets)
    const dispatchRes = await processOutboxQueue({
      db,
      env: params.env,
      runtimeEpoch: gate.installation.runtimeEpoch,
      transport: params.transport,
      limit: 10,
      now,
    });
    outboxSent = dispatchRes.sent;
    outboxRetried = dispatchRes.retried;
    outboxDead = dispatchRes.dead;
    outboxUnknown = dispatchRes.unknown;

    if (outboxDead > 0 || outboxUnknown > 0) {
      finalStatus = "partial_failed";
      errorSummary = `Outbox 存在 ${outboxDead} 条死信与 ${outboxUnknown} 条结果未知待核对。`;
    }

    // Phase 3.5: Lowest-priority optional backup to Admin DM (D207, D230, D294)
    const tgCreds = isNexBotMode ? { botToken: null } : await resolveTelegramCredentials(db, params.env);
    if (tgCreds.botToken) {
      resolvedBotTokenForSanitize = tgCreds.botToken;
    }
    const canSendBackup = isNexBotMode ? nexBotReady : Boolean(tgCreds.botToken);
    if (params.runKind !== "manual_outbox" && canSendBackup) {
      const bSched = await db
        .prepare(
          `SELECT auto_backup_enabled, frequency, last_sent_at
           FROM backup_schedule_config WHERE id = 1 LIMIT 1`,
        )
        .first<{
          auto_backup_enabled: number;
          frequency: "weekly" | "daily";
          last_sent_at: string | null;
        }>();

      if (bSched && bSched.auto_backup_enabled === 1) {
        const minIntervalMs =
          bSched.frequency === "daily" ? 23 * 3600 * 1000 : 6.9 * 24 * 3600 * 1000;
        const lastMs = bSched.last_sent_at ? Date.parse(bSched.last_sent_at) : 0;
        if (!lastMs || now.getTime() - lastMs >= minIntervalMs) {
          await sendEncryptedBackupToAdminDm({
            db,
            env: params.env,
            backupKind: "auto_telegram_dm",
            transport: params.transport,
            requestId: jobRunId,
          });
        }
      }
    }

    // Phase 4: Bounded 30-day short-lived operational log cleanup (D227, D274, AC-M11)
    // NEVER deletes command_receipts, bills, settlements, ledger, or audit_events!
    const cutoff30d = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
    await db.batch([
      db
        .prepare(
          `DELETE FROM job_runs
           WHERE finished_at IS NOT NULL
             AND finished_at < ?
             AND status IN ('succeeded', 'skipped_paused', 'skipped_maintenance', 'skipped_lease')`,
        )
        .bind(cutoff30d),
      db
        .prepare(
          `DELETE FROM telegram_callback_tokens
           WHERE expires_at < ? AND consumed_at IS NOT NULL`,
        )
        .bind(cutoff30d),
      db
        .prepare(`DELETE FROM telegram_bind_codes WHERE created_at < ?`)
        .bind(cutoff30d),
    ]);
  } catch (err) {
    finalStatus = "failed";
    errorSummary = sanitizeBotErrorMessage(
      err instanceof Error ? err.message : "Scheduled execution failed",
      resolvedBotTokenForSanitize ?? params.env.TELEGRAM_BOT_TOKEN,
    );
  } finally {
    try {
      await db
        .prepare(
          `UPDATE job_runs
           SET status = ?,
               finished_at = ?,
               generated_bills = ?,
               inferred_payments = ?,
               scheduled_reminders = ?,
               outbox_sent = ?,
               outbox_retried = ?,
               outbox_dead = ?,
               outbox_unknown = ?,
               error_summary = ?
           WHERE id = ?`,
        )
        .bind(
          finalStatus,
          new Date().toISOString(),
          generatedBills,
          inferredPayments,
          scheduledReminders,
          outboxSent,
          outboxRetried,
          outboxDead,
          outboxUnknown,
          errorSummary,
          jobRunId,
        )
        .run();
    } catch {
      // Do not prevent cron_main lease release if job_runs update fails transiently
    }
    try {
      await releaseJobLease(db, "cron_main", holderId);
    } catch {
      // Lease will auto-expire via TTL if release fails
    }
  }

  return {
    jobRunId,
    status: finalStatus,
    generatedBills,
    inferredPayments,
    scheduledReminders,
    outboxSent,
    outboxRetried,
    outboxDead,
    outboxUnknown,
  };
}
