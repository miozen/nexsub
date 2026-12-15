# NexSub

私人订阅及合租管理：维护订阅、车友与实际平台账号，自动出账、Telegram 群内付款确认、银行卡及礼品卡余额预测、轻量财务与续费提醒。不是收费或自动支付平台。单所有者使用，合租成员无需后台账号。

当前状态（2026-12-15）：**产品需求与交叉审查 A–F 已确认，正式文档基线 v1.0；尚未开发、建库或部署。**

## 文档
| 文件 | 用途 |
|---|---|
| [docs/DECISIONS.md](docs/DECISIONS.md) | D01–D279 确认决策与审查整改（v1.2） |
| [docs/PRODUCT_REQUIREMENTS.md](docs/PRODUCT_REQUIREMENTS.md) | 产品范围、菜单、工作流、默认值 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 技术架构、逻辑数据模型、API、事务、部署与安全 |
| [docs/ACCEPTANCE_CONTRACT.md](docs/ACCEPTANCE_CONTRACT.md) | 核心26项整改及16模块验收、上线阻断 |
| [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md) | S01–S06 实施与阶段门禁 |
| [AGENTS.md](AGENTS.md) | 所有协作者必须遵守的工程约束 |

## 生产部署原则（待实现后补充实际命令）
- 单 Cloudflare Worker + Static Assets + D1 + 统一 Cron，Workers Free；默认 workers.dev，自定义域名可选。Telegram Bot 可不配置。
- GitHub 私库 nexsub（所有者待实际授权确认），dev 开发、main 稳定。Cloudflare Workers Builds 连接 GitHub 并仅对 main 触发生产构建/部署。
- 本地/GitHub CI 执行必要检查和测试，不执行生产构建或部署。依赖版本、实际检查脚本和配置示例将在 S01 实现；此处不提供尚未存在的命令。
- 首次部署：创建/绑定 D1，配置生产资源及 Secrets、受控迁移、Cloudflare Git 集成构建，初始化管理员密码及可选Bot/二维码。涉及 schema 的升级先确认恢复点及维护态/版本兼容，执行受控迁移后发布验证。回滚代码与恢复数据库分离。
- 备份要独立、加密、可恢复，免费额度实测不足时不得自动升级付费。取消独立 P0 不是取消安全/账务/备份/真实部署验收。
下一步依 IMPLEMENTATION_PLAN 进入 S01 基础与安全，等待用户确认启动。
