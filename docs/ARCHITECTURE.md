# NexSub 技术架构
版本：1.0 · 2026-12-15 · 设计基线 D01–D279；未实现
技术选型为编制建议：TypeScript、Vue 3 + Vite、Hono、grammY（仅 Webhook）、D1 原生 SQL、Vitest。选择原则是轻量、Worker 原生兼容、可维护、可测试；具体版本在首阶段选定锁文件，不预设未来版本。未经用户确认不得替换部署路线。

## 1. 运行拓扑与代码布局
浏览器 → Workers Static Assets（SPA）/同源 Worker JSON API → 服务层 → 单 D1。
Telegram → /telegram/webhook → 鉴权/回调 → 同一服务层；业务事务写 Outbox → 同一 Worker scheduled handler → Telegram Bot API。单 Cron 默认每小时；管理员按需触发有界任务。无 R2/KV/Queues/DO 强依赖，无外部银行或价格/汇率/图标请求。
静态资产仅公开应用壳、图标及代码，不包括业务数据或二维码。敏感资源经认证 API；API、Webhook、初始化路由由 Worker 处理，不被 SPA fallback 吞掉。未知 API 404 JSON。
建议单 package（避免 monorepo 工具负担）：
- src/web/{views,components,api,stores}：展示、表单、局部刷新；不得实现账务/权限真相。
- src/worker/{http,auth,telegram,scheduler,db}：入口、边界适配、参数验证。
- src/domain/{subscriptions,cycles,billing,payments,accounts,members,reporting,notifications,backup}：纯计算/命令与编排；领域函数无 CF 全局依赖。
- migrations/ 顺序 SQL；tests/{unit,integration,fixtures}；public/icons/；docs/ 或根目录正式文档。
- wrangler 配置、package.json、lockfile、tsconfig；生产绑定 DB、ASSETS 及 Secrets 由部署配置提供。私库仍不可存密钥、真实 QR、数据导出。
不预先抽象多数据库/运行时；日期、金额、事务编排可单测，外部调用用薄适配器。

## 2. 数据契约（逻辑模型，具体 DDL 和索引由实施评审）
标识 UUID/等价稳定字符串；Telegram chat/user/message/topic ID 使用十进制字符串无损处理，兼顾负 chat ID。所有操作时间 UTC；账期按 ISO 本地 yyyy-MM-dd + 时区快照。不可变历史记录与可变配置分离。全部强制外键、NOT NULL/CHECK/UNIQUE（适用处），禁止级联删除历史账务。
| 表/聚合 | 主要字段及约束 |
|---|---|
| installation | schema_version、runtime_epoch、maintenance、automation_paused、restore_state；单例，部署恢复代次不复用 |
| owner_auth / sessions / auth_grants | KDF 参数及哈希、session token 哈希、过期/撤销、一次性初始化/恢复/绑定授权的哈希、期限与消费、限流桶；不在业务备份中 |
| preferences / reference_data | 全局时区、币种、规则、主题；平台、分类、地区、币种精度、图标、排序/停用；稳定种子键，插入缺项 |
| exchange_rate | from/to、十进制定点比率文本、有效时点、来源；历史资金引用或快照保存 |
| member / tg_identity | 内部ID、别名、归档；唯一 tg_user_id，当前昵称等最小字段，显式绑定 |
| subscription | 平台/类别、类型、计费方式、价款/币种、账号标识、地区、渠道/账户、续费模式、状态及配置版本 |
| car | subscription_id UNIQUE、总容量、自留、预留、停用、车默认价/周期/通知、信任模式、目标关联，版本；占用由关系计算 |
| membership | car_id/member_id、有效起止日期、实际账号/备注、覆盖价/币种/周期、状态、版本；同车同成员有效区间不可重叠；上下车平台操作状态 |
| cycle_schedule / cycle_revision | 主体类型+ID、初始锚点、周期单位/数、下一起始、状态；每次未来生效修订记录及价格核对结果；不覆盖已生成期 |
| bill_batch | 合租车、开始日、币种、截止/目标/时机规则快照、主题快照、版本、状态；唯一兼容分组键；聚合金额从明细派生 |
| bill | direction、subject_id/type、start/end、occurrence_key（主体+服务期标识/一次性键，跨修订不重复）、issue/due、原始最小单位金额/币种、状态、快照、version；UNIQUE(subject_type,subject_id,occurrence_key)；防重不依赖通知或付款日 |
| bill_adjustment | bill_id、signed amount、原因、操作者、命令键、发生时间；不可覆写原金额 |
| payment_claim | bill/member/actor、申报金额、状态 pending/accepted/rejected、来源、时间、回调键；单次有效审核、同一账单避免重复开放申报 |
| settlement | bill_id、kind=payment/refund/correction、signed bill_minor、币种、来源、核实状态、发生时间、关联原交易、command_id；退款/冲销上限校验；原记账不删除 |
| cash_allocation | settlement_id、account_id 可空、signed account_minor、账户币种、可选本位成本/币种、汇率快照/手续费；关联核实只补对应资金影响，不复制结算；拆分如需明确审批 |
| channel / payment_account / qr_asset | 渠道、独立账户币种/余额开关/安全余量/状态；QR 原始字节、内容类型、尺寸、哈希、渠道、缓存 file_id；限制大小，不公开 |
| account_ledger / transfer | account_id、signed minor、kind、来源业务ID、发生时间、关联命令；划转双方及可选手续费原子提交；余额=有效流水求和，初始化亦为流水；唯一来源防复记 |
| telegram_target / discovery | bot identity、chat/topic、类型、群授权与可见性确认、成员发现信息、必要管理员绑定、登记过期；不存在账号密码 |
| message_binding / callback_token | bill_batch、chat/topic/message ID、期望版本/已同步版本、模板快照、代次；短随机 opaque token 映射动作及有效业务目标、版本/有效期；不放金额或私人资料在 payload |
| notification_rule / template | 固定适用范围、开关及安全参数、预定义变量；快照与可编辑配置分离 |
| outbox / job_lease / job_run | 事件键、版本、target、payload refs、可执行时间、尝试数、租约、last_error、结果未知/永久失败；稳定通知键；执行日志有界 |
| command_receipt / audit_event | request/idempotency key+作用域、输入摘要/结果引用、actor、理由、受影响ID、UTC时间；关键事实持久；禁止日志记录密码/敏感账号备注 |
| backup_record / import_batch | 格式版本、恢复点、时间、状态、计数/校验、结果引用、导入幂等键；不保存多个完整包于 D1 |
财务/首页查询是派生值，不新增重复收入/账单。索引：bill 主体/期、due/结算状态、batch；membership 车/生效区间；ledger account/date；settlement bill/date；outbox status,next_attempt；audit entity/date；TG唯一身份；所有列表有界分页。根据查询计划调优，避免全表扫描和 N+1；必要投影与事务同更新，并可从事实重算核对。

## 3. 金额、账期与事务不变量
金额单位按币种精度（ISO 标准资料，种子含 CNY、USD、PHP、TRY、IDR、VND、HKD、EUR、TWD、INR）。API 接受整数十进制字符串或经安全整数验证的值；拒绝 NaN、溢出、非对应精度；所有运算使用整数/定点，不用 JS 浮点小数累计。明确金额最大可接受范围与 SQLite/JS 序列化兼容，在实现中统一校验。换算方向固定 1 from = rate to，记录日期/来源；非负换算以最近最小单位、半值向远离零舍入，负值反向对称；分摊最后区间承担差额。退款反向对应原交易资金，不以新汇率重算历史。
金额规则详见 PRD §5：原金额不可改、最终额>=0、0<=净结算<=最终额，作废已结清资金影响。真实退款 vs 纠错独立；合并调整+退款同一个命令。来源：actual/manual_verified、self_reported、inferred，核实状态另列；未分配没有账户流水。礼品卡参考成本不影响已确认成本。
日历按原始锚点计算第 n 期；每个主体一次性或起始期键全生命周期唯一，配置修订不使同 start 重复。已出账/计划下车冲突呈人工调整；新版本不能重叠自动收费区间。
**D1 写入设计：** 每个命令（付款、审核、冲销、调整、划转、席位占用、出账、恢复授权）携稳定 command key、预期实体版本与条件。业务 SQL 在同一 D1 batch 内事务提交；不同调用/请求之间不假定有事务。不得读余额后无条件插入；确保条件不满足时整批确实失败（例如约束保护的校验/guard 语句故意令 CHECK/UNIQUE 失败，而非仅 UPDATE 0 行后继续）。需实现经过测试的 guard 模式、并发与回滚，失败后重读返回 409/幂等已有结果；相同 key 不同请求摘要拒绝。业务记录、资金流水、关键审计、Outbox 一起提交。生成批次与明细可按有界业务原子单元推进，未完成批次不发送。D1 实际接口行为必须以集成测试验证，不能用 mock 代替事务证明。
串行化租约不能代替账务约束。关键防重 receipt/业务唯一键长期保存，普通请求日志可30天清理。批量确认逐账单原子且展示部分失败，不承诺整个任意大批次是一个事务。

## 4. API 边界（契约草案，后续固定 OpenAPI 或类型定义）
同源 /api/v1，JSON，认证 cookie + CSRF token（变更），只接受严格 schema 字段。分页 cursor/limit，响应 data/error(code,message,requestId)、分页信息；金额字段币种+minor、日期+时区有明确语义。错误：400 bad input、401 未登录、403 权限/CSRF、404 不存在、409 冲突/重复不同载荷、422 业务不可处理、429 限流、503 维护/依赖故障。安全失败不泄露细节。
| 域 | 典型资源与命令 |
|---|---|
| auth | POST /setup、/login、/logout、/recover、/password、/sessions/revoke；GET /session |
| subscriptions | GET/POST /subscriptions，PATCH /subscriptions/:id；POST /:id/pause、/resume、/archive、/issue |
| cars/members | /cars、/members、/cars/:id/memberships；POST 下车/确认平台操作、显式绑定；GET 席位预览 |
| bills | GET /bills、/bill-batches、/bills/:id；POST /bills/:id/payments、/adjustments、/void、/refunds、/corrections；/claims/:id/accept 或 reject；/bills/bulk-confirm |
| accounts | /channels、/accounts、/qr-assets；POST /accounts/:id/recharge、/adjust；/transfers；GET /accounts/:id/ledger、/forecast；/payments/:id/reconcile |
| reports | GET /reports/summary、/trend、/forecast、/dashboard、/agenda，按窗口分页/过滤 |
| telegram/notify | /telegram/targets、/discovery、/binding、/diagnostics、/test；/notification-rules、/templates、/message-jobs/:id/retry |
| settings/data/ops | /settings、/reference-data、/rates；/imports/preview、/commit、/exports；/backups、/restore/preview、/restore/commit；/ops/status、/maintenance、/automation、/jobs/run、/diagnostics |
生产 webhook 独立 /telegram/webhook（仅 POST）；不接受后台 Cookie 作为 webhook 授权。外部未配置时返回清晰未配置状态。只读维护除诊断、授权维护/恢复和必要认证外拒绝所有业务写入。所有重要/危险操作服务器端重新验证身份、明确确认、记录审计；不靠 UI 隐藏权限。

## 5. 安全及隐私
首次初始化必须持部署侧独立随机 secret 授权，期限与使用后失效；禁止默认密码。高强度密码、成熟密码 KDF（可使用 Worker 原生 WebCrypto 支持的成熟方案，算法参数据安全基线选定，真正云端测量；不得为 CPU 预算随意减弱）。服务端存会话 token 摘要，Cookie Secure、HttpOnly、SameSite，默认7天；登录失败限流持久化、请求来源与 CSRF 防护，改密原子撤销会话。恢复需部署侧一次性凭据，失效后重置；恢复包密钥独立。跨站、伪造头部、无有效身份一律拒绝。禁止返回密钥和真实备注到日志/TG；CSV 防公式注入；安全转义 TG 文本、模板无任意代码/HTML。QR 文件验证类型/大小，私有认证下载；浏览器合图，避免 Worker 图像处理。
Bot Token/Webhook Secret/初始化恢复授权/备份密钥等存 Cloudflare Secrets。TLS、同源访问、严格权限、无开放注册；运维诊断仅管理员；TG 管理员的审核能力不等于后台登录。回调 payload 仅不透明短 token，满足 Bot API callback_data 上限（1–64 bytes），服务端查目标、消息、成员、账单、动作、代次、版本，核实 update.from.id；同群名单明确确认。用户点击旧版按钮时拒绝或提示刷新，不重复入账；对已经完成同一动作返回已处理，不二次记账。Webhook 验证 X-Telegram-Bot-Api-Secret-Token，恒时比较。仅必要 allowed_updates，不处理普通聊天；按实际必要权限发现群/成员与置顶，不做 Userbot。

## 6. 调度与消息可靠性
统一 scheduled 处理：1) 核实运行状态、schema、租约；2) 到期账单/自动推定；3) 续费/余额/收款待办及 outbox；4) 较低优先级汇总、可选备份、日志清理。默认每小时，日常09:00本地触发需按时区换算；准确时间容忍按小时调度，不许承诺秒级。租约有期限、抢占用原子 CAS/guard；分页游标和有界批次、执行预算；超限延后非核心，故障漏账补偿，主动暂停不补。心跳超过两个周期异常；维护态阻断业务写。
Outbox 持久状态 pending/leased/sent/retry/unknown/dead，按目标串行+版本，消息编辑用最新已提交快照，不能让旧版本写回最终显示；旧操作仍在网络中时避免并行覆盖，必要时重新同步最新版。外部超时发送结果未知（尤其新消息）不盲目重发，管理员核对；明确失败按退避+retry_after，默认最多5次；永久错误直接人工。记账成功不回滚。群账单模板快照、原消息 ID 与 QR 缓存；图文超长降级不截信息；移除全部结清按钮，置顶仅管理自有消息。
静态资产优先直接服务；API 查询按需和有限分页；无全量请求日志、每页刷新实时轮询、账户级额度伪估算。免费限制按实际账户共享使用核对，Cloudflare 控制台是凭据；真实运行记录 CPU、D1 行读写、容量/请求、云构建；不能安全运行则不宣布上线。

## 7. 备份、恢复、迁移与发布
全量加密包建议 ZIP 容器内版本化 JSON+原始 QR+manifest（schema/格式/快照时间/记录数/各文件校验），采用成熟认证加密方案；密钥独立（Secrets 和用户离线副本），不与文件同传；完整校验后发布。维护窗口冻结所有业务写入，包括 Bot/Cron，分页一致导出；若实现可靠一致快照可替代。大包/CPU/网络超限明确失败，提供受控部署侧导出备选并校验一致性、加密，不能交付半包。备份业务关系、历史资金、快照、规则、身份及必要消息关联、持续幂等事实；不含 secrets、密码哈希、会话、短期日志、可重建 Outbox。默认手工、可选每日/每周自动私聊备份；发送成功才记送达，独立留存并测试密钥。D1 Time Travel 免费短期7天（以实际控制台文档为准），不是异地备份。
替换式恢复：先预览校验格式/关系/资产/数值/唯一键；管理员重新验证、建立备份/恢复点，旧实例停止所有业务写入；新实例维护态；恢复仅新空库或受控替换。不假定 D1 跨批事务可用，必须有已验证回滚点、恢复状态机及完成门禁，任何部分写入期间不能上线。生成独立新 epoch（不从备份沿用），重新配置安全/Secrets/绑定，核对账期、余额、真实发生但晚于备份点资金，明确处理差额，默认不重新发送历史通知，旧按钮全部失效。跨账户仅一个写入者。
发布：dev → 只检查 CI → 人工合并 main → Cloudflare Workers Builds 安装依赖、生产 build、自动部署。默认禁常驻预览及生产资源绑定；GitHub 不 build/deploy、本地不生产 build；测试转译允许且不留发布产物。单纯兼容代码通过门禁后可自动发布。包含 migration 时需批准，在 main 合并前进入维护、停业务/任务、保存验证恢复点、单操作者部署侧执行顺序迁移（D1 migration 工具/控制台），旧代码兼容新 schema 或启动失败关闭，确认版本契约后合并 main；云构建成功且冒烟检查才解除维护。若需破坏性迁移优先 expand/contract；不得在请求入口执行迁移。schema 版本范围在 Worker 写入口、Webhook/Scheduled 共用门禁；版本不匹配拒绝写而非尝试补表。Worker 回滚不回滚 D1，优先兼容旧代码/前向修复；数据恢复另经批准并保全新增资金数据。记录 tag、SHA、schema 版本、构建结果、人工验收。
## 8. 官方参考（沿用交叉审查 2026-12-15 核查）
- https://developers.cloudflare.com/workers/platform/limits/
- https://developers.cloudflare.com/d1/platform/limits/
- https://developers.cloudflare.com/d1/platform/pricing/
- https://developers.cloudflare.com/d1/worker-api/d1-database/ （batch）
- https://developers.cloudflare.com/workers/ci-cd/builds/git-integration/
- https://developers.cloudflare.com/workers/ci-cd/builds/build-branches/
- https://developers.cloudflare.com/workers/ci-cd/builds/limits-and-pricing/
- https://developers.cloudflare.com/d1/reference/migrations/
- https://developers.cloudflare.com/d1/reference/time-travel/
- https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/
- https://core.telegram.org/bots/api
实际账户配额、KDF 性能、文件处理与构建配置未实测；本文件定义目标和阻断标准，不构成运行保证。
