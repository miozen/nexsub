import type {
  BillAdjustmentItem,
  BillDetailData,
  PaymentClaimItem,
  SettlementItem,
  SettlementSource,
  VerificationStatus,
} from "../../../shared/api";
import { mapBillRow } from "../bills";
import type { BillDbRow } from "./shared";

export async function getBillDetail(
  db: D1Database,
  billId: string,
): Promise<BillDetailData | null> {
  const billRow = await db
    .prepare(
      `SELECT b.*,
              EXISTS(SELECT 1 FROM payment_claims pc WHERE pc.bill_id = b.id AND pc.status = 'pending') AS has_pending_claim
       FROM bills b WHERE b.id = ? LIMIT 1`,
    )
    .bind(billId)
    .first<BillDbRow>();

  if (!billRow) return null;

  const [adjRows, setRows, claimRows] = await Promise.all([
    db
      .prepare(
        `SELECT * FROM bill_adjustments WHERE bill_id = ? ORDER BY created_at ASC`,
      )
      .bind(billId)
      .all<{
        id: string;
        bill_id: string;
        signed_amount_minor: number;
        kind: BillAdjustmentItem["kind"];
        reason: string;
        actor: string;
        created_at: string;
      }>(),
    db
      .prepare(
        `SELECT s.*, ca.account_id, a.name AS account_name, ca.signed_account_minor,
                ca.account_currency_code, ca.fee_minor, ca.base_cost_minor,
                ca.base_cost_currency_code, ca.exchange_rate_text, ca.reconciled_at
         FROM settlements s
         LEFT JOIN cash_allocations ca ON ca.settlement_id = s.id
         LEFT JOIN payment_accounts a ON a.id = ca.account_id
         WHERE s.bill_id = ?
         ORDER BY s.occurred_at DESC, s.created_at DESC`,
      )
      .bind(billId)
      .all<{
        id: string;
        bill_id: string;
        kind: SettlementItem["kind"];
        signed_bill_minor: number;
        bill_currency_code: string;
        source: SettlementSource;
        verification_status: VerificationStatus;
        related_settlement_id: string | null;
        note: string;
        occurred_at: string;
        account_id: string | null;
        account_name: string | null;
        signed_account_minor: number | null;
        account_currency_code: string | null;
        fee_minor: number | null;
        base_cost_minor: number | null;
        base_cost_currency_code: string | null;
        exchange_rate_text: string | null;
        reconciled_at: string | null;
      }>(),
    db
      .prepare(
        `SELECT pc.*, b.title_snapshot AS bill_title, m.display_name AS member_name
         FROM payment_claims pc
         INNER JOIN bills b ON b.id = pc.bill_id
         LEFT JOIN members m ON m.id = pc.member_id
         WHERE pc.bill_id = ?
         ORDER BY pc.created_at DESC`,
      )
      .bind(billId)
      .all<{
        id: string;
        bill_id: string;
        bill_title: string;
        member_id: string | null;
        member_name: string | null;
        claimed_amount_minor: number;
        currency_code: string;
        status: PaymentClaimItem["status"];
        source: PaymentClaimItem["source"];
        review_note: string;
        reviewed_at: string | null;
        settlement_id: string | null;
        created_at: string;
      }>(),
  ]);

  return {
    bill: mapBillRow(billRow),
    adjustments: adjRows.results.map((r) => ({
      id: r.id,
      billId: r.bill_id,
      signedAmountMinor: r.signed_amount_minor,
      kind: r.kind,
      reason: r.reason,
      actor: r.actor,
      createdAt: r.created_at,
    })),
    settlements: setRows.results.map((r) => ({
      id: r.id,
      billId: r.bill_id,
      kind: r.kind,
      signedBillMinor: r.signed_bill_minor,
      billCurrencyCode: r.bill_currency_code,
      source: r.source,
      verificationStatus: r.verification_status,
      relatedSettlementId: r.related_settlement_id,
      note: r.note,
      occurredAt: r.occurred_at,
      accountId: r.account_id,
      accountName: r.account_name,
      signedAccountMinor: r.signed_account_minor,
      accountCurrencyCode: r.account_currency_code,
      feeMinor: r.fee_minor ?? 0,
      baseCostMinor: r.base_cost_minor,
      baseCostCurrencyCode: r.base_cost_currency_code,
      exchangeRateText: r.exchange_rate_text,
      reconciledAt: r.reconciled_at,
    })),
    claims: claimRows.results.map((r) => ({
      id: r.id,
      billId: r.bill_id,
      billTitle: r.bill_title,
      memberId: r.member_id,
      memberName: r.member_name,
      claimedAmountMinor: r.claimed_amount_minor,
      currencyCode: r.currency_code,
      status: r.status,
      source: r.source,
      reviewNote: r.review_note,
      reviewedAt: r.reviewed_at,
      settlementId: r.settlement_id,
      createdAt: r.created_at,
    })),
  };
}

export async function listPendingPaymentClaims(
  db: D1Database,
): Promise<PaymentClaimItem[]> {
  const rows = await db
    .prepare(
      `SELECT pc.*, b.title_snapshot AS bill_title, m.display_name AS member_name, ti.tg_display_name AS actor_display_name, ti.tg_username AS actor_username
       FROM payment_claims pc
       INNER JOIN bills b ON b.id = pc.bill_id
       LEFT JOIN members m ON m.id = pc.member_id
       LEFT JOIN tg_identities ti ON ti.tg_user_id = pc.actor_tg_user_id
       WHERE pc.status = 'pending'
       ORDER BY pc.created_at ASC`,
    )
    .all<{
      id: string;
      bill_id: string;
      bill_title: string;
      member_id: string | null;
      member_name: string | null;
      actor_tg_user_id: string | null;
      actor_display_name: string | null;
      actor_username: string | null;
      claimed_amount_minor: number;
      currency_code: string;
      status: PaymentClaimItem["status"];
      source: PaymentClaimItem["source"];
      review_note: string;
      reviewed_at: string | null;
      settlement_id: string | null;
      created_at: string;
    }>();

  return rows.results.map((r) => ({
    id: r.id,
    billId: r.bill_id,
    billTitle: r.bill_title,
    memberId: r.member_id,
    memberName: r.member_name,
    actorTgUserId: r.actor_tg_user_id,
    actorDisplayName: r.actor_display_name,
    actorUsername: r.actor_username,
    claimedAmountMinor: r.claimed_amount_minor,
    currencyCode: r.currency_code,
    status: r.status,
    source: r.source,
    reviewNote: r.review_note,
    reviewedAt: r.reviewed_at,
    settlementId: r.settlement_id,
    createdAt: r.created_at,
  }));
}
