# NexSub · S02 订阅与合租周期实施报告

- **阶段**：S02（订阅与合租周期）
- **日期**：2026-12-15（Asia/Shanghai）
- **分支**：`dev`
- **前置基线 SHA**：`781c91e353b3b7dba20e0141f654722cbdbe119e`（`781c91e`，S01.2）
- **当前提交状态**：S02 改动留在工作区等待审阅后提交（未推送至远端或 `main`）

---

## 1. 本轮实施概述

按 `IMPLEMENTATION_PLAN.md` 完成 S02 订阅、合租车、全局成员与周期账单生成基础，**严格不提前实现收付款核销、资金流水/余额、Telegram 群消息推送与自动出账调度副作用**。

核心交付：
1. **三业务类型 × 四计费方式独立组合（M02 / D18–27 / D266 / AC-02 / AC-M03）**：
   - `personal` / `shared_host` / `shared_participant` 与 `recurring` / `free` / `one_time` / `lifetime` 独立组合；支持同平台多实例、无密码字段、平台/分类本地图标继承、暂停（不补暂停期）、恢复（确认新锚点）与归档（保留历史）。
   - `free` 强制金额 `0` 且不生成应付账单；`one_time` 与 `lifetime` 至多生成 1 笔应付，绝不二次出账；`shared_host` 免费订阅上的付费合租车仍独立生成成员应收。
2. **合租车、派生席位与并发安全（M03 / D28–41 / D265 / AC-03 / AC-M02）**：
   - 一自建合租订阅至多一辆车（`subscription_id UNIQUE`），总席位拆分为自留、预留、停用与可对外容量，占用席位由有效关系实时派生。
   - 上车使用 `_d1_guards` (`CHECK (must_be_one = 1)`) + `idx_memberships_active_unique` 在单 D1 `batch` 中原子校验实时余量与可选 `expectedCarVersion`，并发抢占最后一席最多 1 人成功。
   - 支持中途上车三种收费（`next_cycle` / `full_current` / `custom`）、每车私有实际平台账号备注、立即或计划下车（保留历史欠款、释放席位、标记预出账 `leave_conflict`）、独立平台移除人工确认待办，以及下车后重新上车新建合租关系。
3. **全局成员库与无损 TG 身份绑定（M04 / D42–49 / D271 / AC-04 / AC-M08）**：
   - 成员自定义名称优先于 TG 昵称；支持无 TG 成员建档与后续显式绑定；`tg_user_id` 以无损十进制字符串存储（支持超出 JS `MAX_SAFE_INTEGER` 的长 ID），禁止按昵称自动合并，严格 1:1 唯一约束；支持归档保留历史。
4. **自然日历锚点、周期修订与幂等出账基础（M05 / D50–62 / D258 / D264 / D270 / AC-H05 / AC-M01 / AC-M07 / AC-05）**：
   - 纯日历 `yyyy-MM-dd` 计算：短月月末夹紧并在后续月份恢复原锚点（如 `1-31 -> 2-28 -> 3-31`），闰年 `2024-02-29 -> 2025-02-28 -> 2028-02-29` 恢复。
   - 独立计算 `issueDate = start - leadDays` 与 `dueDate = start - dueOffsetDays`（`leadDays >= dueOffsetDays >= 0`），按账单快照时区判定逾期（截止日结束后才逾期）。
   - 修订未来周期要求 `priceConfirmed: true` 且不改写已出账单；手动提前出账复用统一 `occurrence_key` (`cycle:startDate`) 与 `UNIQUE(subject_type, subject_id, occurrence_key)` 防止重复；故障漏期可补偿；`bill_batches` 仅在同车/同起始日/同币种/同截止/同通知时间及目标下合并，异币或不同规则分批，同批混合季付/年付各自保留独立 `[start, end)`。

---

## 2. 新增及修改文件清单

### 修改文件
- `src/domain/system/schema.ts`、`wrangler.jsonc`、`.dev.vars.example`：Schema 版本升至 `3`。
- `src/shared/api.ts`：新增 S02 订阅、成员、合租车、合租关系、周期计划与账单/批次类型定义。
- `src/worker/http/app.ts`：挂载订阅/账单与车/成员路由。
- `src/web/api/client.ts`、`src/web/App.vue`：导出通用 `requestJson` 并在顶部导航新增 `订阅`、`合租与成员`、`账单预览` 页签。
- `tests/integration/migrations.test.ts`、`tests/integration/worker-http.test.ts`、`tests/unit/schema.test.ts`：同步适配 Schema v3，并验证定时任务零业务行写入。

### 新增文件
- `migrations/0003_s02_subscriptions_cars_cycles.sql`
- `src/domain/cycles/calendar.ts`
- `src/domain/subscriptions/rules.ts`
- `src/worker/db/members.ts`
- `src/worker/db/subscriptions.ts`
- `src/worker/db/cars.ts`
- `src/worker/db/bills.ts`
- `src/worker/http/routesSubscriptions.ts`
- `src/worker/http/routesCarsMembers.ts`
- `src/web/api/s02.ts`
- `src/web/views/SubscriptionsView.vue`
- `src/web/views/CarsMembersView.vue`
- `src/web/views/BillsPreviewView.vue`
- `tests/unit/cycles-and-rules.test.ts`
- `tests/integration/s02-subscriptions-cycles.test.ts`
- `tests/integration/s02-cars-members.test.ts`
- `docs/progress/S02-IMPLEMENTATION-REPORT.md`

---

## 3. 实际执行的检查与结果

| 检查项 | 命令 | 结果 | 详情 |
|---|---|---|---|
| ESLint 静态检查 | `npm run lint` | **PASS** | 0 error / 0 warning |
| TS & Vue 类型检查 | `npm run typecheck` | **PASS** | `tsconfig.worker.json`、`tsconfig.test.json`、`vue-tsc --noEmit` 全部通过 |
| 单元与集成测试 | `npm run test` (`vitest run`) | **PASS** | 9 文件 **39/39** 通过（`unit` 20 项 + `workerd`/D1 `integration` 19 项） |
| 本地 D1 升级与幂等 | `npx wrangler d1 migrations apply nexsub-db --local -y`（×2）+ `list` | **PASS** | 从 `0002` 升级 `0003_s02_subscriptions_cars_cycles.sql` 成功（21 statements），二次执行幂等无变更 |
| 生产构建检查 | `test ! -d dist` | **PASS** | 未执行任何生产构建与部署 |

---

## 4. 验收条款状态（S02 范围）

| AC 编号 | 本轮结果 | 已验证证据 / 未运行说明 |
|---|---|---|
| **AC-H05** | **PASS（U/I）** / **NOT RUN（W）** | 已测 `1-31->2-28->3-31`、闰年 `2-29`、`12-24` 提前7天出账/提前2天截止、修订周期强制确认价格且不覆写旧账单、暂停不补期/故障补期、计划下车冲突标记 `leaveConflict`。 |
| **AC-M01** | **PASS（I）** / **NOT RUN（T）** | 已测同车同日同币种同截止季付+年付合入同一 `bill_batch` 且保留各自区间，异币分批。TG 群消息渲染留待 S04。 |
| **AC-M02** | **PASS（I）** / **NOT RUN（W）** | 已测并发抢最后一席仅 1 成功（`_d1_guards`）、下车释放席位并保留账单历史、独立平台账号移除待办及确认、重上车新建关系。 |
| **AC-M03** | **PASS（U/I）** | 已测 `free` 无应付、`one_time`/`lifetime` 不二次出账、免费合租主订阅上的付费车成员正常产生应收。 |
| **AC-M07** | **PASS（U/I）** | 已测截止日当晚本地时间非逾期、跨零点后逾期；故障补期不重账。 |
| **AC-M08** | **PASS（I）** / **NOT RUN（W/T）** | 已测同名不同长 ID（> `MAX_SAFE_INTEGER`）不串档、重复绑定拒写 `409`、非 TG 建档及显式绑定。 |
| **AC-02 ~ AC-05** | **PASS（后端 U/I）** / **NOT RUN（W）** | 已在领域单测与 D1/API 集成测试验证；浏览器手工端到端操作待后续验收。 |
| **AC-06 ~ AC-16, AC-H01 ~ H04, H06, H09 ~ H10, M04 ~ M06, M09 ~ M12, L02, L04** | **NOT RUN** | 属于 S03–S06 后续阶段范围。 |

---

## 5. 遗留风险与下一阶段建议

1. **浏览器端交互与长表单联调**：S02 前端视图已通过 `vue-tsc`、`eslint` 与编译检查，实际浏览器交互需在本地开发服务或后续联调阶段覆盖。
2. **下阶段建议（S03：账单与资金闭环）**：经您审阅并提交 S02 至 `dev` 后，开启 **S03**——实现应收/付结算、调整（减免/优惠/补缴）、部分付款、待审核、真实退款与纠错分离、作废前资金结清、账户/渠道/二维码/礼品卡、充值/校准/划转、30 天缺口预测及 `outbox` 原子提交，并完成 `AC-H01`–`AC-H04`、`AC-M04`/`M06`/`L02` 的 D1 并发与故障注入证明。
