# NexSub · S05 财务及管理体验实施报告

- **阶段**：S05（财务统计、统一首页、CSV 导入导出与运维审计）
- **日期**：2026-12-15（Asia/Shanghai）
- **分支**：`dev`
- **前置基线 SHA**：`f93d6a7bda1c4e20ac35bd4474a9e1a3489ad66e`（`f93d6a7`，S04；另有 S03 提交 `b7e34ac`）
- **当前提交状态**：S05 改动留在工作区等待审阅后提交（未推送远端或 `main`）

---

## 1. 本轮实施概述

按 `IMPLEMENTATION_PLAN.md` 完成 S05 财务多口径统计与分摊、1–12 个月计划预测、待办优先统一首页与 7/15/30 天日程、基础订阅 CSV 安全导入/导出，以及脱敏诊断导出、审计检索与 30 天短期日志清理。**本轮未提前实现 S06 全量加密备份恢复与正式上线发布。**

核心交付：
1. **Schema 与迁移（v5 → v6）**：
   - 新增 `migrations/0006_s05_csv_import_batches.sql`，建立 `import_batches`（`idempotency_key UNIQUE` 防重复 CSV 提交）；同步升级 `schema.ts`、`wrangler.jsonc`、`.dev.vars.example` 至版本 `6`。
   - 财务报表与首页待办完全从 S01–S04 事实表动态派生，**不新增重复账单或重复收入记录**（`D118 / D127 / AC-L04`）。
2. **财务口径、跨月分摊与未来预测（M08 / D114–127 / D268 / AC-M05 / AC-08）**：
   - `src/domain/reporting/finance.ts` 与 `src/worker/db/reports.ts` 实现**实际收付（`cash`）**与**账期分摊（`accrual`）**双口径及**按月/季/年**趋势。
   - 年费/季费按有效期 `[service_start_date, service_end_date)` 重叠天数使用 `BigInt` 精确分摊，舍入差额严格落入最后重叠区间，保证分摊总和等于原额；一次性支出只在发生期记账。
   - 按来源分层展示 `manual_verified` / `self_reported` / `inferred`，保留原生币种汇总；缺失参考汇率时明示 `incompleteConversion` 而不将未知外币当 `0`；成本为 0 时覆盖率返回 `null`（UI 显示“不适用”）；账户充值现金流（`recharge`）独立统计、绝不重复计入订阅消耗成本；历史记录优先复用不可变 `base_cost_minor` 快照。
   - 基于活跃周期计划推演未来 1–12 个月预计成本与合租预计应收，并明确标识未到账。
3. **待办优先统一首页（M12 / D176–186 / AC-12 / AC-L04）**：
   - `OverviewView.vue` 与 `getDashboardOverview` 自动派生应付未确认、待审核申报、账户余额缺口、合租逾期、离车移除平台待办与系统异常，按紧急度与截止日排序并提供直达跳转；支持 7/15/30 天日程时间轴切换与按事件类型筛选；区分失败/空态/不完整状态，不进行后台轮询。
4. **安全 CSV 导入导出与运维审计（M14 CSV / M15 / D214–232 / D274–275 / AC-M11 / AC-M12 / AC-13 / AC-15）**：
   - `src/domain/reporting/csv.ts` 与 `src/worker/db/csvData.ts` 提供订阅 CSV 模板、行级预览（识别 `=`, `+`, `-`, `@` 公式风险行与跨行/跨库重复）及幂等提交（仅新建 `subscriptions` + `cycle_schedules`，**绝不生成历史扣费或账单**）。
   - 导出订阅、合租关系、账单、收付款、账户流水与财务汇总 CSV（UTF-8 BOM，对可疑公式前缀自动加 `'` 转义）。
   - 运维区支持分页过滤查询 `audit_events`、导出严格脱敏的 `diagnostics-summary.json`（不含任何密钥、Token、密码哈希或隐私账号备注）及手工清理过期会话与超过 30 天已完结短期 `job_runs`（保留 `command_receipts`、业务账单与长期审计）。

---

## 2. 本轮新增及修改文件清单

### 修改文件
- `src/domain/system/schema.ts`、`wrangler.jsonc`、`.dev.vars.example`：Schema 版本升至 `6`。
- `src/shared/api.ts`：新增 S05 财务汇总/分摊/预测、首页概览/待办/日程、CSV 预览提交、审计日志与脱敏诊断类型。
- `src/worker/http/app.ts`：挂载 `registerReportsDataAndOpsRoutes`。
- `src/web/App.vue`：接入 `OverviewView.vue`（替换 S01.2 占位概览）及新增「财务」页签与 `FinanceView.vue`。
- `src/web/views/SettingsView.vue`：补充「数据导入导出与运维审计」区块。
- `tests/integration/migrations.test.ts`、`tests/integration/worker-http.test.ts`：适配 `0006_s05_csv_import_batches.sql` 并校验 S06 表边界。

### 新增文件
- `migrations/0006_s05_csv_import_batches.sql`
- `src/domain/reporting/finance.ts`
- `src/domain/reporting/csv.ts`
- `src/worker/db/reports.ts`
- `src/worker/db/csvData.ts`
- `src/worker/http/routesReports.ts`
- `src/web/api/s05.ts`
- `src/web/views/OverviewView.vue`
- `src/web/views/FinanceView.vue`
- `tests/unit/s05-finance-csv.test.ts`
- `tests/integration/s05-reports-dashboard-csv.test.ts`

---

## 3. 检查命令与真实结果

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| 静态检查 + 类型检查 + 全部单测/集成测试 | `npm run check` (`eslint .` && `tsc -p tsconfig.worker.json --noEmit && tsc -p tsconfig.test.json --noEmit && vue-tsc -p tsconfig.web.json --noEmit` && `vitest run`) | **PASS**（ESLint 0 error / 0 warning；TS & Vue `noEmit` 通过；Vitest **17 个测试文件、66 条测试**全部通过） |
| 本地 D1 `0005 -> 0006` 顺序迁移 | `npx wrangler d1 migrations apply nexsub-db --local -y` | **PASS**（`0006_s05_csv_import_batches.sql` 成功执行 3 条 SQL） |
| 本地 D1 重复迁移幂等检查 | `npx wrangler d1 migrations apply nexsub-db --local -y && npm run db:migrate:list:local` | **PASS**（均输出 `No migrations to apply!`） |
| 禁止本地生产构建产物检查 | `test ! -d dist` | **PASS**（未生成 `dist/`，未运行 `npm run build` / `vite build` / `wrangler deploy`） |
| 真实浏览器界面交互 & Cloudflare 线上观测 | — | **NOT RUN**（待后续真机浏览及 S06 云端部署冒烟验收） |

---

## 4. 验收条款（AC）覆盖情况

- **AC-M05**：**PASS**（年费跨 12 个月重叠天数分摊总和精确等于原额且余数落于末月；一次性支出仅落发生期；`cash`/`accrual` 独立；来源分层；充值现金流独立不混入订阅成本；欠汇率原币 `JPY` 明确标记不按 0 混加）。
- **AC-M12**：**PASS**（CSV 预览逐行报错与公式风险拒收；重复 `idempotencyKey` 提交幂等重放不增建订阅；导入绝不产生历史账单；导出含 UTF-8 BOM 并转义 `=1+1` 公式载荷）。
- **AC-M11 / AC-13 / AC-15**：**PASS**（脱敏诊断 JSON 不含 Bot Token / Webhook Secret / Bootstrap Secret / 密码哈希；审计日志过滤查询；短期日志清理保留长期 `command_receipts`）。
- **AC-08 / AC-12 / AC-L04**：**PASS（U/I）**（0 成本覆盖率返回 `null`；首页派生待办在业务结清后自动消失，复用统一领域与服务层无重复记账；真机浏览器点击 `W` 暂列 `NOT RUN`）。

---

## 5. 风险与下阶段（S06）建议

1. **已停留在 S05 门禁**：未提前实现 S06 全量加密备份恢复与生产发布操作。
2. **建议下一步动作**：审阅 S05 改动与本报告后提交至 `dev`；确认后可进入最终 **S06（数据保护、全量加密备份/替换式恢复与代次递增、完整部署/回滚手册及受控上线验收）**。
