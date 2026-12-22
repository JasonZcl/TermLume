# TermLume

TermLume 是面向个人和团队的 SSH / SFTP 桌面客户端。你可以同时连接多台主机、分屏操作终端、传输文件，并在不同电脑间同步主机和命令片段。SSH 和 SFTP 从本机发起，连接凭据留在本机。

[下载正式版](https://github.com/JasonZcl/TermLume/releases/latest) · [用户手册](docs/user-guide.md) · [版本变更](CHANGELOG.md) · [自部署](docs/production.md) · [安全与隐私](docs/privacy.md)

## 开始使用

1. 在 GitHub Releases 的 **Assets** 中下载相应平台的安装包和校验文件。Windows 选择 `TermLume-<版本>-win-x64-Setup.exe`。macOS 的可用架构和签名状态见[平台说明](desktop/README.md)。
2. 安装后点击「使用浏览器登录」，用 Aegis-IAM 账号授权。再次启动时客户端会尝试在线恢复登录。换账号时选择「使用其他账号登录」。
3. 点击「新建主机」，填写地址、端口、用户名和认证方式。首次连接时，通过独立渠道核对服务器指纹，确认一致后再信任。

升级前请保存远端工作并结束传输。Windows 直接运行新安装包即可保留本机数据。安装、校验与卸载详见[安装与升级](docs/user-guide.md#安装与升级)。

## 常用功能

| 任务 | 使用入口 |
| --- | --- |
| 查找主机 | 在[卡片或列表](docs/user-guide.md#查找与整理主机)中用本机标签、分组、连接状态等组合筛选，命令面板也支持标签搜索 |
| 调整界面 | 在[外观](docs/user-guide.md#外观与快捷键)中选择深色、浅色或跟随系统，拖动侧栏边缘调整宽度 |
| 管理多台服务器 | [终端工作台](docs/user-guide.md#终端工作台)支持标签、分屏、搜索、命令面板和多会话发送确认 |
| 连接内网主机 | 在[连接方式](docs/user-guide.md#使用跳板机代理和端口转发)选择单跳 SSH 或免认证代理，按需开启本地端口转发 |
| 管理文件 | [SFTP 双栏](docs/user-guide.md#sftp-文件管理)提供文件夹传输、校验、普通文件暂停与续传、远端文本编辑和权限管理 |
| 跨设备使用 | 主机和片段随账号同步。连接路线、转发模板和远端收藏需要[选择并确认应用](docs/releases/0.15.0.md) |
| 团队协作 | [成员与权限](docs/postgresql.md#工作区与权限)支持按主机或片段分配编辑权限，另有历史对比和主机回收站 |
| 保护本机数据 | 「设置 → 数据与安全」可开启[本机加密、剪贴板清理和 Windows 应用锁](docs/releases/0.16.0.md)，也可核对设备登录 |
| 软件更新与反馈 | 「设置 → 关于」可选择[更新渠道](docs/releases/0.17.0.md)、预览[诊断报告](docs/diagnostics.md)并反馈问题。签名版 Windows 支持应用内安装 |

请勿将密码、私钥或令牌写进会同步的命令片段和备注。新设备请重新选择私钥并核对服务器指纹。开启本机加密前请先同步，避免因遗失本机密钥而丢失离线修改。

## 服务端和版本

| 组件 | 版本和职责 |
| --- | --- |
| 桌面客户端 | 当前源码 [`0.18.0`](docs/releases/0.18.0.md)。Windows 使用 WPF / WebView2，macOS 使用 Electron，二者共用 .NET 11 核心 |
| TermLume.Api | `0.11.0`，负责工作区同步、权限和审计。已执行迁移 `001–008` 的实例无需为本次桌面更新重新迁移 |
| PostgreSQL | 独立的 `termlume` 业务库，可以与 IAM 共用数据库实例 |
| Aegis-IAM | 独立的身份认证服务，负责登录、授权、刷新及撤销 |

下载版本以 [GitHub Releases](https://github.com/JasonZcl/TermLume/releases) 中已经发布的附件为准。自部署时先按[生产指南](docs/production.md)核对 API 版本和迁移记录。桌面程序通过 IAM 与工作区服务完成登录和同步，检查更新及反馈时还需访问 GitHub。数据库连接配置留在服务端。

- **管理员**　[首次部署](docs/production.md#首次部署) · [升级已有服务](docs/production.md#升级) · [数据库备份与恢复演练](docs/database-backup.md) · [排障](docs/production.md#排障) · [Windows 签名与发布](docs/release-automation.md)
- **开发者**　[构建、测试与打包](docs/development.md) · [代码架构](docs/architecture.md) · [IAM 对接](docs/aegis-iam.md) · [数据库与接口](docs/postgresql.md)
- **参与项目**　[贡献指南](CONTRIBUTING.md) · [安全说明与报告渠道](SECURITY.md) · [版本规划](docs/roadmap.md)
