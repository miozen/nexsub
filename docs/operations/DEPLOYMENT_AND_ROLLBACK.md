# NexSub 部署、升级、迁移与回滚手册

本文档规范 NexSub 在 **Cloudflare Workers Free + 单 D1 + 单 Cron** 下的首次部署、受控数据库迁移、加密全量备份/替换式恢复与紧急回滚流程（依据 `DECISIONS.md` D233–D262 及 `ARCHITECTURE.md` §7）。

---

## 1. 硬约束检查清单

2026-12-20 第二轮整改开发基线 Schema v12（0012）；Node.js 22。生产迁移须另行授权。D294 的免密 ZIP 与可选独立加密密码均支持；D296–D302 的人民币成本及初次申报规则以 DECISIONS 为准。

- **唯一生产构建与部署通道**：Cloudflare Workers Builds GitHub 原生集成直接监听 `main` 分支，在云端执行前端与 Worker 打包并部署（`D250`）。
- **禁止本地或 GitHub Actions 生产构建/部署**：`dev` 与 CI 仅运行 `npm run lint`、`npm run typecheck`、`npm run test` 与本地隔离 D1 迁移校验。
- **不存储敏感数据于源码/备份包**：`ADMIN_BOOTSTRAP_SECRET`、`ADMIN_RECOVERY_SECRET`、`TELEGRAM_BOT_TOKEN`、`TELEGRAM_WEBHOOK_SECRET`、`BACKUP_ENCRYPTION_KEY` 仅通过 Cloudflare Secrets 设置，绝不入库或进入业务备份。

---

## 2. 首次部署步骤

1. **创建私有 GitHub 仓库**（建议 `miozen/nexsub`）并推送包含 `main` 与 `dev` 分支的代码。
2. **创建单 D1 数据库**：
   - 在 Cloudflare 控制台创建 D1 数据库 `nexsub-db`。
   - 将真实的 `database_id` 写入受控部署配置（或生产环境变量/部署前锁定提交的 `wrangler.jsonc`）。
3. **执行首次 D1 顺序迁移**（部署侧控制台或单操作者受控执行）：
   ```bash
   npx wrangler d1 migrations apply nexsub-db --remote
   ```
4. **配置 Cloudflare Secrets**：
   - `ADMIN_BOOTSTRAP_SECRET`：至少 16 位高熵随机字符串（仅初始化使用，完成后在设置/控制台移除或作废）。
   - `BACKUP_ENCRYPTION_KEY`：至少 16 位独立离线留存的备份加密密钥（**与登录密码分开保存**）。
   - （可选）`TELEGRAM_BOT_TOKEN` 与 `TELEGRAM_WEBHOOK_SECRET`：不配置仍可纯后台闭环运行。若通过页面保存 Bot 凭据，先在 Worker Settings → Variables and Secrets 添加独立高熵 `TELEGRAM_CREDENTIALS_KEY`（至少 32 个字符，稳定保留）。旧 v1 密文不再自动解密，保留原记录，配置新密钥后在通知页重新输入原 Bot Token、保存并验证 Webhook。勿删除原有配置作为迁移步骤。
5. **绑定 Cloudflare Workers Builds（GitHub 原生集成）**：
   - 生产分支设为 `main`；Build 命令由 Cloudflare Workers Builds 自动执行（静态资产 + Worker 单体部署）。
6. **合并通过门禁的 `dev` 至 `main` 并完成首次初始化**：
   - 访问部署域名 `/`，凭 `ADMIN_BOOTSTRAP_SECRET` 设置单管理员高强度密码。
   - 若启用 Telegram Bot：设置 Telegram Webhook 指向 `https://<your-worker>/telegram/webhook` 并传入 `secret_token = TELEGRAM_WEBHOOK_SECRET`；在「通知与调度」生成一次性 `/bind` 码私聊 Bot 完成单管理员绑定。

---

## 3. 日常兼容代码升级 vs 受控 Schema 迁移

### 3.1 纯兼容代码升级（无新迁移文件）
1. 在 `dev` 完成开发并通过 `npm run check`。
2. 人工审核后合并 `dev` → `main`。
3. Cloudflare Workers Builds 自动触发云端构建与发布；检查「系统设置 → 运维状态」确认 `appVersion` 与 `/api/v1/health` 返回 `200 ok`。

### 3.2 包含数据库 Schema 变更的受控升级（`D242 / D243 / D261`）
1. **停止写入与下载备份**：在 Web「系统设置 → 安全与维护」输入管理员密码开启**只读维护模式**，并导出最新 `.nxbk` 全量加密备份。
2. **保存 D1 回滚点**：确认 D1 Time Travel 当前时间点（Free 版保留近期窗口）及离线 `.nxbk` 备份校验通过。
3. **单操作者部署侧顺序迁移**：
   ```bash
   npx wrangler d1 migrations apply nexsub-db --remote
   ```
   确认迁移成功、无错误后，再将已同步更新 `EXPECTED_SCHEMA_VERSION` 的稳定代码合并至 `main` 触发 Workers Builds。
4. **云端冒烟与解除维护**：确认云端构建成功、`health` 返回 `maintenance`（Schema 版本匹配），再由管理员登录退出维护模式并恢复自动化调度。
   - 若云端构建失败：**禁止强行修改生产库回退**；保持维护模式，在 `dev` 修复兼容代码后重新合并 `main` 发布。

---

## 4. 全量加密备份与替换式恢复 / 跨账户迁移

1. **备份内容与密钥独立性**：
   - `.nxbk` 备份包使用 `PBKDF2-SHA256`（100,000 次迭代）+ `AES-256-GCM` 加密 PKZIP 容器（内含 `manifest.json`、`data.json`、`qr_assets.json`），不含登录密码哈希、会话、部署密钥、短期日志或 `outbox_events`。
2. **停止旧实例再恢复（防双写）**：
   - 跨账户迁移或原地替换前，先将旧实例切换至**只读维护模式**并暂停自动化。
   - 在新实例完成初始化后，进入「系统设置 → 全量加密备份与恢复」上传 `.nxbk` 并预览校验清单、账单总额、流水余额。
   - 在维护模式开启后导出并确认保存当前完整备份包。选择该备份作为回滚点，输入当前管理员密码并勾选确认替换恢复。恢复失败时留在维护状态，使用已下载的回滚包或重试。
3. **恢复后处理（`AC-H06 / D213 / D259`）**：
   - 系统自动递增 `runtime_epoch`（所有旧代次群按钮立即作废），**不自动重放任何历史通知**，且恢复完成后**保持只读维护与暂停自动化状态**。
   - 管理员核对备份点之后新发生的真实收付款/余额并手工补录，重新核对 Telegram Bot/群绑定后，手动退出维护模式并恢复自动化。

---

## 5. Worker 回滚与故障处置

- **代码异常但 Schema 兼容**：直接在 Cloudflare Workers 控制台使用 **Rollback Deployment** 回滚到上一稳定版本，**不要回滚 D1 数据库**（避免丢失升级后产生的真实账务记录）。
- **恢复中途故障**：系统自动锁定 `restore_state = 'failed'`、`maintenance_mode = 1` 与 `automation_paused = 1` 防止半恢复上线；核对日志后重新执行校验并通过的 `.nxbk` 替换或利用 D1 Time Travel 恢复至恢复前时间点。
