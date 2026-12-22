# 开发与提交约定

## 组件与环境

- 开发 Windows 桌面端请按[开发指南](docs/development.md)准备 .NET 11 SDK 和 WebView2。前端及 Electron 测试使用 Node.js 24，macOS 构建见[桌面端说明](desktop/README.md)。
- 共享业务逻辑位于 `TermLume.Shared`，平台入口与工作区 API 的分工见[代码架构](docs/architecture.md)。桌面端和 API 独立维护版本号。
- 桌面默认配置指向正式 HTTPS 服务。联调前按[本地工作区配置](docs/postgresql.md)切换测试地址。只有运行本地服务或数据库集成测试才需要 Docker。生产配置及部署包见[正式部署](docs/production.md)。

## 修改代码

- 跨平台校验和认证边界放在共享核心；平台工程只处理系统交互。
- 账号或工作区切换后的异步回复、文件对话框和凭据窗口，必须重新验证捕获的代次后才能写盘或更新当前状态。
- API 身份只能来自 Aegis 校验结果。客户端传入的用户、设备和工作区标识不能直接成为授权依据。
- 仓储使用参数化 SQL 和事务内 RLS 上下文，保持连接池隔离。已有迁移 SQL 连同注释均不可修改，新增结构变化使用下一份迁移。
- 注释说明权限、生命周期和兼容性约束；协议或部署行为改变时同步更新文档和有实际覆盖价值的回归测试。
- 自包含运行时基线为 11.0.1。更新时同步各宿主与测试项目、安装脚本、Dockerfile 和说明。NuGet / npm 审计之外，单独检查运行时及容器基础镜像公告。

## 验证

先运行与本次改动对应的检查。涉及账号、权限或数据迁移时，使用隔离的身份和临时数据库。

| 修改范围 | 检查入口 |
| --- | --- |
| 共享核心、桌面入口 | `dotnet build TermLume.sln -c Release`，随后按[安全回归测试](docs/development.md#安全回归测试)运行对应套件 |
| 前端交互与桌面桥接 | `node --test tests/*.test.cjs desktop/tests/*.test.cjs`。涉及桌面后端时按[隔离验证](desktop/README.md#隔离验证)复测 |
| API、数据库和权限 | 按[工作区验证](docs/postgresql.md#验证)测试空库、已有版本升级及恢复 |
| 安装器、SSH 并发与大文件传输 | 见[专项验收](docs/acceptance-1.0.md#如何复测) |
| 生产配置和部署脚本 | `python -m unittest discover -s tests -p 'test_*.py' -v`。完整 Docker 验证需显式启用对应测试 |

## 桌面端打包

按主版本号、次版本号、补丁号维护桌面版本。兼容性修复递增补丁号，向后兼容的新功能递增次版本号，不兼容的变更递增主版本号。打包前同步 Windows、共享库、桌面后端、Electron、安装器和界面上的版本号，并更新变更记录。

用 `./tools/Build-Installer.ps1` 构建 Windows 安装包。安装包与同名 `.sha256` 文件直接放在 `artifacts/` 根目录，用版本号区分构建，无需创建日期或功能子目录。

## 提交范围

提交源码、公开配置样例、版本锁文件、SQL 迁移，以及 `vendor/packages` 中固定来源的 SSH.NET 包和补丁脚本。`.local/`、安装包、编译产物、数据库备份、实际环境文件、日志、私钥和密码配置保留在本地。

提交前检查 `git status --short`、`git diff --stat` 和 `git diff --check`，同时查看未跟踪文件。`.gitignore` 不会移除已经跟踪的文件，因此发现真实凭据时还需核查 Git 历史并处理泄露的凭据。

提交标题建议用 `类型: 具体改动` 概括本次工作。涉及升级时，在提交正文中列出影响范围和验证结果，面向用户的内容放入[更新记录](CHANGELOG.md)和对应版本的[发布说明](docs/release-automation.md)。
