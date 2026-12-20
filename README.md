# NexSub

私人订阅及合租管理：维护订阅、车友合租与实际平台账号，自动出账、Telegram 群内付款确认、账户余额预测、轻量财务统计与续费提醒。不是收费或自动支付平台。单所有者使用，合租成员无需后台账号。

当前开发分支（2026-12-20）：S01–S06 核心闭环及后续 UI 改版，独立审查及第二轮定向整改涉及 Schema v12。生产迁移、云构建及真实验收仍须用户批准。

> 跨设备/新会话接力请先阅读：[docs/HANDOFF.md](docs/HANDOFF.md)

## 核心文档

| 文件 | 用途 |
|---|---|
| [docs/HANDOFF.md](docs/HANDOFF.md) | **当前进度快照、接力起手步骤与待办入口** |
| [AGENTS.md](AGENTS.md) | 所有协作者必须遵守的工程与安全硬约束 |
| [docs/DECISIONS.md](docs/DECISIONS.md) | D01–D302 确认决策（后追加优先） |
| [docs/UI_TERMINOLOGY_AND_UX_GUIDE.md](docs/UI_TERMINOLOGY_AND_UX_GUIDE.md) | 全站统一 UI 交互与专业中文术语规范 |
| [docs/PRODUCT_REQUIREMENTS.md](docs/PRODUCT_REQUIREMENTS.md) | 产品范围、菜单与业务流基线 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 技术架构、数据模型、API、事务与安全设计 |
| [docs/ACCEPTANCE_CONTRACT.md](docs/ACCEPTANCE_CONTRACT.md) | 核心验收合同与上线阻断项 |
| [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md) | S01–S06 历史分阶段计划 |
| [docs/operations/DEPLOYMENT_AND_ROLLBACK.md](docs/operations/DEPLOYMENT_AND_ROLLBACK.md) | 部署、受控迁移、`.nxbk` 备份恢复与回滚手册 |
| [docs/progress/](docs/progress) | S01.1–S06 各阶段实施与验收报告 |

## 快速开发与部署约定

最终财务核算使用人民币 CNY，外币账户保留原币流水与实际加权成本。周期订阅默认手动确认付款。Telegram 页面加密保存需要独立 Worker Secret `TELEGRAM_CREDENTIALS_KEY`（至少 32 个高熵字符）。备份恢复前须开启维护模式并下载、确认保存当前备份。

- **技术栈与运行环境**：TypeScript + Vue 3 + Vite + Hono + grammY，运行在 **Cloudflare Workers Free + 单 D1 (`nexsub-db`) + 单 Cron (`0 * * * *`) + Worker Static Assets**。Telegram Bot 可不配置。
- **GitHub 仓库与分支**：`https://github.com/miozen/nexsub`（`dev` 日常开发，`main` 仅合入通过门禁的稳定提交）。
- **本地与 CI 门禁**：
  ```bash
  # Node.js 22（与 GitHub CI 一致）
  npm ci
  npm run check && test ! -d dist
  ```
  `npm run check` 执行 ESLint、`tsc --noEmit`（worker / test / web）与 Vitest 单元测试及隔离 D1 集成/迁移测试。
- **生产构建与部署限制**：**禁止**在本地或 GitHub Actions 执行 `npm run build`、`vite build` 或 `wrangler deploy`；生产构建与部署**仅由 Cloudflare Workers Builds GitHub 原生集成监听 `main` 分支触发**。
- **Schema 升级**：涉及 `migrations/` 变更时，须先做好备份与维护态切换，人工批准后在部署侧执行 `npx wrangler d1 migrations apply nexsub-db --remote`，确认兼容后再合入 `main`。
