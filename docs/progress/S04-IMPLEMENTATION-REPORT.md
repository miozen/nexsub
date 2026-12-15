# NexSub · S04 Telegram 与统一调度实施报告

- **阶段**：S04（Telegram Bot、通知模板与统一 Cron 调度）
- **日期**：2026-12-15（Asia/Shanghai）
- **分支**：`dev`
- **当前仓库 HEAD SHA**：`e23a59e2dfbaf63b4ac269f2738a9b49e69e7918`（`e23a59e`，S02 提交；S03 与 S04 改动当前同在工作区待审阅提交，未推送远端或 `main`）

---

## 1. 本轮实施概述

按 `IMPLEMENTATION_PLAN.md` 完成 S04 Telegram Bot Webhook、一次性单管理员绑定、群组/Topic 与成员身份发现、收款二维码缓存及失效重传、乘务员/普通模板与安全转义拆分、群账单点击付款与私聊审核、就地编辑与单消息取消置顶、Outbox 退避/未知人工核对，以及统一 Cron 出账/推定续费/提醒/30 天短期日志清理闭环。**本轮未提前实现 S05 财务统计报表/仪表盘/CSV 导入导出及 S06 全量加密备份恢复/生产部署。**

核心交付：
1. **Schema 迁移（v4 → v5）**：
   - 新增 `migrations/0005_s04_telegram_notifications_scheduler.sql`，建立 `telegram_config`、`telegram_bind_codes`、`telegram_targets`、`telegram_member_discoveries`、`car_notification_configs`、`notification_rules`、`message_templates`、`telegram_message_bindings`、`telegram_callback_tokens`、`reminder_dispatches`、`job_leases` 与 `job_runs`；同步升级 `schema.ts`、`wrangler.jsonc`、`.dev.vars.example` 至版本 `5`。
2. **Webhook 鉴权、身份绑定与权限防越权（AC-H10 / AC-M08 / AC-09）**：
   - `POST /telegram/webhook` 仅校验 `X-Telegram-Bot-Api-Secret-Token`（恒时比较），未配置返回 `503 TELEGRAM_NOT_CONFIGURED`，绝不接受 Web Cookie 授权；维护模式或 Schema 不兼容时零副作用返回 `503`。
   - 管理员一次性短期绑定码（`/bind <CODE>`，D1 原子消费防重放，仅限私聊）；普通群聊天文本完全静默忽略；`my_chat_member` / `chat_member` / `/register` / 登记按钮仅记录无损十进制 `tg_user_id` 发现记录，**绝不自动上车**。
   - 回调短不透明 token（≤64 字节）严格校验 `runtime_epoch`、有效期、群/Topic/现行 `message_id` 绑定以及操作者本人身份，拒绝非成员/他成员/跨群/跨 Topic/旧代次旧按钮；并发双击通过统一 `submitPaymentClaim` 与 `command_key` 去重，确保至多一笔申报/结算；复核后通过 `reviewPaymentClaim` 同步刷新原消息，结清/作废后移除付款按钮并仅对本批次 `message_id` 取消置顶。
3. **模板、安全转义与二维码降级机制（AC-M01 / AC-M09 / AC-11 / AC-L04）**：
   - `src/domain/notifications/templates.ts` 仅允许白名单变量与严格 HTML 转义，拒绝脚本注入；金额、各成员独立有效期（如混合季付/年付）及状态不可篡改，绝不输出实际平台账号、私有备注或订阅成本。
   - 群消息优先复原图/缓存 `telegram_file_id`；`file_id` 失效自动读取 `qr_assets` 原始二进制重传并刷新缓存；超长说明降级为“主账单文字消息（含按钮）+ 回复二维码图片”并按行拆分，不截断任何金额或付款按钮。
   - 前端 `NotificationsView.vue` 内置浏览器端 `<canvas>` 多二维码横向拼接合图上传，不增加 Worker 图片处理负担。
4. **Outbox 派发与统一 Cron 调度（AC-H08 / AC-M07 / AC-M10 / AC-M11 / AC-10 / AC-15）**：
   - `processOutboxQueue` 通过 `job_leases` 串行租约抢占、有界批处理（默认 20 条）；初始发送网络超时转为 `unknown` 待人工核对、不盲目自动重发；429 遵循 `retry_after` 指数退避，5 次失败转 `dead` 人工重试或解决。
   - `runScheduledCycle`（`handleScheduled` 与手动触发）严格遵循维护态/未初始化/暂停自动化零写门禁；即使关闭全局或分类通知开关仍正常执行周期出账及自动续费推定扣款；故障漏期补账不刷屏过期首推消息；催款严格限于截止前 1 天及逾期 1/3/7 天（第 7 天后停止自动催款、跳过待审核成员）；30 天短期日志清理仅清已完结 `job_runs` 与过期已消费 token，**长期保留 `command_receipts`、业务账单与审计记录**。

---

## 2. 本轮新增及修改文件清单（S04 部分）

### 修改文件
- `src/domain/system/schema.ts`、`wrangler.jsonc`、`.dev.vars.example`：Schema 版本升至 `5`。
- `src/shared/api.ts`：补充 `TELEGRAM_API_ERROR` 错误码及 S04 Telegram 配置/目标/发现/规则/模板/Outbox/调度心跳契约类型。
- `src/worker/env.ts`：补充 `TELEGRAM_BOT_TOKEN`、`TELEGRAM_WEBHOOK_SECRET`、`TELEGRAM_API_BASE_URL` 绑定类型。
- `src/worker/db/installation.ts`：新增 `setAutomationPaused`。
- `src/worker/db/settlements.ts`：导出 `prepareOutboxStatement`，并为 `submitPaymentClaim` 并发重放补充幂等回执重试。
- `src/worker/http/app.ts`：挂载 `registerTelegramAndSchedulerRoutes`。
- `src/worker/scheduler/index.ts`：接入统一 Cron `runScheduledCycle` 调度闭环。
- `src/web/api/client.ts`、`src/web/App.vue`、`src/web/views/BillsView.vue`：支持 `PUT` 请求，新增「通知与调度」一级页签及合租批次群消息同步/样式刷新按钮。
- `tests/integration/migrations.test.ts`、`tests/integration/worker-http.test.ts`：适配 `0005` 迁移及未初始化/空库定时任务零副作用校验。

### 新增文件
- `migrations/0005_s04_telegram_notifications_scheduler.sql`
- `src/domain/notifications/templates.ts`
- `src/domain/notifications/reminders.ts`
- `src/worker/db/telegram.ts`
- `src/worker/telegram/client.ts`
- `src/worker/telegram/batchSync.ts`
- `src/worker/telegram/webhook.ts`
- `src/worker/scheduler/outbox.ts`
- `src/worker/scheduler/runner.ts`
- `src/worker/http/routesTelegram.ts`
- `src/web/api/s04.ts`
- `src/web/views/NotificationsView.vue`
- `tests/unit/s04-templates-reminders.test.ts`
- `tests/integration/s04-telegram-webhook.test.ts`
- `tests/integration/s04-scheduler-outbox.test.ts`

---

## 3. 实际运行命令与检查结果

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| 静态检查 + 类型检查 + 全部单测/集成测试 | `npm run check` (`eslint .` && `tsc -p tsconfig.worker.json --noEmit && tsc -p tsconfig.test.json --noEmit && vue-tsc -p tsconfig.web.json --noEmit` && `vitest run`) | **PASS**（ESLint 0 error / 0 warning；TS & Vue `noEmit` 通过；Vitest **15 个测试文件、60 条测试**全部通过） |
| 本地 D1 `0004 -> 0005` 顺序迁移 | `npx wrangler d1 migrations apply nexsub-db --local -y` | **PASS**（`0005_s04_telegram_notifications_scheduler.sql` 成功执行 19 条 SQL） |
| 本地 D1 重复迁移幂等检查 | `npx wrangler d1 migrations apply nexsub-db --local -y && npm run db:migrate:list:local` | **PASS**（均输出 `No migrations to apply!`） |
| 禁止本地生产构建产物检查 | `test ! -d dist` | **PASS**（未生成 `dist/`，未运行 `npm run build` / `vite build` / `wrangler deploy`） |
| 真实测试 Bot 联调 & Cloudflare 线上 Cron/Free 额度观察 | — | **NOT RUN**（待后续真机测试 Bot 及 S06 云端部署冒烟验收） |

---

## 4. 验收条款（AC）覆盖情况

- **AC-H10**：**PASS**（Webhook Secret 校验与 Cookie 拒登、非成员/他成员/跨群/跨 Topic/旧代次旧按钮拒绝、登记不自动上车、不泄露私人账号备注、无 Bot 配置后台全闭环）。
- **AC-H02 / AC-H06 / AC-H08（S04 相关部分）**：**PASS**（私聊审核通过/驳回复用同一服务层、新 `runtime_epoch` 使旧按钮失效、维护态下 Webhook 与 Cron 零业务副作用）。
- **AC-M01 / AC-M08**：**PASS**（混合季付/年付按成员展示独立区间、无损长 TG ID 发现与绑定不按昵称合并）。
- **AC-M07 / AC-M09 / AC-M10 / AC-M11**：**PASS**（错日补账不刷过期通知；超长文本降级文字+回复二维码且不截断金额/按钮、`file_id` 失效回退重传；并发双击去重、超时转 `unknown` 不盲发、429 `retry_after` 与 5 次转 `dead`、仅取消本账单置顶；Token 脱敏、30 天清理保留 `command_receipts`）。
- **AC-09 / AC-10 / AC-11 / AC-15 / AC-L04**：**PASS（U/I）**（`W` 真实浏览器手点与 `T` 真实测试 Bot 联调暂列 `NOT RUN`）。

---

## 5. 风险与下阶段（S05）建议

1. **真机 Bot Webhook 验证与免费额度观察**：本阶段通过可控模拟 `TelegramTransport` 验证了全部协议分支（含 `file_id` 失效、429 `retry_after`、网络超时 `unknown`），真实 Telegram Bot Webhook 连通性、群置顶权限与浏览器多二维码合图视觉效果需在后续联调/S06 冒烟中实测确认。
2. **建议下一步动作**：审阅工作区 S03–S04 改动及报告并分批提交至 `dev`；确认后可进入 **S05（财务统计口径、待办仪表盘、基础 CSV 导入导出与运维中心查询）**。
