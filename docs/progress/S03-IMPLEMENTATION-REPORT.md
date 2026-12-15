# NexSub · S03 账单与资金闭环实施报告

- **阶段**：S03（账单与资金闭环）
- **日期**：2026-12-15（Asia/Shanghai）
- **分支**：`dev`
- **前置基线 SHA**：`e23a59e2dfbaf63b4ac269f2738a9b49e69e7918`（`e23a59e`，S02）
- **当前提交状态**：S03 改动留在工作区等待审阅后提交（未推送至远端或 `main`）

---

## 1. 本轮实施概述

按 `IMPLEMENTATION_PLAN.md` 完成 S03 账单核销、付款申报、多币种结算、退款/纠错/减免与作废、收付款渠道/账户/二维码、礼品卡成本跟踪、不可变资金流水与 30 天原币种资金预测，并建立与 S04 对接的原子 `outbox_events` 写入边界。**本轮未提前实现 S04 Telegram Webhook 外发与 Cron 自动通知、S05 财务报表/CSV 导出及 S06 备份恢复。**

核心交付：
1. **并发安全、幂等防重与原子事务边界（AC-H01）**：
   - `command_receipts` 对 `bill.payment`、`bill.claim`、`bill.claim.review`、`settlement.reconcile`、`bill.adjust`、`bill.refund`、`bill.void`、`account.recharge`、`account.calibrate`、`account.transfer` 执行请求载荷 SHA-256 校验与幂等重放/冲突识别；`bulkConfirmBills` 先校验 `command_receipts` 与对应账单匹配，避免重复批量提交误拒，并在同 key 异载荷时返回 `409 CONFLICT`。
   - 所有资金与账单写操作通过 `_d1_guards`（`CHECK (must_be_one = 1)`）与单次 `D1Database.batch()` 原子提交账单状态、批状态、结算记录、资金分摊、不可变流水、命令回执、`audit_events` 与 `outbox_events`。
   - 集成测试通过 `__injectFault`（付款、复合退款减免）与 `__injectSecondSideFailure`（跨户转账）证明异常触发整批回滚、无半边账与无残留回执。
2. **付款申报、来源分离、未知账户不虚增余额与对账补账（AC-H02）**：
   - 区分 `manual_verified` / `self_reported` / `inferred` 来源与 `verified` / `unverified` / `inferred` 核实状态。
   - 成员自报仅按当前 `remaining_minor` 申报；`review` 模式需待审确认或驳回；`trust` 模式即时入账为 `unverified` 且 `account_id = NULL`，不增加任何账户余额；后续通过 `/api/v1/payments/:id/reconcile` 补选账户后仅写入一次账户流水而不重复计入账单净结算。
3. **三币种分离与整数货币计算（AC-H03 / D255）**：
   - `settlements` 与 `cash_allocations` 独立保留账单币种金额、实际扣/收款账户币种金额与本位统计成本；全部采用安全整数与定点小数字符串 `BigInt`（远离零四舍五入），支持 0 位小数币种（如 `VND`）与 2 位/3 位小数币种。
4. **账单调整、真实退款 vs 纠错冲销与安全作废（AC-H04 / D257）**：
   - `adjustBill` 支持 `discount` / `waiver` / `surcharge` / `correction` 并保留调整明细。
   - `refundOrCorrectBill` 明确分离真实 `refund` 与 `correction`，支持单批原子“退款 + 减免”并强校验 `final = original + adjustment >= 0`、`0 <= net_settled <= final`；`voidBill` 在存在 `net_settled_minor > 0` 或未审核 `payment_claims` 时阻断作废。
5. **渠道/账户/私有二维码、礼品卡参考成本、转账校准与 30 天预测（AC-L02 / AC-M04 / AC-M06 / AC-06 / AC-07）**：
   - 单渠道可共享至多账户及多个私有二维码资产（`/api/v1/qr-assets/:id/image` 必须鉴权访问，列表不泄漏原始二进制/Base64）；关闭余额跟踪的账户 `currentBalanceMinor` 恒返回 `null`，绝不伪造 `0`。
   - `account_ledger` 记录礼品卡面值充值及购买成本（`purchase_cost_minor`），`computeGiftCardReferenceCost` 按比例精确计算参考成本，同时保持手工实付成本覆盖独立不被覆盖。
   - `computeAccountForecast` / `computeAccountForecastFromDb` 在原生账户币种内按日聚合并剔除已结清/推定结清账单及未来应收收入，给出首次缺口日期与建议补足额，未指定账户应付单独列出；批量确认要求 `confirmed: true` 并逐项独立原子返回成功/失败清单。

---

## 2. 新增及修改文件清单

### 修改文件
- `src/domain/system/schema.ts`、`wrangler.jsonc`、`.dev.vars.example`：Schema 版本升至 `4`。
- `src/shared/api.ts`：补充 S03 渠道、账户、二维码、账单调整、结算记录、付款申报、账单详情、账户流水与批量确认契约类型。
- `src/worker/db/subscriptions.ts`、`src/worker/http/routesSubscriptions.ts`：订阅支持绑定 `defaultAccountId` 与 `defaultChannelId`。
- `src/worker/db/bills.ts`：支持 `adjustment_minor`、`displayStatus`（含 `partial`）、`hasPendingClaim`、`voidReason` 与批次 `totalFinalMinor`。
- `src/worker/http/app.ts`：挂载 `/api/v1` 账单资金与账户渠道路由。
- `src/web/api/client.ts`、`src/web/App.vue`：移除旧 `BillsPreviewView.vue`，接入 `BillsView.vue`（`账单`）与 `FundsView.vue`（`资金`）。
- `tests/integration/migrations.test.ts`、`tests/integration/worker-http.test.ts`：适配 `0004_s03_billing_payments_accounts_outbox.sql`，验证定时任务零账单/结算/Outbox 行及不提前创建 S04+ 表。
- `vitest.config.ts`：`integration` 项目（并行 Miniflare D1）设置 `testTimeout: 15000`。

### 删除文件
- `src/web/views/BillsPreviewView.vue`（已由 `src/web/views/BillsView.vue` 替代）。

### 新增文件
- `migrations/0004_s03_billing_payments_accounts_outbox.sql`
- `src/domain/bills/accounting.ts`
- `src/domain/accounts/forecast.ts`
- `src/worker/db/accounts.ts`
- `src/worker/db/settlements.ts`
- `src/worker/http/routesAccounts.ts`
- `src/worker/http/routesBills.ts`
- `src/web/api/s03.ts`
- `src/web/views/BillsView.vue`
- `src/web/views/FundsView.vue`
- `tests/unit/s03-accounting-forecast.test.ts`
- `tests/integration/s03-settlements-concurrency.test.ts`
- `tests/integration/s03-accounts-forecast.test.ts`

---

## 3. 检查命令与真实执行结果

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| 静态检查 + 类型检查 + 全部单测/集成测试 | `npm run check` (`eslint .` && `tsc -p tsconfig.worker.json --noEmit && tsc -p tsconfig.test.json --noEmit && vue-tsc -p tsconfig.web.json --noEmit` && `vitest run`) | **PASS**（ESLint 0 error / 0 warning；TS & Vue `noEmit` 通过；Vitest 12 个测试文件、52 条测试全部通过） |
| 本地 D1 `0003 -> 0004` 顺序迁移 | `npx wrangler d1 migrations apply nexsub-db --local -y` | **PASS**（`0004_s03_billing_payments_accounts_outbox.sql` 成功执行 24 条语句） |
| 本地 D1 重复迁移幂等检查 | `npx wrangler d1 migrations apply nexsub-db --local -y && npm run db:migrate:list:local` | **PASS**（均输出 `No migrations to apply!`） |
| 禁止本地生产打包产物检查 | `test ! -d dist` | **PASS**（未生成 `dist/`，未执行 `npm run build` / `vite build` / `wrangler deploy`） |
| 真实 Cloudflare Workers Builds / 线上免费额度实测 | — | **NOT RUN**（按约束留在主干门禁或生产验收阶段） |

---

## 4. 验收条款（AC）覆盖情况

- **AC-H01**：**PASS**（`s03-settlements-concurrency.test.ts` 验证 100 次并发同 `commandKey` 重放至多 1 条结算/Outbox、同 key 异载荷返回 `CONFLICT`、并发双笔全额付款严格 1 成功 1 拒绝、付款与跨户转账注入故障后整批零残留回滚）。
- **AC-H02**：**PASS**（部分付款后仅申报剩余待付；`review` 驳回保持未核销且防重审；`trust` 模式未核实入账 `account_id = NULL` 不增加账户余额；`reconcileSettlement` 补账仅写一次流水且不重复增加账单净结算）。
- **AC-H03**：**PASS**（`379 PHP` 应付通过 `USD` 账户实付并独立记录 `CNY` 本位统计成本；单元测试覆盖 `VND` 0 小数位汇率换算）。
- **AC-H04**：**PASS**（已付 30 原子退款 10 + 减免 10 后 `final=20 / net=20 / remaining=0`；`correction` 与 `refund` 严格分离；有净结算或待审核申报时禁止 `voidBill`，冲销清零后可作废；复合退款故障注入整批回滚）。
- **AC-M04**：**PASS**（账户 500 对未来 30 天 `379 + 239` 给出 `118` 缺口建议；充值 `+100` 后降至 `18`；`inferred` 结算后剔除 `379` 预测；同日流出聚合、未含未来应收、未指派应付单独列出）。
- **AC-M06**：**PASS**（礼品卡面值 `500`、购入成本 `60`、消耗 `100` 按比例计算参考成本 `12`，手动实际成本覆盖 `15` 独立保存，账户余额按面值单次扣减为 `400`）。
- **AC-L02**：**PASS**（单渠道共享两账户；私有二维码图片未登录 401、已登录返回 PNG 二进制且列表不泄漏数据；关闭余额账户返回 `null`）。
- **AC-06 / AC-07**：**PASS**（余额校准、含手续费跨币种转账流水、`bulk-confirm` 缺少 `confirmed: true` 返回 400、部分成功/失败逐条回报与幂等重放）。
- **未实测项（NOT RUN）**：真实浏览器端到端手工点验 `BillsView.vue` / `FundsView.vue`、Cloudflare 线上 Workers Builds 与免费额度运行指标。

---

## 5. 风险与下阶段（S04）建议

1. **Outbox 消费就绪**：本阶段已在结算/退款等事务边界写入 `outbox_events`（`status = 'pending'`），S04 可直接基于 `status + next_attempt_at` 实现最小租约发送器与退避重试，注意防止已推送前页面与 Bot 重复回调冲突。
2. **建议下一步动作**：审阅 S03 代码与报告后提交至 `dev` 分支；待确认后启动 **S04（Telegram Bot 与自动出账/通知调度）**，期间严禁在本地或 GitHub Actions 执行生产构建。
