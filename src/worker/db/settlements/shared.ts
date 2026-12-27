import type { SettlementSource, VerificationStatus } from "../../../shared/api";

export interface BillDbRow {
  id: string;
  direction: "payable" | "receivable";
  subject_type: "subscription" | "membership";
  subject_id: string;
  car_id: string | null;
  batch_id: string | null;
  occurrence_key: string;
  title_snapshot: string;
  subject_name_snapshot: string;
  currency_code: string;
  original_amount_minor: number;
  adjustment_minor: number;
  final_amount_minor: number;
  net_settled_minor: number;
  remaining_minor: number;
  service_start_date: string;
  service_end_date: string | null;
  issue_date: string;
  due_date: string;
  timezone_snapshot: string;
  status: "pending" | "settled" | "voided";
  leave_conflict: number;
  void_reason: string | null;
  has_pending_claim: number;
  version: number;
  created_at: string;
}

export interface AccountRow {
  id: string;
  name: string;
  currency_code: string;
  balance_enabled: number;
  account_kind: string;
  is_active: number;
  version: number;
}

export async function checkReceipt(
  db: D1Database,
  commandKey: string,
  scope: string,
  requestHash: string,
): Promise<
  | { status: "new" }
  | { status: "replay"; resultJson: string }
  | { status: "conflict" }
> {
  const row = await db
    .prepare(
      `SELECT scope, request_hash, result_json FROM command_receipts WHERE command_key = ? LIMIT 1`,
    )
    .bind(commandKey)
    .first<{ scope: string; request_hash: string; result_json: string }>();

  if (!row) return { status: "new" };
  if (row.scope !== scope || row.request_hash !== requestHash) {
    return { status: "conflict" };
  }
  return { status: "replay", resultJson: row.result_json };
}

export function prepareOutboxStatement(
  db: D1Database,
  params: {
    eventKey: string;
    eventType: string;
    targetType: string;
    targetId: string;
    payload: unknown;
    nowIso: string;
  },
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO outbox_events (
         id, event_key, event_type, target_type, target_id, payload_json,
         status, attempts, next_attempt_at, lease_until, last_error, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, NULL, ?, ?)
       ON CONFLICT(event_key) DO NOTHING`,
    )
    .bind(
      `obx_${crypto.randomUUID().slice(0, 8)}`,
      params.eventKey,
      params.eventType,
      params.targetType,
      params.targetId,
      JSON.stringify(params.payload),
      params.nowIso,
      params.nowIso,
      params.nowIso,
    );
}

export function prepareBatchStatusSyncStatement(
  db: D1Database,
  batchId: string | null,
  nowIso: string,
): D1PreparedStatement[] {
  if (!batchId) return [];
  return [
    db
      .prepare(
        `UPDATE bill_batches
         SET status = CASE
           WHEN NOT EXISTS (SELECT 1 FROM bills WHERE batch_id = ? AND status <> 'voided') THEN 'voided'
           WHEN NOT EXISTS (SELECT 1 FROM bills WHERE batch_id = ? AND status = 'pending') THEN 'settled'
           ELSE 'open'
         END,
         version = version + 1,
         updated_at = ?
         WHERE id = ?`,
      )
      .bind(batchId, batchId, nowIso, batchId),
  ];
}

export function verificationForSource(source: SettlementSource): VerificationStatus {
  if (source === "manual_verified") return "verified";
  if (source === "self_reported") return "unverified";
  return "inferred";
}

export function ledgerSignForBillDirection(
  direction: "payable" | "receivable",
  kind: "payment" | "refund" | "correction",
): 1 | -1 {
  if (direction === "receivable") {
    return kind === "payment" ? 1 : -1;
  }
  return kind === "payment" ? -1 : 1;
}
