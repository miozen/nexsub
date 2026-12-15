# NexSub · S06 实施报告（数据保护、全量加密备份/替换式恢复与部署门禁）

- **阶段**：S06（最终业务与工程发布准备阶段）
- **分支**：`dev`（基线提交 `511b6182a53248533d2d3005cef7c57d12e8d9d3`，当前 S06 改动在工作区等待确认后提交至 `dev`）
- **状态**：本地代码、迁移、类型/Lint 门禁及单测/集成测试全部通过；真实 Cloudflare 云端构建、单 D1/Free 额度与浏览器/Telegram 实机演练待合并 `main` 后执行。

---

## 一、本轮实施概述

1. **受控 Schema 演进（`0007_s06_backup_restore.sql`）**
   - `installation` 新增 `restore_state`（`'normal' | 'restoring' | 'failed'`），推进 `schema_version = 7`。
   - 新增 `backup_records`、`restore_jobs`、`backup_schedule_config` 三张备份/恢复/低优先级定时备份配置表。
   - 更新 `src/domain/system/schema.ts`、`wrangler.jsonc`、`src/worker/env.ts`、`src/shared/api.ts` 及 `.dev.vars.example` 保持 `EXPECTED_SCHEMA_VERSION = 7` 与类型契约一致。

2. **便携式全量加密备份格式 `NXBK01`（`src/domain/backup/cryptoZip.ts`）**
   - 基于 Web Crypto API（`PBKDF2-SHA256` 100,000 次迭代 + `AES-256-GCM`）封装二进制容器 `NXBK01`（版本、盐、IV、密文）。
   - 内部承载标准 PKZIP Store 归档（`manifest.json`、`data.json`、`qr_assets.json` + CRC-32 校验），不依赖 Node 原生压缩库，可在 Cloudflare Workers Free 无外置依赖运行。
   - 严格排除环境凭证、会话与运行态临时表：`owner_auth`、`sessions`、`auth_grants`、`auth_rate_limits`、`telegram_bind_codes`、`telegram_callback_tokens`、`outbox_events`、`job_leases`、`job_runs`、`backup_records`、`restore_jobs`，以及所有 Cloudflare Secrets。

3. **全量加密导出、预览校验与控制式替换恢复（`src/worker/db/backup.ts`、`src/worker/http/routesBackup.ts`）**
   - `GET /api/v1/backups`：读取 `restore_state`、定时备份开关与历史备份/恢复记录。
   - `POST /api/v1/backups/export`：生成并下载全量加密备份二进制包，支持 `BACKUP_ENCRYPTION_KEY` 或显式 `keyPassphrase`。
   - `POST /api/v1/backups/send-telegram` & `src/worker/telegram/client.ts#sendDocumentByBytes`：可选加密发送备份文件至已绑定管理员私聊；投递失败显式返回错误并记录 `delivery_status = 'failed'`，绝不静默标为成功。
   - `PATCH /api/v1/backups/schedule` & `src/worker/scheduler/runner.ts` Phase 3.5：低优先级自动备份策略（`weekly` / `daily`），受 `automation_paused`、`maintenance_mode` 与 Telegram 私聊/加密密钥就绪状态门控。
   - `POST /api/v1/restore/preview`：解密并校验 `manifest` SHA-256、格式版本、目标 `schema_version` 兼容性及表计数摘要，只读无副作用。
   - `POST /api/v1/restore/commit`：要求 `confirmed === true` 与管理员当前密码二次校验；执行期先将 `installation` 冻结为 `maintenance_mode = 1`、`automation_paused = 1`、`restore_state = 'restoring'`；以 D1 `batch` 原子替换全部业务域数据并严格跳过 `owner_auth`/`sessions`/运行态队列表；递增 `runtime_epoch` 令旧实例与旧 Telegram 回调按钮立即失效（`ERR_EPOCH_MISMATCH`），绝不自动重放历史 `outbox_events` 通知；若恢复中途异常则锁定 `restore_state = 'failed'` 阻止继续自动恢复。

4. **前端控制台与运维手册**
   - `src/web/api/s06.ts`、`src/web/api/client.ts`、`src/web/views/SettingsView.vue`：提供加密备份导出、可选 Telegram 密文推送、定时备份开关、加密文件预览解析及二次确认替换恢复 UI。
   - 新增运维手册 [DEPLOYMENT_AND_ROLLBACK.md](file:///home/mio/projects/nexsub/docs/operations/DEPLOYMENT_AND_ROLLBACK.md)，覆盖 Cloudflare Workers Builds 首次连接、单 D1 与 Secrets 配置、受控迁移与前备份流程、版本回滚与跨账号/新实例迁移步骤。

---

## 二、新增与修改文件清单

### 新增文件
- [0007_s06_backup_restore.sql](file:///home/mio/projects/nexsub/migrations/0007_s06_backup_restore.sql)
- [cryptoZip.ts](file:///home/mio/projects/nexsub/src/domain/backup/cryptoZip.ts)
- [backup.ts](file:///home/mio/projects/nexsub/src/worker/db/backup.ts)
- [routesBackup.ts](file:///home/mio/projects/nexsub/src/worker/http/routesBackup.ts)
- [s06.ts](file:///home/mio/projects/nexsub/src/web/api/s06.ts)
- [DEPLOYMENT_AND_ROLLBACK.md](file:///home/mio/projects/nexsub/docs/operations/DEPLOYMENT_AND_ROLLBACK.md)
- [s06-backup-crypto.test.ts](file:///home/mio/projects/nexsub/tests/unit/s06-backup-crypto.test.ts)
- [s06-backup-restore-epoch.test.ts](file:///home/mio/projects/nexsub/tests/integration/s06-backup-restore-epoch.test.ts)
- [S06-IMPLEMENTATION-REPORT.md](file:///home/mio/projects/nexsub/docs/progress/S06-IMPLEMENTATION-REPORT.md)

### 修改文件
- [.dev.vars.example](file:///home/mio/projects/nexsub/.dev.vars.example)
- [wrangler.jsonc](file:///home/mio/projects/nexsub/wrangler.jsonc)
- [schema.ts](file:///home/mio/projects/nexsub/src/domain/system/schema.ts)
- [api.ts](file:///home/mio/projects/nexsub/src/shared/api.ts)
- [env.ts](file:///home/mio/projects/nexsub/src/worker/env.ts)
- [app.ts](file:///home/mio/projects/nexsub/src/worker/http/app.ts)
- [runner.ts](file:///home/mio/projects/nexsub/src/worker/scheduler/runner.ts)
- [client.ts](file:///home/mio/projects/nexsub/src/worker/telegram/client.ts)
- [client.ts](file:///home/mio/projects/nexsub/src/web/api/client.ts)
- [SettingsView.vue](file:///home/mio/projects/nexsub/src/web/views/SettingsView.vue)
- [migrations.test.ts](file:///home/mio/projects/nexsub/tests/integration/migrations.test.ts)
- [worker-http.test.ts](file:///home/mio/projects/nexsub/tests/integration/worker-http.test.ts)

---

## 三、实际检查命令与观察结果

| 检查项 | 命令 | 实际结果 | 备注 |
| --- | --- | --- | --- |
| 全量工程门禁（ESLint + Typecheck + Vitest） | `npm run check` | **PASS** | ESLint `0` 问题；`tsconfig.worker.json` / `tsconfig.test.json` / `vue-tsc` `--noEmit` 通过；Vitest `19` 个测试文件、`70` 条用例全部通过 |
| 本地 D1 迁移升级与幂等验证 | `npx wrangler d1 migrations apply nexsub-db --local -y`（执行两次） + `npm run db:migrate:list:local` | **PASS** | 首次应用 `0007_s06_backup_restore.sql` 执行 8 条 SQL 成功；二次应用与 `list` 均显示 `No migrations to apply` |
| 禁止本地生产构建产物检查 | `test ! -d dist` | **PASS** | 未生成 `dist/` 目录，未运行 `npm run build` / `vite build` / `wrangler deploy` |

---

## 四、S06 及全项目验收契约状态矩阵

> 说明：仅本地工具实测且通过的层标记为 `PASS`；需真实 Cloudflare 生产环境、真实浏览器点击及真实 Telegram Bot 对话的证据层严格标记为 `NOT RUN`。

| 验收条目 | 范围说明 | 本地单测/集成（U/I） | Web UI 实操（W） | Telegram 实测（T） | Cloudflare 云端构建/上线（C） |
| --- | --- | --- | --- | --- | --- |
| AC-H06 | 加密备份包可导出、防篡改校验、密码二次验证替换恢复、错误密文/篡改拒绝、损坏态保护 (`restore_state = 'failed'`) | **PASS** (`s06-backup-crypto.test.ts`, `s06-backup-restore-epoch.test.ts`) | **NOT RUN** | **NOT RUN** | **NOT RUN** |
| AC-H09 | 恢复后递增 `runtime_epoch`、旧 Telegram 按钮返回失效提示 (`ERR_EPOCH_MISMATCH`)、不重放历史 `outbox_events` | **PASS** (`s06-backup-restore-epoch.test.ts`) | **NOT RUN** | **NOT RUN** | **NOT RUN** |
| AC-14 | 受控迁移先备后升、只读预检、版本门控拦截与失败不静默标成功 | **PASS** (`migrations.test.ts`, `s06-backup-restore-epoch.test.ts`) | **NOT RUN** | **NOT RUN** | **NOT RUN** |
| AC-16 | 低优先级备份投递失败不标为已发送、维护/恢复态下受控可用 | **PASS** (`s06-backup-restore-epoch.test.ts`, `worker-http.test.ts`) | **NOT RUN** | **NOT RUN** | **NOT RUN** |
| S01–S05 回归 | 前序阶段全部 17 个既有测试套件（认证、CSRF、周期/账单、成员下车与核销、TG Webhook/Outbox/Cron 等） | **PASS**（70/70 全量回归通过） | **NOT RUN** | **NOT RUN** | **NOT RUN** |

---

## 五、风险、待确认事项与下一步建议

1. **尚未执行项（需用户授权与真实云端环境）**：
   - 本地 `S06` 代码尚未 `git commit` 至 `dev`。
   - 真实 Cloudflare Workers Builds（由 GitHub `main` 分支触发唯一生产构建与部署）、单 D1 远程迁移、生产 Secrets 注入、Test Telegram Bot 回调及浏览器端到端冒烟尚未运行（`W`/`T`/`C` 均为 `NOT RUN`）。
2. **下一步建议**：
   - 确认本报告后，先将 S06 提交至 `dev`。
   - 若准备首次上线验收，按 [DEPLOYMENT_AND_ROLLBACK.md](file:///home/mio/projects/nexsub/docs/operations/DEPLOYMENT_AND_ROLLBACK.md) 创建单 D1 数据库与 Cloudflare Workers Builds 关联，在批准合并 `dev` → `main` 前完成 Secrets 配置与远程迁移规划。
