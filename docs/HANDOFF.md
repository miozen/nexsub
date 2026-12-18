# NexSub 跨设备接力指南（Handoff）

> 更新日期：2026-12-18 · 适用任何新电脑或新会话直接接续开发与上线验收。  
> 开始改代码前，请先阅读 [AGENTS.md](../AGENTS.md)、[DECISIONS.md](DECISIONS.md)（重点看末尾 D280–D288 后追加优先决策）与 [UI_TERMINOLOGY_AND_UX_GUIDE.md](UI_TERMINOLOGY_AND_UX_GUIDE.md)。

---

## 1. 当前项目真实状态快照

- **代码阶段**：S01.1–S06 全量核心功能已开发并合入 `main` 上线实测；随后围绕真实使用反馈完成了业务精简（Schema 升至 `v9`）与全站前端 UI/术语改造（已完成 6/8 页面与全站侧边栏壳层）。
- **分支与仓库**：
  - GitHub 仓库：`https://github.com/miozen/nexsub`（若本地 HTTPS/SSH 22 端口受限，可使用 `ssh://git@ssh.github.com:443/miozen/nexsub.git`）。
  - `dev`：日常开发分支（所有改动先在 `dev` 提交并通过检查）。
  - `main`：生产稳定分支，绑定 **Cloudflare Workers Builds GitHub 原生集成**，合入推送即在云端自动打包并部署 Worker + Static Assets。
- **运行架构与线上资源**：
  - 单 Cloudflare Worker（`nexsub`，兼容日期 `2026-12-08`）+ Worker Static Assets + 单 D1 数据库（`nexsub-db`，`database_id`: `60cf9e6d-b511-441c-be04-dd409011d8c3`）+ 单 Cron（`0 * * * *`）。
  - 数据库当前迁移：`migrations/0001` ～ `0009`（`EXPECTED_SCHEMA_VERSION = "9"`），配置在 [wrangler.jsonc](../wrangler.jsonc)。

---

## 2. 新电脑快速起手与门禁命令

1. **拉取代码并安装依赖**：
   ```bash
   git clone https://github.com/miozen/nexsub.git
   cd nexsub
   git checkout dev
   npm ci
   ```
2. **本地环境变量（仅本地调试需要，切勿提交 `.dev.vars`）**：
   ```bash
   cp .dev.vars.example .dev.vars
   ```
3. **提交前必须全绿通过的本地门禁**：
   ```bash
   npm run check && test ! -d dist
   ```
   该命令依次执行 `eslint .`、`tsc --noEmit`（worker / test / web）与 `vitest run`（共 20 个测试文件 / 81 个测试用例），并校验本地未生成生产构建目录 `dist/`。
4. **严格禁令（来自 [AGENTS.md](../AGENTS.md)）**：
   - **严禁**在本地或 GitHub Actions 执行 `npm run build`、`vite build`、`wrangler deploy` 或任何生产打包/发布。
   - **严禁**将真实业务数据、账号密码、Token、Secret、`.nxbk` 备份或 `.dev.vars` 提交到仓库。
   - **若新增 SQL 迁移文件**：必须同步更新 [wrangler.jsonc](../wrangler.jsonc) 的 `EXPECTED_SCHEMA_VERSION` 与测试期望版本，先取得用户明确批准并在生产 D1 执行 `npx wrangler d1 migrations apply nexsub-db --remote`，再将稳定代码合入 `main`。

---

## 3. 已确认的产品简化边界（切勿回退已砍掉的功能）

详见 [DECISIONS.md](DECISIONS.md) 末尾 `D280–D288`，核心要点如下：

1. **订阅与合租解耦（D282）**：订阅页不强绑业务类型，不展示「自动续费」勾选、「立即出账」按钮或「不保存银行卡密码」提示；未关联合租车且名下全部账单均已作废的订阅允许彻底删除（D281）。
2. **合租流程精简（D280 / D283）**：导航改名「合租」，页内分「我开的车」与「我上的车」双页签；我开的车简化为「总车位 + 车友席位」、支持独立账单日与独立周期、建车时一步登记合组成员；下车即结束，不生成「待移除平台账号」待办或二次勾选。
3. **资金模型简化（D284）**：采用收付款通用账户（保留 `balance_enabled` 默认开启、不区分收/付用途）；前端**刻意移除**独立「支付渠道录入」「账户间划转」与「礼品卡参考分摊计算器」；充值时按系统本位币 `baseCurrency` 选填实付金额并实时换算参考单价；收款二维码置顶且可独立上传/删除。
4. **不接在线自动汇率（D285）**：只保留手动参考汇率，不拉取外部汇率 API，历史快照永不重算。
5. **币种清单全站动态维护（D286）**：在「系统设置 → 基础资料」支持币种新增、弹窗编辑（名称/符号/排序）、停用/启用与安全删除未引用币种。
6. **统一 UI 架构与去重规则（D287 / D288）**：
   - 左侧边栏分组导航（带内置轻量 SVG 图标 `NavIcon.vue`，移动端自动收为抽屉）+ 品牌图标方案 C（[favicon.svg](../public/favicon.svg) 极简棱镜 N）；
   - 顶部紧急账单横幅（`BillReminderTicker.vue`）**仅提示最紧急项（已逾期或今明两天到期）**，与概览的 KPI / 近期日程（按日期分组）/ 待处理事项（高紧急度配主色实心按钮）明确分工去重；
   - 列表优先 + 右上角 `+ 新建...` 弹窗新增（支持 `Esc` / 遮罩 / `✕` 关闭）、分级悬浮提示 `FloatingNotice`（4s / 7s / 10s）、标准面值输入与 `{ showCode: true }` + `tabular-nums` 等宽数字。

---

## 4. 当前精确停点与下一步待办

1. **已完成（可直接上线验证）**：
   - 全局壳层与风格：左侧边栏 + 移动端抽屉 + 品牌 SVG Logo（方案 C）+ 深色令牌 + 表格与等宽数字；
   - 已完成 UI 与术语改造的 6 个页面：**概览**、**订阅**、**合租**、**账单**、**资金**、**财务**。
2. **下一步紧接着要做（尚未启动）**：
   - 对最后两个页面 **[NotificationsView.vue](../src/web/views/NotificationsView.vue)（通知与调度）** 与 **[SettingsView.vue](../src/web/views/SettingsView.vue)（系统设置）** 先做审查、列出术语/表单/交互整改清单与用户确认后再实施，并接入 `FloatingNotice` 与统一紧凑布局。
   - **注意**：如需给已梳理页面补齐精细加载骨架屏，待最后两页梳理完毕后再统一做一次全站微调即可。
3. **后续真实生产验收项**：
   - 如配置了 Telegram Bot（`TELEGRAM_BOT_TOKEN`、`TELEGRAM_WEBHOOK_SECRET`），在生产环境验证 `/bind`、群账单卡片与收款二维码合并发送、回调核销及管理员私聊备份投递；
   - 实测 `.nxbk` 全量加密备份导出与替换式恢复演练，以及 Cloudflare Workers Free / D1 真实额度表现。
