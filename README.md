# TermLume

TermLume 是一款面向个人和团队的 SSH / SFTP 桌面客户端。你可以在同一窗口里连接多台主机、分屏排查问题、传输文件，并在不同设备间同步主机和命令片段。

[下载最新正式版](https://github.com/JasonZcl/TermLume/releases/latest) · [用户手册](docs/user-guide.md) · [常见问题](docs/faq.md) · [更新记录](CHANGELOG.md) · [隐私说明](docs/privacy.md) · [在线文档](https://github.com/JasonZcl/TermLume#readme)

## 第一次连接

1. **安装客户端**　Windows 10（系统内部版本 19041 起）或 Windows 11 的 x64 电脑，在发布页下载 `win-x64-Setup.exe` 和同名 `.sha256` 文件。[核对文件](docs/user-guide.md#校验安装包)后运行安装包。macOS 用户请先看[平台说明](docs/user-guide.md#macos-版本)。
2. **登录工作区**　选择「使用浏览器登录」，用 Aegis-IAM 账号完成授权。使用预配置的服务时，无需在自己电脑上安装 Docker 或数据库。
3. **连接服务器**　选择「新建主机」，填写地址、SSH 端口和用户名。首次连接前向管理员核对主机指纹。登录工作区和登录远端主机使用各自的凭据。

SSH 和 SFTP 从本机发起。SSH 密码、私钥和验证码不会上传到工作区服务。请勿把秘密写进会同步的备注和命令片段。

## 常用操作

| 想做什么 | 在哪里操作 |
| --- | --- |
| 快速找到一台主机 | [主机列表](docs/user-guide.md#查找与整理主机)支持按分组、本机标签、连接状态等组合筛选 |
| 同时操作多台服务器 | [终端工作台](docs/user-guide.md#终端工作台)支持分屏、搜索、命令面板和多会话发送前确认 |
| 访问内网服务 | [连接设置](docs/user-guide.md#使用跳板机代理和端口转发)支持单跳 SSH、免认证代理和本地端口转发 |
| 管理远端文件 | [SFTP 双栏](docs/user-guide.md#sftp-文件管理)支持目录传输、普通文件续传、远端文本编辑和权限管理 |
| 在另一台电脑上工作 | [工作区](docs/user-guide.md#登录和工作区)同步主机与片段。连接路线、转发模板及远端收藏需[手动同步和应用](docs/privacy.md#手动同步的个人数据) |
| 保护本机数据 | 在「设置 → 数据与安全」中配置[本机加密、剪贴板清理和 Windows 应用锁](docs/privacy.md#可选的本机保护) |
| 调整界面或排查问题 | 查看[主题与快捷键](docs/user-guide.md#外观与快捷键)，或在「设置 → 关于」预览[诊断报告](docs/diagnostics.md) |

## 版本与部署

本仓库的桌面源码版本为 **[1.0.0](docs/releases/1.0.0.md)**。可下载版本以 [GitHub Releases](https://github.com/JasonZcl/TermLume/releases) 的实际附件为准。当前 Windows 构建未签名，需[手动升级](docs/user-guide.md#检查更新和恢复连接)。

自部署时，Aegis-IAM 负责登录授权，TermLume.Api 负责工作区同步、权限和审计。PostgreSQL 中的 `termlume` 业务库可与 IAM 共用数据库实例。[核对服务器](docs/production.md#已经部署过怎样核对服务器版本)后，若 API 已是 0.11.0、依赖已更新且迁移已到 008，**本次只需更新桌面端**。

- **管理员**　[首次部署](docs/production.md#首次部署) · [升级服务](docs/production.md#升级) · [备份与恢复](docs/database-backup.md) · [排障](docs/production.md#排障)
- **开发者**　[构建与测试](docs/development.md) · [架构](docs/architecture.md) · [IAM 对接](docs/aegis-iam.md) · [数据库与接口](docs/postgresql.md) · [参与贡献](CONTRIBUTING.md)
- **维护者**　[发布客户端](docs/release-automation.md) · [1.0 验收记录](docs/acceptance-1.0.md) · [版本与功能索引](docs/roadmap.md) · [报告安全问题](SECURITY.md#报告漏洞)
