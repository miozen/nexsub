# NexSub 独立审查整改报告

## 1. 整改概况

| 项目 | 内容 |
|---|---|
| 日期 | 2026-12-20 |
| 基线 | `dev`，`84f4e6133dc7045092e69b3623ed5c5313a1c84c` |
| 起始工作区 | 存在未跟踪的原审查报告 `docs/NexSub-CODEX-AUDIT-REPORT.md`，已保留 |
| 范围 | NXS-AUD-001～017 全部定向处理，按 FIX-01、02、03、04 组织；未提交、未推送、未部署 |
| 决策 | D-A～D-G 对应追加 D296～D302，后追加优先；保留其余有效规则 |
| 运行环境 | Linux、Node.js 22.23.4、既有 npm 依赖、Vitest Worker/D1 隔离实例及合成数据 |
| 数据库 | 增量迁移 `0011_audit_qr_composite.sql`，开发 schema v11；生产迁移未执行 |

本轮保持单 Cloudflare Worker、D1、单 Cron、已有原子事务与 Outbox。用户授权覆盖四组整改。未增加运行依赖、外部队列、锁服务、缓存或收费基础设施。正式验收仍需用户批准后按现有发布流程完成。

## 2. 原审查问题逐项结果

状态定义为 FIXED（已整改并验证）、ALREADY_FIXED（原实现已修复且本轮验证）、PARTIAL（仍有部分整改工作）、NOT_VERIFIED（代码已处理、验证证据不足）、BLOCKED（需确认的阻塞）、RETAINED（核实后保留）。表中等级来自原审查报告，不进行重新定级。FIXED 指本轮隔离环境及明确测试范围，并不表示已在生产发布或全部真实操作验收通过。

| 编号 | 原等级 | 原问题 | 当前状态 |
|---|---|---|---|
| NXS-AUD-001 | P0 | 并发部分付款覆盖账单汇总 | FIXED |
| NXS-AUD-002 | P0 | 恢复前回滚点只有记录 | FIXED |
| NXS-AUD-003 | P1 | 跨币及历史成本错误 | FIXED |
| NXS-AUD-004 | P1 | 退款/冲销资金与原成本关联不完整 | NOT_VERIFIED |
| NXS-AUD-005 | P1 | 出账执行异常被吞掉 | FIXED |
| NXS-AUD-006 | P1 | Telegram 直接同步与队列竞争 | FIXED |
| NXS-AUD-007 | P1 | 历史查询截断且批次合计不完整 | FIXED |
| NXS-AUD-008 | P1 | 资金及财务未来预测缺失 | FIXED |
| NXS-AUD-009 | P1 | 跨表备份与恢复执行态不一致 | FIXED |
| NXS-AUD-010 | P1 | 自动付款推定默认和适用范围错误 | FIXED |
| NXS-AUD-011 | P1 | 已退出成员漏补有效历史账期 | FIXED |
| NXS-AUD-012 | P2 | 一步建车中途失败留下不明确的结果 | NOT_VERIFIED |
| NXS-AUD-013 | P2 | 多二维码只发送第一张 | NOT_VERIFIED |
| NXS-AUD-014 | P1 | 数据库 Bot 凭据缺少独立密钥 | FIXED |
| NXS-AUD-015 | P2 | 预测与统计重复读全历史 | NOT_VERIFIED |
| NXS-AUD-016 | P3 | 项目文档与运行环境不同步 | FIXED |
| NXS-AUD-017 | P1 | Telegram 旧按钮错误结算与未绑定申报 | FIXED |

合计 FIXED 13、NOT_VERIFIED 4，其他状态 0。具体限制详见以下各项。两个 P0 的原根因均已在代码与隔离 D1 测试中处理，仍需上线前真实恢复演练及历史数据核查。

### NXS-AUD-001（P0）

- 根因：账单净额在事务外读取和计算，guard 仅按可选的前端预期版本比较，两个未超剩余金额的并发部分付款均可写入旧投影。
- 整改：付款、退款、调整、审核、申报及作废在事务时比较实际计算版本，并维持命令回执与明细、账单、流水、审计、Outbox 的原子事务。外币消费成本快照计算也使用账户版本防并发。
- 文件：`src/worker/db/settlements.ts`、`tests/integration/s03-settlements-concurrency.test.ts`。
- 验证：原合成应收 3000 的 1000+1000 并发复现已经重建，断言账单净额与结算明细 SUM、剩余金额一致。存在合法冲突时由调用者刷新重试；同一命令键重放和故障注入仍在原测试中。PASS。
- 状态：**FIXED**。真实库可能已经存在旧版本留下的数据差异，见第 6 节检测方法。

### NXS-AUD-002（P0）

- 根因：原恢复在内存生成快照后仅保留元数据 ID，且生成失败仍进入替换。
- 整改：服务端要求恢复前已开启维护模式，并引用本 epoch、本维护窗口实际生成的手工下载备份记录；无合格回滚点直接失败。前端下载后记住备份 ID，恢复时确认文件已保存，刷新也可从备份记录选择。失败重试可引用同次失败恢复的原回滚记录。原子替换失败仍留原业务数据和维护态。
- 文件：`src/worker/db/backup.ts`、`src/worker/http/routesBackup.ts`、`src/web/api/s06.ts`、`src/web/views/SettingsView.vue`。
- 验证：S06 隔离恢复测试先确认没有 checkpoint 的恢复被拒绝；实际生成可下载字节后做中途故障注入及成功重试，验证原数据、恢复状态和新 epoch。PASS。用户文件下载及离线保存仍需交互验收。
- 状态：**FIXED**。

### NXS-AUD-003（P1）

- 根因：原历史财务可能直接使用当前参考/加权汇率，账户为 CNY 时仍按账单原币转换；消费成本使用近似小数汇率，同一历史记录的本位币分摊存在尾差。
- 整改：固定财务本位币 CNY，原币账单与流水保持。CNY 账户按真实扣款，外币账户按恰当的整数成本池比例锁定已知成本，参考汇率仅进入预测；历史缺失不补造。使用累计日分摊保证不同查询窗口的舍入结果一致；现金日按系统时区计算。账户流水记录校准和转换成本，资金页可见当前原币余额、CNY 剩余成本及加权汇率。
- 文件：`src/domain/accounts/weightedRate.ts`、`src/domain/reporting/finance.ts`、`src/worker/db/weightedRates.ts`、`settlements.ts`、`accounts.ts`、`reports.ts`、`settings.ts`、`src/web/views/FundsView.vue`、`FinanceView.vue`。
- 验证：新增真实 D1 的 PHP 多次充值/500 PHP 消费/再充值及校准链路；560 元成本池、消费 70 元、后续 650 元/4500 PHP 和 0.144444 的示例有断言。独立跨币账单 CNY 付款实际成本在参考汇率变化后保持；gift card 消费和原币/本位币分离集成验证。PASS。
- 状态：**FIXED**。历史无 CNY 快照的外币结算可能呈现未知，这是用户确认的核算边界。

### NXS-AUD-004（P1）

- 根因：退款没有强关联原支付记录，默认没选原账户，成本和手续费缺少反向记录，旧记录的部分退款上限不足。
- 整改：界面自动带出可选择的原交易和账户；后端核对本账单原付款及已反向金额，分配原资金及 CNY 成本，最后部分补余量。纠错必须按原账户和原金额比例；真实退款支持填写实际资金金额、人民币金额及费用，保留原结算关联。原外币消费退款恢复对应成本，CNY 退款按实际资金金额。核实已分配资金的结算不得换账户或更改已记金额，差异应纠错。涉及无法明确归属的旧多笔付款退款，阻止继续误退，待人工核对。
- 文件：`src/worker/db/settlements.ts`、`reports.ts`、`src/worker/http/routesBills.ts`、`src/web/api/s03.ts`、`src/web/views/BillsView.vue`。
- 验证：原 AC-H04 故障回滚、CNY 退款减免/纠错，以及新增外币 20% 真实退款/剩余冲销并恢复原始成本池的测试 PASS。尚未独立组合同币与跨币真实退款手续费、历史无关联多笔退款以及实际退款差额的全部分支。界面原交易选择未在浏览器点击。
- 状态：**NOT_VERIFIED**。已实施根因修复，但应在定向复审时补齐上述实际退款及历史边界，避免把代表性测试当作全分支验收。

### NXS-AUD-005（P1）

- 根因：`issueDueBills` 无条件吞掉 SQL 错误。
- 整改：仅将可确认的约束及版本已改变处理为并发跳过；真正执行异常抛出，由现有调度任务错误状态记录，下次继续未推进周期。
- 文件：`src/worker/db/bills.ts`、`src/worker/scheduler/runner.ts`。
- 验证：隔离 D1 临时 trigger 模拟真实出账写失败，明确拒绝；解除故障后同一周期重试只生成一笔。PASS。
- 状态：**FIXED**。实际 Cloudflare 配额拒绝尚未触发。

### NXS-AUD-006（P1）

- 根因：Webhook 直接修改群消息并将整批 pending/retry 标为 sent，避开队列和版本串行化。
- 整改：Webhook 保留即时 callback 答复，随后通过现有 Outbox 同步；全部群批次同步入口使用现有 D1 job lease 串行。失败保留队列状态，外部结果未知及已经部分发送的消息进入核对，避免自动盲目重发。移除了 webhook 全批次标 sent。
- 文件：`src/worker/telegram/webhook.ts`、`batchSync.ts`、`src/worker/http/routesTelegram.ts`。
- 验证：隔离双击、审核流、同批次两个并发同步（一条 sent，一条 retryable）、原消息更新及模拟 Telegram 错误重试场景。PASS。真实 Telegram 的网络长延迟与权限变化、长名单编辑表现仍待实测。
- 状态：**FIXED**（本地同步竞争与业务队列边界）。

### NXS-AUD-007（P1）

- 根因：历史列表默认 100 条后只在前端过滤；批次从全局最多 200 个明细计算。
- 整改：账单提供服务端方向、业务类型、状态、排序与分页查询，列表加载更多；批次也可分页，独立查询每页返回批次的全部明细再计算合计。直接打开概览传入的账单 ID 不再要求记录在首屏。
- 文件：`src/worker/db/bills.ts`、`routesSubscriptions.ts`、`src/web/api/s02.ts`、`src/web/views/BillsView.vue`。
- 验证：新增 206 笔应收的隔离 D1 用例，分三页 100/100/6 无遗漏，批次笔数与总剩余 618000 正确。PASS。
- 状态：**FIXED**。

### NXS-AUD-008（P1）

- 根因：财务预测仅从 next_index 开始，未纳入已出账未结清，计划下车未截断，固定 36/24 期上限会截断短周期。
- 整改：财务预测合并现存剩余款、有效未来计划及账期唯一键，按截止日期入窗；未生成的退出后账期不计，已出账不重复、已结清/作废不计。资金预测按账户过滤待付及计划，扩展短周期处理上限，预计收入单列。实际过去成本与预测参考折算分开。
- 文件：`src/worker/db/reports.ts`、`accounts.ts`。
- 验证：已有 500 PHP 余额/379+239 支出缺口、充值后缺口减少及结清去重通过；新增日付两个月窗口的已生成和未生成周期合计与日数一致。PASS。
- 状态：**FIXED**。保留每主体 1000 期的防护上限，超长历史停机导致预测需计算超过此范围的情形未专项动态测试。

### NXS-AUD-009（P1）

- 根因：备份多个独立读取，维护状态只在请求入口检查，无法保证之前已进入的请求停止写入。
- 整改：业务表、二维码与安装元数据统一在一个 D1 batch 内读取，确认 epoch/schema；恢复包验证核心账单与结算合计。写侧在 D1 batch 内检查运行 epoch、维护状态与 schema，对 HTTP 业务、Cron、Webhook 共用。恢复抢占状态并在原子批中替换，重置也约束 epoch/恢复状态，未完成恢复不能正常退出维护。
- 文件：`src/worker/db/backup.ts`、`installation.ts`、`src/domain/backup/cryptoZip.ts`、`src/worker/http/guards.ts`、`scheduler/runner.ts`、`telegram/webhook.ts`。
- 验证：隔离 D1 测试实际持有旧 admitted 数据库访问对象，开启维护后写失败，修改 epoch 后也失败；原恢复事务、故障注入、新代次旧 token 测试 PASS。
- 状态：**FIXED**（本地事务门禁）。旧生产 Worker 跨实例隔离依赖正式迁移部署时停止旧写入，未经授权未实测。

### NXS-AUD-010（P1）

- 根因：周期订阅默认 auto_renew=true，调度直接推定付款，不充分检查账户与成本。
- 整改：遵循 D296，默认关闭；订阅新增/编辑允许主动选择推定，已有配置不批量覆盖。调度和结算服务检查活跃订阅、账户类型、币种、余额及实际成本条件，礼品卡、不确定资金与成本留待人工，推定失败有部分失败反馈。
- 文件：`src/worker/db/subscriptions.ts`、`settlements.ts`、`src/worker/scheduler/runner.ts`、`src/web/views/SubscriptionsView.vue`、`CarsMembersView.vue`。
- 验证：隔离 D1 创建默认月付、显式启用的礼品卡月付、显式启用的普通付款账户月付，共 3 账单，仅后一笔推定结算；已有配置不变。PASS。
- 状态：**FIXED**。

### NXS-AUD-011（P1）

- 根因：成员退出后直接结束 schedule，调度每次最多处理有限期数，余下退出前合法应收永久漏账。
- 整改：席位可立即释放，历史 schedule 保持可补至退出边界；达到批次限制仍保留可补状态，已输出期键依旧唯一，结束后不再新出账。
- 文件：`src/worker/db/cars.ts`、`bills.ts`。
- 验证：隔离日付成员退出前 20 个有效周期，单次 limit=12，三次补账后数量 20、末期为退出前一天，无重复或退出后新账。PASS。
- 状态：**FIXED**。

### NXS-AUD-012（P2）

- 根因：建车、建档、加入为多条请求，中途报错后仍可能留下已创建车及部分成员；TG 建档与绑定分步可能产生孤立档案。
- 整改：保留简单分步界面，失败刷新识别已创建车，明确显示已完成数量并进入该车编辑补齐成员，避免重复创建车。成员创建支持稳定命令键，并在原 D1 batch 中原子创建及绑定 Telegram 身份，重复请求返回原成员。合租新建草稿传稳定键。
- 文件：`src/worker/db/members.ts`、`src/worker/http/routesCarsMembers.ts`、`src/web/api/s02.ts`、`src/web/views/CarsMembersView.vue`。
- 验证：同一成员创建命令并发两次只产生一个成员且绑定同一 TG ID，PASS。真实浏览器中断、编辑弹窗保留/重新选择失败成员和不同网络时序尚未操作。
- 状态：**NOT_VERIFIED**。

### NXS-AUD-013（P2）

- 根因：配置多个 QR 时发送与预览只使用第一个，旧资产在新的合图中无法区分。
- 整改：沿用浏览器 Canvas 合图，选中多资源时生成合图资产并单独保存引用，原始二维码 ID 全部保留，替换旧合图时尝试清理旧生成物。旧多二维码配置没有合图时，通知和模拟预览逐张附加原图。已经部分发送后失败进入待核对状态。
- 文件：`src/web/views/NotificationsView.vue`、`src/worker/db/telegram.ts`、`accounts.ts`、`src/worker/telegram/batchSync.ts`、增量迁移 0011。
- 验证：隔离 Telegram 模拟传输覆盖旧 file_id 失效后的二进制回退及多个原图发送；v10→v11 增量迁移 PASS。浏览器合图的像素质量、扫描识别效果、真实 Telegram 压缩和长名单重新编辑未实测。长群名单现有首段刷新/照片 caption 长度限制仍需专项审看。
- 状态：**NOT_VERIFIED**。

### NXS-AUD-014（P1）

- 根因：旧 v1 密文使用可能随意变化的密码或数据库创建时间派生密钥。
- 整改：页面保存仅使用独立 `TELEGRAM_CREDENTIALS_KEY`，AES-GCM 随机 IV，存库 v2 格式。无法解密旧记录时保留原密文、提示重新录入，环境变量一对 Token/Secret 仍可独立使用；更换不同 Bot 时生成新 Secret。应用备份仍排除 Bot secrets。
- 文件：`src/worker/db/telegram.ts`、`env.ts`、`src/web/views/NotificationsView.vue`、`.dev.vars.example`、现有文档。
- 验证：无独立 key 禁止存库、Legacy 密文保留、独立 key 可重新保存并解密且不依赖备份/初始化密钥，新增 D1 测试 PASS。真实凭据未访问、未迁移。
- 状态：**FIXED**。使用页面配置 Bot 的生产实例需要用户在授权发布窗口准备新 Secret 及原 Token，见第 6 节。

### NXS-AUD-015（P2）

- 根因：每个账户预测读取所有账户及无关应付；财务查询多次读取全部历史及参考汇率。
- 整改：预测查询限定当前账户与未分配款项；财务结算与充值按报告窗口及过滤条件查询，复用有效汇率结果；加权消费按单账户流水读取，资金余额成本在需要的页面主动查询。新增轻量账单历史索引，既有索引保留。
- 文件：`src/worker/db/accounts.ts`、`reports.ts`、`weightedRates.ts`、`migrations/0011_audit_qr_composite.sql`。
- 验证：隔离财务、资金预测、分页与迁移测试 PASS。没有进行实际长期数据量的 SQL 行读取/CPU 观测；账号级加权总额仍按需要读取历史流水，以保持正确性。
- 状态：**NOT_VERIFIED**，已减少明确重复查询，但不能确认免费额度实际收益。

### NXS-AUD-016（P3）

- 根因：README、接力指南、部署说明的 schema、决策范围及 Node 环境早于当前代码。
- 整改：同步 Node.js 22、开发 schema v11、D296–D302、人工恢复前备份及独立 Telegram Secret 步骤。历史实施报告保持其历史属性。
- 文件：`AGENTS.md`、`README.md`、`docs/DECISIONS.md`、`docs/HANDOFF.md`、`docs/operations/DEPLOYMENT_AND_ROLLBACK.md`、`.dev.vars.example`。
- 验证：对照 `wrangler.jsonc`、schema 常量、0011 文件、CI Node 22 和实际 Node 22 测试。文档核对 PASS。
- 状态：**FIXED**。

### NXS-AUD-017（P1）

- 根因：callback token 存有 expected_version 但结算时未使用，部分首次申报依赖外围身份判断。
- 整改：付款 callback 核对群消息与当前车目标、账单批次、成员、实际 TG ID、业务版本和 epoch；在结算命令及其事务中执行版本/身份守卫，已处理 callback 命令回执仍可幂等返回。未绑定成员首次申报强制复核，后台列示申报者 TG ID 与显示资料，管理员核准时绑定并校验身份仍未冲突；拒绝无实际资金影响，审核金额变化冲突显式提示。
- 文件：`src/worker/telegram/webhook.ts`、`src/worker/db/settlements.ts`、`members.ts`、`src/web/views/BillsView.vue`。
- 验证：模拟旧 epoch、同 epoch 旧业务版本、错误成员/Topic、并发重复、绑定成员正常及管理员审核原测试 PASS；新增未绑定首次申报/拒绝后无资金/再次申报核准及实际绑定测试 PASS。
- 状态：**FIXED**。

## 3. 财务规则落实情况（D298–D302）

- 系统财务本位币固定 CNY，新配置不支持任意切换；升级设置项只更新本位币配置，历史原币、历史成本快照保留。参考汇率用于预测及显示，实际统计优先已锁定 CNY 或原记录实际 CNY 资金。
- 单账户成本池按记账顺序计算。金额按最小单位整数、比例使用 BigInt。消费读取确切比例而非使用显示出来的六位小数汇率，最后用完余额时分配全部剩余成本；负余额按既有重新建立基准规则及实际净余额处理。未知成本不按零成本处理，直到余额耗尽或获得适用的已核实成本。存有 CNY 快照的历史付款不受后来充值和参考汇率变化影响。
- 礼品卡及外币充值记录实际面值、人民币总取得成本。如购买支出和手续费合计 140 元取得 1000 PHP，应把 140 元作为本次实际取得成本。若已包含手续费，不应再录入重复的充值费用。账户转换保留原币划转双方流水，锁定转出已知成本并送入新的外币账户成本池；资金本金转换不计订阅费用。订阅消费时锁成本。旧手工覆盖已确认成本的测试已按 D299 修改，人工不能随意覆盖可确定的加权成本。
- 真实退款登记实际到账或退还的币种、金额和账户，关联原付款；纠错按原金额与对应成本处理，并留原记录；账单调整仍不自动制造资金。部分反向交易采用累计比例差额控制成本尾差。真实退款差额在 CNY 收支净额中体现，存在未知资金成本时报告显示不完整。特殊组合仍待第 2 节 004 的定向复审。
- 余额校准支持调减按当前成本计算损耗；调增输入非负 CNY 取得成本，显式 0 为赠送，空值为未知；未知成本池不提供精确加权值。已知期初成本且存在后续流水时不允许覆盖原成本。
- 旧数据保留原有事实。旧版本历史记录中缺少准确 CNY 成本，或历史多笔退款未保存原交易关联，系统不会擅自补造历史金额或重建未知关系。需要核实的记录由管理员对照实际银行、钱包或礼品卡记录后处理。

## 4. Telegram 规则落实情况（D297）

- 未绑定成员首次申报可以直接点击群按钮，强制审核；拒绝不改变账单实收和账户余额，管理员核准时确认申报者身份并原子建立关联。
- 已绑定成员保持原信任/审核模式，没有新增注册、后台账号或复杂验证环节；TG User ID 为实际凭据，昵称用于显示。后台成员新建支持原子登记并绑定已有/新 TG ID。
- 旧金额版本或旧恢复 epoch 的付款按钮拒绝新申报，错误车组、成员和群消息位置拒绝；同一已处理命令重复执行依然按幂等回执处理。
- 群消息同步统一使用持久 Outbox 与 D1 job lease，Webhook callback 即时答复，发送失败不会回滚已经提交的账务。外部发送结果不明或已部分发送时保留待核对状态。
- 多收款码保留原资源，浏览器合图单独保存给通知使用，老配置可逐张附加；真实图片压缩和扫描未验证。
- 页面存库使用独立 Secret。旧 v1 密文不清空也不再使用不安全的派生办法自动解密。可以通过原 Bot Token 重新加密配置，或使用原部署环境变量。生产凭据迁移未发生。

## 5. 测试结果

### 5.1 实际执行结果

统一在 Node.js 22.23.4 环境运行测试。以下路径为本机已有 Node 22，使用它调整 PATH 即可，项目 CI 已采用 Node 22。集成测试需要本机 loopback，由隔离 Cloudflare 测试进程提供 D1；未连接生产 D1 或真实 Bot。

| 检查或测试 | 实际结果 |
|---|---|
| FIX-01 `npm run test -- --project integration tests/integration/s03-settlements-concurrency.test.ts tests/integration/s03-accounts-forecast.test.ts tests/integration/s05-reports-dashboard-csv.test.ts` | 3 文件，15 项 PASS |
| FIX-02 `npm run test -- --project integration tests/integration/s06-backup-restore-epoch.test.ts tests/integration/s04-scheduler-outbox.test.ts tests/integration/s02-cars-members.test.ts tests/integration/s05-reports-dashboard-csv.test.ts` | 4 文件，18 项 PASS |
| FIX-03 `npm run test -- --project integration tests/integration/s04-telegram-webhook.test.ts tests/integration/s04-scheduler-outbox.test.ts tests/integration/migrations.test.ts` | 首次 1 PASS、8 FAIL，原因是新增 schema v11 时兼容上限及迁移清单仍写 v10；已修复并在后续全量测试验证 |
| 第一次全量 `npm run test` | 21 文件，92 项 PASS（修正 schema 偏差后） |
| 中间完整 `npm run check` | 静态与类型 PASS；测试 95 PASS / 1 FAIL，旧礼品卡测试预期人工覆盖已知实际成本，与 D299 不符。更新为核算锁定实际成本，并保留现有行为验证 |
| 新增 D-A/D-B 等专项，`npm run test -- --project integration tests/integration/s03-settlements-concurrency.test.ts tests/integration/s04-scheduler-outbox.test.ts` | 2 文件，13 项 PASS |
| 新增故障补账、退出补齐、成员幂等及恢复前置专项，`npm run test -- --project integration tests/integration/s03-settlements-concurrency.test.ts tests/integration/s06-backup-restore-epoch.test.ts` | 2 文件，17 项 PASS |
| 后续完整 `npm run check` | 21 文件，101 项、102 项及 104 项分别 PASS，随新增回归测试增加 |
| **最终完整 `npm run check`** | **ESLint PASS；Worker/test/Web TypeScript noEmit PASS；21 文件，104 项全部 PASS、0 FAIL，Vitest 10.05s** |
| `git diff --check` | PASS |
| `test ! -d dist` | PASS，不存在 dist 生产构建产物 |

最终 21 个文件包括原有 9 个纯单元测试文件及 12 个 Worker/D1 集成文件。共 104 项，比原审查基线 91 项增加 13 项，主要新增下列隔离测试。

- 并发部分付款、PHP 成本池/充值/退款/校准/资产转换、CNY 账户实际支付外币账单及历史成本锁定、历史 206 笔账单分页、日付多周期预测、未绑定申报审核、出账 SQL 故障重试、下车后历史补账、成员重复创建。
- 独立 Bot 凭据密钥及旧密文保护、D-A 默认手动付款及礼品卡排除、维护/代次写侧隔离、v10→v11 实际增量兼容迁移。
- 已有测试增加同 epoch 旧 TG 按钮、同批次并发消息同步、多 QR 回退发送及无恢复前备份拒绝等断言。

**最重要的独立审查复现已转为通过。** 原来两笔并发部分付款都返回成功，账单累计只有 1000 而结算明细累计 2000。整改后，在实际 D1 隔离事务中，无论以冲突拒绝旧版本还是顺序完成合法记录，均满足账单已付金额=有效结算明细 SUM、剩余金额=最终金额−已付金额。同键幂等和原子故障回滚已有测试同样通过。

### 5.2 AC 验收证据

按 AGENTS.md 记录对应关口，本轮 PASS 为本地/隔离测试指定场景。W（实际浏览器）、T（真实 Telegram）、C（Cloudflare 生产验证）未执行的部分不计入整体正式验收。

| AC | 结果 / 证据 |
|---|---|
| AC-H01 | PASS：并发部分/全额付款、重复命令、防重与事务回滚 |
| AC-H02 | PASS：自报、拒绝、核实、未知账户、未绑定首次申报审核 |
| AC-H03 | PASS：原币/账户金额/CNY 成本、多次充值及历史成本锁定 |
| AC-H04 | PASS：隔离退款/冲销/联动减免、部分退款与故障回滚；全部跨币实际退款与费用场景 NOT RUN |
| AC-H05 | PASS：周期基础、成员退出前多次补账、后续不重复 |
| AC-H06 / H09 | PASS：本地恢复前备份要求、原子替换、恢复失败、epoch；真实跨实例与实际离线演练 NOT RUN |
| AC-H07 | PASS：现有安全测试；实际云端 KDF/浏览器 NOT RUN |
| AC-H08 | PASS：新库全量、迁移幂等、v10→v11、维护及 schema/epoch 写入门禁；生产迁移/cloud build NOT RUN |
| AC-H10 | PASS：模拟身份、消息权限、旧版本及 epoch、重复回调；真实群/Topic NOT RUN |
| AC-M01～M03 | PASS：现有周期/车/成员集成，D280 已确认下车简化继续适用 |
| AC-M04～M07 | PASS：本地资金及财务预测、充值消费、精度和故障补账核心场景；全部外币退款边界 NOT RUN |
| AC-M08 | PASS：成员身份绑定及未绑定复核隔离测试 |
| AC-M09 / M10 | PASS：模拟多 QR 原资源、file_id 回退、同批次串行、错误重试；真实合图扫码、长名单外部编辑与网络故障 NOT RUN |
| AC-M11 / M12 | PASS：现有清理、防重、CSV 后端测试；D294 已移除对应页面入口 |
| AC-L01～L04 | PASS：现有配置及基础功能检查；实际浏览器、发布环境 NOT RUN |
| AC-01～AC-08 | PASS：既有及新增本地集成主要业务链路；涉及 W 的完整交互验收及尚未验证的跨币真实退款 NOT RUN |
| AC-09～AC-11 | PASS：模拟 webhook、审核、调度、消息测试；T NOT RUN |
| AC-12～AC-13 | PASS：现有概览及设置集成；手机/PC 实际界面 NOT RUN |
| AC-14 | PASS：隔离导出、预览、备份前置要求、恢复和 reset；真实文件保存及实际跨实例演练 NOT RUN |
| AC-15 | PASS：隔离故障发现、重试、租约和迁移门禁；Free 用量及真实运行 NOT RUN |
| AC-16 | PASS：本地迁移及兼容测试；发布、生产部署、真实冒烟 NOT RUN |

没有安装额外浏览器，当前本机没有可用 Chromium/Chrome/Firefox 命令。因此所有浏览器相关操作体验、合图清晰度与扫码均未作实测。无生产 build/deploy、没有实际生产资金数据、没有真实 Telegram 消息发送。

## 6. 数据库及部署影响

### 6.1 迁移和兼容

新增 `migrations/0011_audit_qr_composite.sql`，保留 0001～0010 原文件。

- 增加 `car_notification_configs.combined_qr_asset_id` 可空字段。已选原始 QR 资源仍保存在原字段，旧配置可采用逐张发送；旧备份缺少新字段时使用默认 NULL。
- 将系统本位币配置设置为 CNY（D298），没有改写任何已有账单、原始金额、资金流水或历史成本字段。新增 `idx_bills_history_status` 索引以支持历史查询。
- `installation.schema_version` 升至 11，Worker 当前支持及期望版本全部为 11；生产活动版本若为 10，需先进入原部署手册的维护、备份及批准流程，再受控应用迁移、检查 schema、通过 main 的云集成发布。没有执行该生产步骤。
- 验证：隔离测试从 v10 开始保留已存在的 v1 Bot 密文、自定义主题、维护状态及 runtime_epoch=7，应用 0011 时只有本位币设置按 D298 切换至 CNY，schema v11。新库迁移和重复执行同样通过。增量迁移是用户本轮认可的本地代码改动，生产数据迁移应另外获批。

### 6.2 历史数据检查（仅供授权后在隔离备份执行）

原并发问题可能影响旧业务库中的应付/应收。整改不会自动重写或删除这些数据。建议先取得独立完整备份，使用只读检测语句找出不一致的账单，再评估是否确有多笔真实付款、缺失流水或历史登记错误。以下 SQL 是后续诊断方案，本轮未在生产执行。

```sql
SELECT b.id, b.currency_code,
       b.net_settled_minor AS stored_net,
       COALESCE(SUM(s.signed_bill_minor), 0) AS detail_net,
       b.remaining_minor, b.final_amount_minor
FROM bills b
LEFT JOIN settlements s ON s.bill_id = b.id
GROUP BY b.id
HAVING b.net_settled_minor <> COALESCE(SUM(s.signed_bill_minor), 0)
   OR (b.status <> 'voided' AND
       b.remaining_minor <> b.final_amount_minor - b.net_settled_minor);
```

```sql
SELECT s.id, s.bill_id, s.bill_currency_code, s.kind,
       ca.account_id, ca.account_currency_code, ca.base_cost_currency_code,
       ca.base_cost_minor
FROM settlements s
LEFT JOIN cash_allocations ca ON ca.settlement_id = s.id
WHERE (s.bill_currency_code <> 'CNY' OR ca.account_currency_code <> 'CNY')
  AND (ca.base_cost_minor IS NULL OR ca.base_cost_currency_code IS NULL
       OR ca.base_cost_currency_code <> 'CNY');
```

```sql
SELECT bill_id, COUNT(*) AS unlinked_reversals
FROM settlements
WHERE kind IN ('refund', 'correction') AND related_settlement_id IS NULL
GROUP BY bill_id;
```

只有人工复核真实支付事实、旧人民币实际支出与账户余额之后才能决定是否需要正式数据修复。本轮不自动修改历史财务事实，也未使用真实业务数据进行测试。旧多笔付款且有无归属反向记录时，已有新交易保护要求先核对，而非继续误退。

### 6.3 Cloudflare Secret 与用户操作

使用页面化 Bot 凭据配置的用户，发布前需准备一个独立高熵稳定 Secret：`TELEGRAM_CREDENTIALS_KEY`，至少 32 字符，建议使用密码管理器生成；不要复用管理员密码、初始化授权或备份口令。该 Secret 仅用于 AES-GCM 存储 Bot Token 和 Webhook Secret 的密钥派生，不进入备份或 Git。

在已经批准的生产变更窗口中，由用户通过 Cloudflare 控制台 Workers & Pages → 选择 NexSub Worker → Settings → Variables and Secrets → Add → Type Secret 添加变量名和独立随机值。注意控制台应用 Secret 可能创建/发布 Worker 版本，必须和已确认的发布安排协调，避免在本轮直接触发发布。官方说明见 [Cloudflare Workers Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)。

旧 v1 页面存库凭据会显示需迁移提示，原密文完整保留。配置新 Worker Secret 后，在后台输入原 Bot Token 并保存，系统生成 v2 密文和对应 Webhook Secret；验证回调及管理员配置。若无从取得原 Token，须先决定安全的 Bot 替换方案。现有通过 `TELEGRAM_BOT_TOKEN` 和 `TELEGRAM_WEBHOOK_SECRET` 的部署环境变量仍支持使用，纯后台无 Bot 不要求额外配置。

生产使用前还需按既有流程取得离线备份，先核查历史数据、在维护态受控迁移 schema，用户人工批准 main 发布及真实端到端验收。不得在本地运行生产 build/deploy。本轮没有擅自操作云配置或生产资源。

## 7. 文件变更

主要修改范围（均与本轮审查整改或其验证直接相关）。

| 类型 | 文件 |
|---|---|
| 领域财务与系统合同 | `src/domain/accounts/weightedRate.ts`、`domain/reporting/finance.ts`、`domain/backup/cryptoZip.ts`、`domain/system/preferences.ts`、`domain/system/schema.ts`、`src/shared/api.ts` |
| D1 业务命令和查询 | `src/worker/db/accounts.ts`、`backup.ts`、`bills.ts`、`cars.ts`、`installation.ts`、`members.ts`、`reports.ts`、`settings.ts`、`settlements.ts`、`subscriptions.ts`、`telegram.ts`、`weightedRates.ts` |
| API 及自动化 | `src/worker/env.ts`、`http/guards.ts`、`routesAccounts.ts`、`routesBackup.ts`、`routesBills.ts`、`routesCarsMembers.ts`、`routesSubscriptions.ts`、`routesTelegram.ts`、`scheduler/runner.ts`、`telegram/batchSync.ts`、`telegram/webhook.ts` |
| 管理端 | `src/web/api/s02.ts`、`s03.ts`、`s04.ts`、`s06.ts`、`views/BillsView.vue`、`CarsMembersView.vue`、`FinanceView.vue`、`FundsView.vue`、`NotificationsView.vue`、`SettingsView.vue`、`SubscriptionsView.vue` |
| 测试 | `tests/integration/migrations.test.ts`、`s03-accounts-forecast.test.ts`、`s03-settlements-concurrency.test.ts`、`s04-scheduler-outbox.test.ts`、`s04-telegram-webhook.test.ts`、`s05-reports-dashboard-csv.test.ts`、`s06-backup-restore-epoch.test.ts`、`settings-and-seed.test.ts`、`tests/unit/weighted-rate.test.ts` |
| 迁移及运行配置 | 新 `migrations/0011_audit_qr_composite.sql`、`wrangler.jsonc`、`.dev.vars.example` |
| 已有文档 | `AGENTS.md`、`README.md`、`docs/DECISIONS.md`、`docs/HANDOFF.md`、`docs/operations/DEPLOYMENT_AND_ROLLBACK.md` |
| 新交付 | 本报告 `docs/NexSub-CODEX-FIX-REPORT.md` |

没有新增 npm 依赖或改动 GitHub CI 构建流程。原审查报告是进入本轮时已有的未跟踪文件，保持原样。没有生产构建产物。HEAD 仍为基线提交，工作区变化保留待用户审阅。

## 8. 遗留问题及最终结论

17 项均已进行定向整改。其中 13 项具备本轮对应的本地验证证据，4 项修改已实施，但尚有专项实测留待定向复审。两个原 P0 的根因已处理及验证。原审查的并发付款复现由 FAIL 转为 PASS，原有测试及新增回归合计 104 项全部 PASS。

仍需优先完成的真实操作或专项核对如下。

1. NXS-AUD-004（P1）：验证多币种实退、退款手续费、历史旧退款关联缺失与实际人民币差额；无法核实原记录时不要擅自补造历史成本。
2. 002/009：本地回滚保护和代次隔离已验证，真实离线下载、恢复文件可用性、跨实例停止旧写入、现有备份点之后的实际资金核查仍需演练。
3. 012/013：使用PC和手机操作一步建车出现失败后的继续处理；浏览器合图、多码扫码清晰度、真实群名单长消息后续更新。当前代码对长照片标题/文字分片的既有显示限制仍需专项验证。
4. 014/017/006：真实 Bot Token 重新保存、Secret 变更、真实群/Topic 权限和新旧按钮、并发网络条件及异常恢复，仅在获准的测试环境验证。
5. 015：利用实际个人规模观察 D1 行读取、CPU、请求及备份大小。已优化明确重复查询，尚未获得生产 Free 资源证据。
6. 生产数据库历史数据核查、如需的历史纠错、Schema v11 迁移、Secret 应用及 Cloudflare main 原生云构建，均需用户审阅并另行批准。

**结论：本轮具备进入定向复审及实际操作验收的条件，尚不具备未经复审直接生产发布的完整证据。** 本报告没有将环境不可执行的真实验收伪标为通过。整改后等待用户决定下一步，未自动进入再审查、提交、推送、合并或部署阶段。
