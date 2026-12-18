# NexSub · 全局页面 UI 与专业术语规范

> 本规范基于已验收定稿的**「订阅」页面**提炼，作为 NexSub 全站各功能页面的唯一 UI 设计、文案术语与交互规范基线。所有页面改造均须逐项对齐本规范，消除后端工程黑话与中英混杂。

---

## 一、核心设计原则

1. **清除程序内部术语与英文直出**
   - 界面面向日常订阅与合租账务管理，严禁直接暴露 `amountMinor`、`最小货币单位整数`、`锚点`、`步长`、`实例`、`commandKey`、`expectedVersion`、`TG User ID` 内部说明或英文状态值（`active`、`paused`、`archived`、`ended`、`pending`、`settled`、`voided`、`trust`、`review`）。
   - 去除多余的程序自我辩解式提示（如“不保存平台密码或银行卡密钥”“非密码”“仅后台可见”等）。
2. **输入即所见（标准面值输入与无损转换）**
   - 数据库与 API 仍严格采用整数最小货币单位（`*_minor`），禁止浮点累计。
   - **所有前端金额输入框必须按标准货币面值输入**（如菲律宾比索输入 `270` 或 `19.99`，日元/越南盾等 0 位小数币种输入整数 `1500`）。
   - 提交前使用共享函数 `parseDisplayAmountToMinor`（[money.ts](file:///home/mio/projects/nexsub/src/shared/money.ts)）做纯字符串小数移位转换；编辑回显使用 `formatMinorToInputString`。
3. **货币符号与代码清晰呈现**
   - 币种下拉统一格式：`{{ symbol }} {{ code }} · {{ name }}`（例如 `₱ PHP · 菲律宾比索`）。
   - 列表、卡片、报表金额统一使用 `formatMinorMoney(..., { showCode: true })` 或明确币种符号+代码（如 `₱270.00 PHP`），避免 `¥`（CNY/JPY）等符号撞车或误看。
4. **表单语义分组与同排预览**
   - 超过 4 个输入项的表单须使用 `.form-section` 分区归类（如**基本信息** / **费用信息** / **备注信息**）。
   - 周期类字段（`周期单位`、`续费间隔`）右侧同行展示只读推算字段（`.field-static`，如**预计下次账单日**）；当所选账单日期 ≤ 今天且为周期续费时，后端自动顺延至今天之后的下一个周期并支持改期重算。
5. **字体、紧凑排版与悬浮反馈**
   - 全局 `body` 基准字号 `14px`，所有 `input`、`select`、`textarea`、`button` 继承 `body` 字体，杜绝原生 `<input type="date">` 字体不一致。
   - 卡片、表单网格、列表项保持紧凑间距，同屏呈现清晰高效。
   - 所有操作反馈（成功/错误）统一使用 [FloatingNotice.vue](file:///home/mio/projects/nexsub/src/web/components/FloatingNotice.vue) 顶部居中悬浮展示，按重要程度分级定时自动收起（常规成功 **4 秒**、重要汇总/指引 **7 秒**、错误阻断 **10 秒**），支持鼠标悬停暂停倒计时，右侧仅保留无边框 `✕` 按钮支持提前关闭。
   - 全局 7 天内待处理账单/即将续费提醒作为独立组件展示在顶部导航栏正下方（单行轮播），与操作反馈提示完全隔离，不依赖 Telegram 配置。
6. **完整数据生命周期与财务安全**
   - 列表项均应提供清晰的 **编辑**、**归档 / 恢复（取消归档）** 与 **安全删除** 能力：
     - **未生成历史账单/流水且无强关联下游记录**时，允许二次确认后**彻底删除**；
     - **已生成账单/流水或有关联车记录**时，阻止硬删并明确引导改用**归档**；
     - 所有**已归档**记录必须可在“显示已归档”开关下查看并点击**恢复**。
7. **页面职责解耦**
   - 订阅页只管订阅本身，不预先强绑业务类型；
   - 合租页区分**自己开车（车主发车）**与**上别人的车（参与拼车）**；
   - 出账触发与自动扣款控制收归账单域，不在订阅列表暴露易误触按钮。
8. **统一列表优先与弹窗新建交互**
   - 页面主体以紧凑 `.list-item` 列表卡片为核心展示业务记录，不将新增/上传表单平铺在页面顶部挤占首屏空间。
   - 所有新增操作统一收口为列表卡片标题栏右侧的 **`+ 新建...` / `+ 上传...` 主按钮触发居中弹窗**（支持 `Esc`、遮罩点击与 `✕` 关闭），与编辑、充值、校准、详情弹窗保持一致。
   - 列表结构保持全站统一（左侧缩略图/状态徽章/关键摘要，右侧紧凑操作按钮组）。
   - 该交互模式已全面落地于**资金页**（[FundsView.vue](file:///home/mio/projects/nexsub/src/web/views/FundsView.vue)）、**订阅页**（[SubscriptionsView.vue](file:///home/mio/projects/nexsub/src/web/views/SubscriptionsView.vue) `+ 新建订阅`）与**合租页**（[CarsMembersView.vue](file:///home/mio/projects/nexsub/src/web/views/CarsMembersView.vue) `+ 新建合租车` / `+ 添加拼车`）。

---

## 二、全站统一术语标准表

| 类别 | 禁止出现的旧文案 / 内部术语 | 全站标准 UI 用语 | 说明 |
| --- | --- | --- | --- |
| 通用操作 | 取消归档 | **恢复**（或列表筛选 `显示已归档 (N)` / `隐藏已归档 (N)`） | 与归档成对 |
| 通用字段 | 支付方式备注 / 私有备注 | **备注** | 统一字段名称 |
| 所属平台 | 自定义 / 不关联平台 | **自定义** | 简洁直观 |
| 金额字段 | 金额（最小货币单位整数 / 最小单位） | **金额** / **单价** / **充值金额** 等 | 按标准面值输入 |
| 币种下拉 | `PHP` / `PHP · 菲律宾比索` | **`₱ PHP · 菲律宾比索`** | 符号 + 代码 + 中文名 |
| 计费方式 | 周期计费 / 周期续费混用 | **周期续费** / **免费** / **一次性购买** / **永久授权** | 全站一致 |
| 周期日期 | 账期锚点日期 / 下期起始 / 恢复锚点 | **账单日期** / **下次账单日** / **预计下次账单日** / **恢复后账单日** | 保留日历日历法不漂移 |
| 周期单位 | 自然月 / 自然季 / 自然年 | **天 / 周 / 月 / 季 / 年** | 不误导为月初 1 号 |
| 续费间隔 | 周期步长 | **续费间隔（每 N 月/周...）** | 直观表达间隔 |
| 状态徽章 | `active` / `paused` / `archived` / `ended` | **正常** / **已暂停** / **已归档** / **已结束** | 禁用英文状态直出 |
| 账单状态 | `pending` / `settled` / `voided` | **待结算** / **已结清** / **已作废** | 禁用英文状态直出 |
| 合租导航 | 合租与成员 | **合租** | 页内区分自己开车与上别人的车 |
| 信任模式 | `trust` / `review` | **自助确认（免审核）** / **先报后审（需审核）** | 清晰业务语义 |

---

## 三、各功能页面改造落地顺序与重点

1. **订阅页（已完成改造并推广弹窗新建）**：[SubscriptionsView.vue](file:///home/mio/projects/nexsub/src/web/views/SubscriptionsView.vue)
   - 已落地：分组表单、标准面值金额输入/回显、带符号币种及地区智能联动、账单日期顺延与同排预览、编辑/删除/归档/恢复、悬浮提示（10s 无边框 `✕`）、移除业务类型耦合及自动续费/出账入口、接入可选「默认付款账户」，并将「新建订阅」收口为列表右上角 `+ 新建订阅` 居中弹窗。
2. **合租页（已完成改造并推广弹窗新建）**：[CarsMembersView.vue](file:///home/mio/projects/nexsub/src/web/views/CarsMembersView.vue) + [App.vue](file:///home/mio/projects/nexsub/src/web/App.vue)
   - 导航栏改名 **合租**；页内区分 **我开的车** 与 **我上的车**；保留总车位与车友席位联动、默认 CNY、合组成员一步随车登记、全悬浮提示与简化下车流程、在「我上的车」接入可选「默认付款账户」，并将「新建合租车」与「添加拼车」收口为各自列表右上角按钮触发的居中弹窗。
3. **账单页（已完成改造）**：[BillsView.vue](file:///home/mio/projects/nexsub/src/web/views/BillsView.vue)
   - 居中弹窗处理详情、高频快捷记账直出（含选填手续费）、低频调账/退款/作废按需折叠、标准面值输入、全中文状态徽章、接入分级 `FloatingNotice` 并配合全局 7 天内账单轮播条。
4. **资金页（已完成改造）**：[FundsView.vue](file:///home/mio/projects/nexsub/src/web/views/FundsView.vue)
   - 模块顺序自上而下：**收款二维码** → **支付账户与余额** → **最近资金流水**；**收款二维码**与**支付账户**采用统一的 `.list-item` 列表结构；`+ 上传二维码`、`+ 新建账户` 及充值（按系统本位币 `baseCurrency` 计算实付成本换算）/校准/编辑/流水/30 天预测全弹窗化。
5. **全站外壳与概览 / 财务页（已完成改造）**：[App.vue](file:///home/mio/projects/nexsub/src/web/App.vue)、[NavIcon.vue](file:///home/mio/projects/nexsub/src/web/components/NavIcon.vue)、[BillReminderTicker.vue](file:///home/mio/projects/nexsub/src/web/components/BillReminderTicker.vue)、[OverviewView.vue](file:///home/mio/projects/nexsub/src/web/views/OverviewView.vue)、[FinanceView.vue](file:///home/mio/projects/nexsub/src/web/views/FinanceView.vue)
   - 全局导航升级为 **左侧边栏分组导航**（配内置轻量 SVG 图标 + 极简棱镜 N 品牌 SVG 图标 [favicon.svg](file:///home/mio/projects/nexsub/public/favicon.svg)，移动端收为抽屉）与独立退出登录底部栏；统一浅灰底/白卡片/圆角/间距/深色模式 CSS 变量与等宽数字 `tabular-nums`。
   - 导航栏「系统概览」简化为 **概览**；概览页采用「顶部真实数据 KPI 小卡片 + 左栏按日期分组日程 + 右栏按紧急度排序待办」，紧急待办配主色实心按钮；顶部账单横幅仅展示最紧急项（已逾期或今明两天到期），避免三处重复。
   - 概览与财务页均接入 `FloatingNotice`、加载骨架屏、`{ showCode: true }` 金额格式化与统一 `.field > span` 表单样式；移除概览中旧版「待移除平台账号」待办，修复财务预测表原始 JSON 直出与趋势英文粒度显示，并补齐维度统计缺汇率原币明细展示。
6. **通知与调度 & 系统设置页（已完成改造）**：[NotificationsView.vue](../src/web/views/NotificationsView.vue)、[SettingsView.vue](../src/web/views/SettingsView.vue)
   - 通知与调度页：拆分为「机器人与群组」「车通知与模板」「发送队列与调度」三页签，顶部展示 4 项运行状态 KPI，接入 `FloatingNotice` 与加载骨架屏；收口「+ 添加群目标」弹窗，全面中文化队列状态/事件类型/发现来源/调度结果/预览模式，清理 D280 遗留的下车移除提醒开关并修复多选框拉伸样式。
   - 系统设置页：整合为「一般与默认规则」「基础资料」「参考汇率」「导入导出与备份」「安全与审计」五页签（不再在页面底部平铺超长卡片），接入 `FloatingNotice` 并修复详细成功提示被覆盖的问题；基础资料与参考汇率全面采用列表优先 + 右上角 `+ 新增...` 弹窗，映射中文图标名与全站标准币种下拉，替换恢复预览中的原始 `JSON.stringify` 输出并补充最近备份记录表。
