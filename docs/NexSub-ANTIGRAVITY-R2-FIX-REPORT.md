# NexSub 第二轮定向整改报告（Antigravity 接手）

## 1. 接手概况

| 项目 | 实际情况 |
|---|---|
| 日期 | 2026-12-20 |
| 当前分支与 HEAD | `dev` / `84f4e6133dc7045092e69b3623ed5c5313a1c84c` |
| 接手工作区基线 | 完整继承 Codex 第一轮整改工作区（56 个已修改 tracked 文件 + 未跟踪 `migrations/0011_audit_qr_composite.sql` 及 3 份 Codex 审查/整改/复审报告） |
| 第一轮成果保留情况 | 100% 完整保留，未执行 `git reset --hard`、`git clean`、回退、提交、推送、合并或部署 |
| 本轮整改范围 | 定向修复复审报告 [NexSub-CODEX-REVIEW-REPORT.md](NexSub-CODEX-REVIEW-REPORT.md) 指出的 REV-001～REV-007，并建立永久保留的正式回归测试 |
| 运行与验证环境 | Linux（沙箱隔离）、Node.js `v22.23.4`（通过本机已安装 nvm 路径运行）、Vitest `5.1.2`、Cloudflare Workers/D1 本地隔离环境、Wrangler `4.173.1`；纯合成数据 |
| 约束遵守 | 未执行生产构建（`dist/` 不存在）、未部署、未执行远程迁移、未访问真实生产库或凭据、未发送真实 Telegram 消息、未新增 npm 依赖 |

---

## 2. REV-001～007 逐项整改结果

状态定义沿用复审规范：`FIXED`（已修复并验证）、`ALREADY_FIXED`、`PARTIAL`、`NOT_VERIFIED`、`BLOCKED`、`RETAINED`。

| 编号 | 等级 | 关联原问题 | 问题简述 | 当前状态 |
|---|---|---|---|---|
| REV-001 | P0 | NXS-AUD-002、009 | 恢复前保护包不可恢复仍允许覆盖现有数据 | **FIXED** |
| REV-002 | P0 | NXS-AUD-004 | 全额错误冲销后仍可核实已冲销付款并虚假入账 | **FIXED** |
| REV-003 | P1 | NXS-AUD-003、004 | 外币现金退款出账允许人工成本覆盖移动加权池 | **FIXED** |
| REV-004 | P1 | NXS-AUD-009 | 恢复预处理异常导致 `restoring` 状态永久卡死 | **FIXED** |
| REV-005 | P2 | NXS-AUD-015 | 财务 fee 相关子查询及预测历史键查询扫描 | **FIXED** |
| REV-006 | P2 | NXS-AUD-013 | 二维码合图资产隔离/清理与 Telegram 长消息边界 | **FIXED**（本地及模拟验证通过；真实 Telegram 压缩与现场扫码待实测） |
| REV-007 | P3 | NXS-AUD-016 | `.dev.vars.example` 与实际 Schema 版本不一致 | **FIXED** |

### REV-001（P0）：恢复前保护包不可恢复，仍允许覆盖现有数据

- **原问题与根因**：`createEncryptedBackupSnapshot` 导出备份时仅记录生成成功，未执行与正式恢复一致的 `validateUnpackedBackup` 校验；`commitEncryptedRestore` 仅凭维护窗口的下载记录授权覆盖，且未校验保护包生成后待覆盖业务数据是否发生变化。
- **整改前复现**：在隔离 D1 中重现复审场景（旧有效空库备份 + 新增订阅/账单/付款 1000 分 + 合成账单 `net_settled_minor=0, remaining_minor=3000` 不一致 + 进入维护导出保护包），确认保护包预览失败但旧实现仍返回 `ok: true` 覆盖原数据。
- **整改方式**：
  1. 新增增量迁移 `migrations/0012_r2_backup_guard_and_indexes.sql`，为 `backup_records` 增加 `restore_validated`、`content_sha256`、`validation_error` 字段。
  2. `createEncryptedBackupSnapshot` 导出快照时同步执行与恢复一致的 `validateUnpackedBackup` 及表列校验，并计算业务表（不含 `audit_events`）与 `qr_assets` 的 `content_sha256`。校验失败时仍允许导出原始文件供诊断，但记录 `restore_validated = 0` 并附带原因。
  3. `commitEncryptedRestore` 强制校验保护包 `restore_validated = 1`、版本一致，并重新计算当前实时业务数据的 `content_sha256` 与保护包比对，防止保护包校验后数据被篡改或变更；并在抢占 `restoring` 的 `_d1_guards` 原子门禁中再次绑定 `maintenance_mode`、`runtime_epoch`、`schema_version` 及有效 checkpoint。
  4. `routesBackup.ts` 返回 `X-Backup-Restore-Validated` 响应头；`SettingsView.vue` 下拉仅列出 `restoreValidated === true` 的有效保护包，诊断导出给出明确提示。
- **主要修改文件**：`migrations/0012_r2_backup_guard_and_indexes.sql`、`src/domain/backup/cryptoZip.ts`、`src/worker/db/backup.ts`、`src/worker/http/routesBackup.ts`、`src/shared/api.ts`、`src/web/views/SettingsView.vue`。
- **新增回归测试**：`tests/integration/s06-backup-restore-epoch.test.ts`（`REV-001: blocks replace-restore when pre-restore checkpoint fails restore validation or data mutates after checkpoint`）。
- **验证结果**：无效保护包预览失败且授权恢复被拒绝、原订阅数据完好；保护包校验后若业务数据发生修改，恢复同样被拒绝；生成新鲜有效保护包后正常恢复成功。PASS。
- **当前状态**：**FIXED**。

### REV-004（P1，原待验证 -> 本轮实测确认并修复）：恢复预处理异常导致 `restoring` 状态卡死

- **原问题与根因**：`commitEncryptedRestore` 先提交 `installation.restore_state = 'restoring'`，随后在 `try/catch` 之外构造所有 `INSERT` 语句；`validateUnpackedBackup` 未校验缺失业务表、非对象行、空对象 `{}` 及必填列。
- **整改前复现**：在隔离 D1 中构造 SHA-256 合法但包含空对象行 `members: [{}]` 的恢复包，实测抛出未捕获异常 `Error: 表 members 存在空列记录。`，导致实例永久卡死在 `restoring` 状态，无法重试或重置。
- **整改方式**：
  1. 在 `src/domain/backup/cryptoZip.ts` 统一导出 `BACKUP_BUSINESS_TABLES`，严格校验所有必需业务表存在、禁止未知表、每行均为非空普通对象、列名合法、二维码记录必填字段完整。
  2. 在 `src/worker/db/backup.ts` 中通过 `PRAGMA table_info` 校验目标表列集合及非空无默认必填列，并将全部恢复 SQL 语句构造移至抢占 `restore_state = 'restoring'` 之前（失败直接返回 422，不触碰 `restore_state`）。
  3. 抢占 `restoring` 之后的原子事务执行纳入完整 `try/catch`（含兜底状态回写），失败保持维护模式、`restore_state = 'failed'`、记录失败原因且原业务数据不受损，支持使用同次保护包安全重试。
- **主要修改文件**：`src/domain/backup/cryptoZip.ts`、`src/worker/db/backup.ts`。
- **新增/更新回归测试**：`tests/integration/s06-backup-restore-epoch.test.ts`（`REV-004: rejects malformed backup rows/missing tables without getting stuck in restoring state and allows safe retry`）、`tests/unit/s06-backup-crypto.test.ts`。
- **验证结果**：空对象行、缺失必需表、缺失必填列三类损坏包均被安全拒绝且不卡死 `restoring`，原数据完好，随后换用有效备份重试恢复成功。PASS。
- **当前状态**：**FIXED**。

### REV-002（P0）：已冲销付款仍可核实并虚假入账

- **原问题与根因**：`reconcileSettlement` 仅校验原结算状态与账户分配，未计算原付款已关联的冲销/退款金额，也未在原子 guard 中绑定账单版本与已反向金额，导致未知账户付款全额冲销后仍可核实并向钱包虚增余额。
- **整改前复现**：在隔离 D1 中重现原 3000 分未知账户自报付款、全额冲销 3000 分后净付归零，旧实现 `reconcileSettlement` 仍返回 `ok: true` 并增加钱包余额 3000 分。
- **整改方式**：
  1. `reconcileSettlement` 查询并校验账单未作废、历史无歧义未关联反向记录、原付款当前已反向总额 `reversedMinor` 与有效未冲销金额 `effectiveBillMinor`。
  2. 已全额冲销/退款（`effectiveBillMinor <= 0`）直接拒绝；部分冲销后同币核实默认取 `effectiveBillMinor` 且禁止超过该上限；已核实付款禁止重复核实。
  3. 在 `_d1_guards` 原子门禁中同时校验结算状态、账户归属、账户版本、账单版本及实时已反向汇总金额，并递增 `bills.version`，彻底阻断核实与冲销并发竞争。
  4. `BillsView.vue` 中 `canReconcileSettlement` 结合关联冲销/退款记录，对已作废账单或已全额反向的付款隐藏不可执行的核实操作。
- **主要修改文件**：`src/worker/db/settlements.ts`、`src/web/views/BillsView.vue`。
- **新增回归测试**：`tests/integration/s03-settlements-concurrency.test.ts`（`REV-002: blocks reconciling fully reversed payments, caps partial reversals, prevents duplicate credit, and stays consistent under concurrency`）。
- **验证结果**：全额冲销拒绝核实（余额 0）；部分冲销 1000 后拒绝核实 3000、允许核实合法剩余 2000、重复核实被拒且余额保持 2000；并发核实与全额冲销后账单净付始终等于钱包余额。PASS。
- **当前状态**：**FIXED**。

### REV-003（P1）：外币退款出账可以覆盖移动加权成本池

- **原问题与根因**：`refundOrCorrectBill` 中应收外币退款出账将 `params.baseCostMinor` 置于 `readAccountConsumptionCost` 之前；同时 `weightedRate.ts` 对所有负向流水优先采用 `explicitCost`，使手工输入的人民币金额得以覆盖已知外币成本池。
- **整改前复现**：外币账户 10000 PHP 最小单位（成本池 1000 分）退款出账 1000 PHP 并传入 `baseCostMinor: 900`，旧实现返回 `ok: true` 且成本池被错误压低至 100 分。
- **整改方式**：
  1. `refundOrCorrectBill` 与 `reconcileSettlement` 统一先计算确定的成本（CNY 账户实际金额、原应付同账户退款恢复原成本、外币普通资金流出按 `readAccountConsumptionCost` 移动加权计算），若调用方传入与之冲突的 `baseCostMinor`，明确返回 422 拒绝。
  2. 外币应收退款附带外币手续费时，按 `readAccountConsumptionCost(db, accountId, amount + fee) - reverseCost` 计算费用成本，保证末笔余额尾差归零。
  3. `src/domain/accounts/weightedRate.ts` 限制仅 `bill_correction`（冲销原正向入账）可使用 `explicitCost` 扣减，所有普通资金流出（`bill_payment`、`bill_refund`、`fee`、`calibration`、`transfer_out`）在已知成本池上严格按移动加权平均扣减。
  4. 核查消费、校准、划转等资金流出入口，确认均统一复用 `readAccountConsumptionCost`，无同类残留。
- **主要修改文件**：`src/worker/db/settlements.ts`、`src/domain/accounts/weightedRate.ts`。
- **新增回归测试**：`tests/integration/s03-settlements-concurrency.test.ts`（`REV-003: prevents manual CNY override on foreign refund outflows and verifies cross-currency refund with fee`）、`tests/unit/weighted-rate.test.ts`。
- **验证结果**：人工传入 900 覆盖被拒绝且账户余额/成本池保持 10000/1000；正常退款出账 1000 PHP 后余额 9000、成本池 900（扣减 100）；正向跨币退款与手续费场景（10000 PHP + 1000 PHP 费用，退 5000 PHP 到 CNY 实收 450、费用 20）钱包增 430、账单净付 5000、财务净支出 670。PASS。
- **当前状态**：**FIXED**。

### REV-005（P2）：财务查询仍存在重复历史扫描

- **原问题与根因**：`reports.ts` 的 fee 关联子查询无匹配 `(source_type, source_id, kind)` 的索引导致 `SCAN l`；`accounts.ts` 资金预测防重键查询未限制日期范围，会扫描全部历史应付账单。
- **整改方式**：
  1. 在 `migrations/0012_r2_backup_guard_and_indexes.sql` 新增轻量索引 `idx_account_ledger_source_kind ON account_ledger (source_type, source_id, kind)`。
  2. 在 `src/worker/db/accounts.ts` 中先规划候选未来周期，再将防重键查询严格限定在 `b.service_start_date >= minServiceStartDate AND b.service_start_date <= maxServiceStartDate` 范围内（无候选周期时跳过该查询）。
  3. 保留账户加权成本所需的历史流水读取，不牺牲财务正确性。
- **主要修改文件**：`migrations/0012_r2_backup_guard_and_indexes.sql`、`src/worker/db/accounts.ts`。
- **新增回归测试**：`tests/integration/s05-reports-dashboard-csv.test.ts`（`REV-005: uses idx_account_ledger_source_kind for fee subquery and bounds forecast payable key scan`）。
- **验证结果**：隔离 D1 实测 `EXPLAIN QUERY PLAN` 确认 fee 子查询使用 `idx_account_ledger_source_kind` 且不再出现 `SCAN l`；在 36 个月合成历史账单下，限定窗口防重预测结果与已出账/未出账完全一致。PASS。
- **当前状态**：**FIXED**。

### REV-006（P2）：二维码合图资产及 Telegram 长消息边界

- **原问题与根因**：生成的合图与普通源二维码未区分，重新打开配置可能误选合图；保存配置失败时已上传的合图会孤立残留；`batchSync.ts` 在 `photo` 模式下超 1024 字符会静默截断，多段文本更新仅编辑末段或首段，易残留旧消息状态。
- **整改方式**：
  1. **二维码资产**：`0012` 迁移为 `qr_assets` 增加 `is_generated` 标记并回填已有 `combined_qr_asset_id`；`createQrAsset` / `listQrAssets` / `routesAccounts.ts` 支持读写 `isGenerated`；`NotificationsView.vue` 与 `FundsView.vue` 过滤掉生成合图；`upsertCarNotificationConfig` 后端明确拒绝把 `is_generated = 1` 的合图选为原始源图；`NotificationsView.vue` 保存失败时自动安全清理本次新建且未被引用的合图（复用 `deleteQrAsset` 的引用检查，绝不误删在用资产）。
  2. **二维码识别**：新增零依赖单元测试 `tests/unit/qr-composite.test.ts`，生成真实 ISO/IEC 18004 Version 1-L 测试二维码（非支付合成串），按 `NotificationsView.vue` 的精确画布几何（2 列、`640px` 单元格、`48px` 留白、`imageSmoothingEnabled = false`）合成 2 图与 3 图，验证原始合图及 50% 缩放+盒式滤波后全部二维码均可完整解码并通过 Reed-Solomon 校验。
  3. **Telegram 长消息**：`src/worker/telegram/batchSync.ts` 在 `template_snapshot_json._chunkMessageIds` 中追踪全部分段消息 ID（`message_id` 保持指向挂载内联按钮的末段以兼容 `webhook.ts` 回调校验）。更新时逐段编辑、名单增长自动追加新段、名单缩短自动清理多余尾段按钮与内容；`photo` 模式超 1024 字符时不再静默截断，自动平滑切换为 `text_split`（清除原图按钮并下发完整分段文本）。
- **主要修改文件**：`migrations/0012_r2_backup_guard_and_indexes.sql`、`src/shared/api.ts`、`src/worker/db/accounts.ts`、`src/worker/http/routesAccounts.ts`、`src/worker/db/telegram.ts`、`src/web/api/s03.ts`、`src/web/views/NotificationsView.vue`、`src/web/views/FundsView.vue`、`src/worker/telegram/batchSync.ts`。
- **新增回归测试**：`tests/integration/s04-scheduler-outbox.test.ts`（`REV-006` 资产管理 + 45 人长名单多段拆分/更新 + photo->text_split 切换）、`tests/unit/qr-composite.test.ts`。
- **验证结果**：本地集成与单元测试全部 PASS；真实 Telegram 压缩、实际送达与手机现场扫码尚未执行（见第 6 节）。
- **当前状态**：**FIXED**（本地及模拟验证范围）。

### REV-007（P3）：Schema 示例版本不一致

- **原问题与根因**：`.dev.vars.example` 停留在 `9`，未随迁移同步。
- **整改方式**：同步更新 `src/domain/system/schema.ts`（`CURRENT/MIN/MAX = 12`）、`wrangler.jsonc`（`"12"`）、`.dev.vars.example`（`12`）、`README.md`、`docs/HANDOFF.md`、`docs/operations/DEPLOYMENT_AND_ROLLBACK.md`、`tests/integration/migrations.test.ts`，并在 `tests/unit/schema.test.ts` 新增轻量配置一致性断言，自动核对 `wrangler.jsonc`、`.dev.vars.example` 与 `migrations/` 最新序号均等于 `CURRENT_SCHEMA_VERSION`。
- **验证结果**：`schema.test.ts` 与 `migrations.test.ts` 全部 PASS。
- **当前状态**：**FIXED**。

---

## 3. 原 17 项问题状态更新

以下保留 `NXS-AUD-001`～`017` 原编号；此前已 PASS 的 10 项引用 Codex 复审结论及本轮全量回归通过结果。

| 原编号 | 等级 | Codex 复审状态 | 本轮更新状态 | 说明 |
|---|---|---|---|---|
| NXS-AUD-001 | P0 | PASS | **PASS** | 并发部分付款回归测试继续通过，无回归。 |
| NXS-AUD-002 | P0 | FAIL | **PASS**（本地隔离） | REV-001 已修复并验证：不可恢复保护包与数据漂移均被阻断，有效保护包可正常恢复。真实离线演练待上线前验收。 |
| NXS-AUD-003 | P1 | PARTIAL | **PASS**（本地隔离） | REV-003 已修复并验证：外币流出禁止人工覆盖移动加权成本池，历史成本锁定与跨币核算回归通过。 |
| NXS-AUD-004 | P1 | FAIL | **PASS**（本地隔离） | REV-002、REV-003 均已修复并验证：冲销后核实防虚假入账、部分冲销核实上限、并发一致性及跨币退款手续费全部通过。 |
| NXS-AUD-005 | P1 | PASS | **PASS** | 既有测试通过，无回归。 |
| NXS-AUD-006 | P1 | PASS | **PASS** | 既有测试通过，无回归。 |
| NXS-AUD-007 | P1 | PASS | **PASS** | 既有测试通过，无回归。 |
| NXS-AUD-008 | P1 | PASS | **PASS** | 既有测试通过，无回归。 |
| NXS-AUD-009 | P1 | PARTIAL | **PASS**（本地隔离） | REV-001、REV-004 均已修复并验证：预处理移出 `restoring` 锁定区且异常安全落入 `failed`，支持重试。真实跨实例隔离待上线验收。 |
| NXS-AUD-010 | P1 | PASS | **PASS** | 既有测试通过，无回归。 |
| NXS-AUD-011 | P1 | PASS | **PASS** | 既有测试通过，无回归。 |
| NXS-AUD-012 | P2 | PASS | **PASS** | 既有测试通过，无回归。 |
| NXS-AUD-013 | P2 | PARTIAL | **PARTIAL**（本地/模拟 PASS） | REV-006 已修复合图资产隔离/失败清理、长名单多段同步与测试二维码识别；真实 Telegram 压缩与现场扫码仍须用户实测后最终关闭。 |
| NXS-AUD-014 | P1 | PASS | **PASS** | 既有测试通过，无回归。 |
| NXS-AUD-015 | P2 | PARTIAL | **PARTIAL**（本地查询计划 PASS） | REV-005 索引与窗口防重已通过 `EXPLAIN QUERY PLAN` 验证；真实 Cloudflare Free 额度用量仍须上线后实测。 |
| NXS-AUD-016 | P3 | PARTIAL | **PASS** | REV-007 已全量同步至 Schema v12 并加入自动一致性单测。 |
| NXS-AUD-017 | P1 | PASS | **PASS** | 既有测试通过，无回归。 |

---

## 4. 测试及验证结果

### 4.1 实际执行的命令与结果

| 命令 | 实际结果 |
|---|---|
| `PATH="/home/mio/.nvm/versions/node/v22.23.4/bin:$PATH" npm run check` | **PASS**：ESLint 0 error / 0 warning；`tsc`（worker + test）与 `vue-tsc`（web）`--noEmit` 0 error；Vitest **22 个测试文件 / 113 项测试全部 PASS**（0 fail，耗时 10.10s） |
| `npx wrangler d1 migrations apply nexsub-db --local --persist-to /tmp/nexsub-r2-d1-check` | **PASS**：全新隔离本地 D1 依次成功应用 `0001`～`0012` 共 12 条迁移（验证后已删除临时目录） |
| `test ! -d dist && git diff --check` | **PASS**：无 `dist/` 生产构建产物，无补丁格式/空白错误 |

### 4.2 原三个失败场景及 REV-004 整改前后对比

| 场景 | 整改前实测结果 | 整改后实测结果 |
|---|---|---|
| REV-001（无效保护包授权覆盖） | `blockedRestore.ok === true`（旧数据被覆盖） | `blockedRestore.ok === false`，原订阅数保持 1；数据变更后同样拒绝；有效新鲜保护包可正常恢复（PASS） |
| REV-002（全额冲销后核实付款） | `reconcileAfterFull.ok === true`（钱包虚增 3000） | `reconcileAfterFull.ok === false`，钱包保持 0；部分冲销上限 2000、重复核实拒絶、并发核实与冲销账实一致（PASS） |
| REV-003（外币退款人工覆盖成本池） | `badRefund.ok === true`（成本池误扣至 100） | `badRefund.ok === false`，余额/成本池保持 10000/1000；正常退款出账扣减 100 至 900；跨币退款手续费净支出 670（PASS） |
| REV-004（空对象行恢复预处理异常） | 抛出未捕获 `Error: 表 members 存在空列记录。` 并卡死 `restoring` | 优雅返回 `ok: false`（422），`restore_state` 不卡死 `restoring`，缺失表/缺失必填列同样拦截，原数据完好且可安全重试（PASS） |

### 4.3 永久保留的新增正式回归测试（+9 项，总数 104 -> 113）

1. `tests/integration/s06-backup-restore-epoch.test.ts`：REV-001 不可恢复保护包与数据变更门禁、REV-004 损坏包防卡死与重试（+2 项）。
2. `tests/integration/s03-settlements-concurrency.test.ts`：REV-002 冲销后核实/部分上限/防重/并发一致、REV-003 外币退款成本防覆盖与跨币退款手续费（+2 项）。
3. `tests/unit/weighted-rate.test.ts`：REV-003 普通负向流水忽略异常手工成本单元测试（+1 项）。
4. `tests/integration/s05-reports-dashboard-csv.test.ts`：REV-005 `EXPLAIN QUERY PLAN` 索引使用与 36 个月历史有界预测验证（+1 项）。
5. `tests/integration/s04-scheduler-outbox.test.ts`：REV-006 生成合图隔离/清理与 45 人长名单多段拆分/更新/photo->text_split 切换（+1 项）。
6. `tests/unit/qr-composite.test.ts`：REV-006 真实 ISO/IEC 18004 V1-L 测试二维码 2 图/3 图合图及 50% 缩放滤波解码验证（+1 项）。
7. `tests/unit/schema.test.ts`：REV-007 `wrangler.jsonc` / `.dev.vars.example` / `migrations/` 与 `CURRENT_SCHEMA_VERSION` 自动一致性校验（+1 项）。

### 4.4 尚未验证事项（如实列示）

- 未在本轮沙箱环境启动真实浏览器点击复验 UI（Codex 复审已完成 Chrome 建车续办及双图 Canvas 合图实测；本轮前端改动均已通过 `vue-tsc --noEmit` 与 ESLint 检查）。
- 未发送真实 Telegram 群消息，真实 Telegram 图片压缩、送达延迟与手机现场扫码须在用户批准的测试/正式环境中验收。
- 未执行真实 Cloudflare Workers Builds、远程 D1 迁移及生产 Free 配额实测。

---

## 5. 数据库及配置影响

- **新增迁移**：`migrations/0012_r2_backup_guard_and_indexes.sql`（保留 0001～0011 不改动）。
  - `backup_records` 新增 `restore_validated`、`content_sha256`、`validation_error`。
  - `qr_assets` 新增 `is_generated` 并自动回填已被 `car_notification_configs.combined_qr_asset_id` 引用的既有合图。
  - `account_ledger` 新增索引 `idx_account_ledger_source_kind (source_type, source_id, kind)`。
  - `installation.schema_version` 升级至 `12`。
- **最终 Schema 版本**：**v12**（`schema.ts`、`wrangler.jsonc`、`.dev.vars.example`、文档及单测全部同步为 12）。
- **历史数据兼容**：已通过 `migrations.test.ts` 验证 `v10 -> v12` 平滑升级，不覆写已有 `runtime_epoch`、维护状态与 Telegram 密文；旧备份缺失 `qr_assets.is_generated` 时恢复默认回退为 `0`。
- **人工历史数据核查建议**：如生产库曾受原 NXS-AUD-001 / REV-002 / REV-003 影响，请先在隔离备份上执行只读 SQL 核查（账单投影差异、已冲销结算是否仍存在正向核实流水、外币退款流水 `purchase_cost_minor` 是否偏离当时加权成本），由管理员确认后再手工处理，本轮不自动篡改任何历史数据。
- **后续部署前必须完成的操作**（均须用户另行批准）：
  1. 若使用页面配置 Bot，在 Cloudflare 控制台配置独立 `TELEGRAM_CREDENTIALS_KEY` Secret。
  2. 开启维护模式并下载验证当前生产全量备份。
  3. 受控执行生产 D1 迁移至 Schema v12（`0011` + `0012`）。
  4. 将通过门禁的稳定代码合入 `main`，由 Cloudflare Workers Builds GitHub 原生集成完成构建与发布。

---

## 6. 文件变更及遗留问题

- **本轮主要修改/新增文件**：
  - 数据库与配置：`migrations/0012_r2_backup_guard_and_indexes.sql`（新增）、`src/domain/system/schema.ts`、`wrangler.jsonc`、`.dev.vars.example`、`README.md`、`docs/HANDOFF.md`、`docs/operations/DEPLOYMENT_AND_ROLLBACK.md`。
  - 后端与领域：`src/domain/backup/cryptoZip.ts`、`src/worker/db/backup.ts`、`src/worker/http/routesBackup.ts`、`src/worker/db/settlements.ts`、`src/domain/accounts/weightedRate.ts`、`src/worker/db/accounts.ts`、`src/worker/http/routesAccounts.ts`、`src/worker/db/telegram.ts`、`src/worker/telegram/batchSync.ts`、`src/shared/api.ts`。
  - 前端：`src/web/api/s03.ts`、`src/web/views/SettingsView.vue`、`src/web/views/BillsView.vue`、`src/web/views/NotificationsView.vue`、`src/web/views/FundsView.vue`。
  - 测试：`tests/integration/s06-backup-restore-epoch.test.ts`、`tests/integration/s03-settlements-concurrency.test.ts`、`tests/integration/s04-scheduler-outbox.test.ts`、`tests/integration/s05-reports-dashboard-csv.test.ts`、`tests/integration/migrations.test.ts`、`tests/unit/s06-backup-crypto.test.ts`、`tests/unit/weighted-rate.test.ts`、`tests/unit/schema.test.ts`、`tests/unit/qr-composite.test.ts`（新增）。
  - 报告：`docs/NexSub-ANTIGRAVITY-R2-FIX-REPORT.md`（新增）。
- **Codex 已有修改保留情况**：完整保留，无回退、无覆盖、无无关重构。
- **遗留问题与后续用户实际操作验收**：
  1. 真实浏览器端点击复验：无效/有效保护包恢复提示、已全额冲销账单隐藏核实按钮、合图保存失败清理及源列表排除生成合图。
  2. 真实 Telegram 测试群验收：多张真实收款码合图发送后经 Telegram 压缩的手机扫码识别、长名单多段消息显示与点击付款按钮回调。
  3. 生产环境受控迁移（v10 -> v12）、Cloudflare 原生构建发布、离线恢复演练与 Free 配额长期观察。

---

## 7. 最终结论

1. **两个 P0（REV-001、REV-002）是否已经修复并验证？**
   是。两个 P0 均已先在隔离 D1 中重现失败，修复后通过永久保留的正式集成回归测试验证通过。
2. **REV-003 财务成本问题是否已经修复？**
   是。已从写入侧（`refundOrCorrectBill`、`reconcileSettlement`）与成本池计算侧（`weightedRate.ts`）双重封堵外币流出人工覆盖，并通过集成与单元测试验证。
3. **REV-004 恢复卡死风险是否得到处理？**
   是。本轮已实际动态复现空对象行卡死 `restoring` 的风险，通过前置结构/列校验、前置语句构造及全链路异常兜底修复，并验证失败后不卡死且可安全重试。
4. **REV-005～007 是否达到合理的个人使用要求？**
   是。新增轻量索引及有界防重查询已获 `EXPLAIN QUERY PLAN` 验证；二维码合图资产隔离/清理、解码韧性与长名单分段同步已通过本地与模拟测试；Schema v12 配置已全量同步并加入自动单测防漂移。
5. **是否仍存在阻止正式使用的核心缺陷？**
   代码与本地隔离测试层面已无已知阻止正式使用的核心缺陷；上线前仍须完成用户批准的真实浏览器/Telegram 扫码冒烟、历史数据只读核查与受控生产迁移。
6. **是否具备进入 Codex 最终定向复审的条件？**
   **具备。** 全部 7 项定向整改均已完成代码修复与正式回归测试，全量 `npm run check`（22 文件 / 113 项测试）与本地 12 条 D1 迁移均 100% 通过，工作区完整保留待用户审阅。
