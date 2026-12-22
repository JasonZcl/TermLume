# 构建和测试 TermLume

以下命令从仓库根目录开始。安装和日常使用见[用户手册](user-guide.md)，生产部署见[服务端指南](production.md)。提交前请核对[贡献指南](../CONTRIBUTING.md)。

## Windows 开发运行

需要受 .NET 11 支持的 Windows 10/11 版本、.NET 11 SDK 及 Microsoft Edge WebView2 Evergreen Runtime。运行框架依赖版还需要 .NET 11 Desktop Runtime。首次还原 NuGet 包需要网络。终端前端依赖已打包在仓库。SSH.NET 使用 `vendor/packages` 中带接收缓冲区限额的安全修订包，来源及重建方法见该目录 README。 [Microsoft .NET 系统要求](https://learn.microsoft.com/dotnet/core/install/windows#supported-releases)

```powershell
dotnet restore TermLume.sln
dotnet build TermLume.sln
dotnet run --project TermLume.Windows
```

发布框架依赖版。目标设备需要 .NET 11 Desktop Runtime（11.0.1 或更新补丁）和 WebView2 Runtime。

```powershell
dotnet publish TermLume.Windows/TermLume.Windows.csproj -c Release -r win-x64 --self-contained false -o "$env:TEMP/TermLume-framework-dependent-v1.0.0"
```

## 构建 Windows 安装包

在 Windows 上安装 .NET 11 SDK 和 Inno Setup 6.5 或更新版本后即可构建。

```powershell
./tools/Build-Installer.ps1
```

安装包统一按 `TermLume-<版本>-win-x64-Setup.exe` 命名，直接输出到 `artifacts/` 根目录，并在同目录生成 `.sha256` 校验文件。发布目录中的 `aegis-iam.json` 会与仓库配置逐字节核对。

脚本在系统临时目录生成自包含 win-x64 发布文件，校验 WebView2 引导程序的 Microsoft 签名，并核对内置 .NET / WPF 运行时是否与 11.0.1 基线一致。更新自包含运行时需要重新打包。默认构建未签名，Windows SmartScreen 可能提示发布者未知。

安装器源码为 `tools/installer/TermLume.iss`；简体中文语言文件来自 Inno Setup 官方源码仓库的 `Files/Languages/ChineseSimplified.isl`，保留原维护者信息。安装及 WebView2 分发逻辑参考 Inno Setup 官方帮助与 Microsoft WebView2 Distribution 文档。隔离验证脚本为 `tools/Test-Installer.ps1`，只在构建临时目录下使用独立的安装标识、安装目录和模拟数据，不安装或卸载真实用户版本：

```powershell
$build = Join-Path $env:TEMP ("TermLume-build-" + [guid]::NewGuid().ToString('N'))
./tools/Build-Installer.ps1 -BuildDirectory $build
./tools/Test-Installer.ps1 -BuildDirectory $build
```

## 界面本地化

中文源文案作为稳定键，英文资源统一位于 `TermLume.Windows/Web/locales/en.json`，前端和原生 WPF 共用同一词典。前端使用 `t()` 处理普通提示、`msg` 处理带参数的提示、`ui` / `uiHtml()` 只翻译模板静态部分，不翻译插入的用户数据。语言偏好存入 `workspace.json` 的 `preferences.language`，支持 `zh-CN` / `en`；未知的旧值回退为中文，不会在加载时静默覆盖原配置。

## 安全回归测试

安装器隔离测试同时覆盖同版本重装、新版本自动卸载旧程序、旧文件清理、目录迁移、卸载器缺失或失败时中止、降级和目录链接拦截，以及自动卸载保留数据和手动卸载的数据清理选择；不会安装或卸载真实用户版本。

测试只使用随机临时目录、模拟凭据和监听 `127.0.0.1` 的本地 SSH / SFTP 服务，不打开真实应用或个人配置。需要 Python 和 Paramiko；推荐使用独立虚拟环境：

```powershell
$venv = Join-Path $env:TEMP ("TermLume-test-python-" + [guid]::NewGuid().ToString('N'))
python -m venv $venv
& "$venv/Scripts/python.exe" -m pip install paramiko==4.0.0
$env:TERMLUME_TEST_PYTHON = "$venv/Scripts/python.exe"
dotnet run --project tests/TermLume.SecurityTests -c Release -p:SelfContained=true
dotnet run --project tests/TermLume.AuthenticationTests -c Release -r win-x64
dotnet run --project tests/TermLume.WindowLockTests -c Release
dotnet run --project tests/TermLume.WindowWorkAreaTests -c Release
```

窗口锁测试使用隔离的 WPF 窗口和模拟的 Windows Hello 回调。发布前仍需在 Windows 设备上核对实际休眠、系统锁定、Hello 解锁和剪贴板行为。

设置 `TERMLUME_TEST_PYTHON` 后，认证测试会额外用临时密钥和模拟 Agent 签名，验证 SSH 终端及 SFTP 连接。不会访问你的 SSH Agent。Windows 凭据库测试仅在随机临时工作区下写入和移除模拟凭据。安装好 `desktop` 依赖后，用 `npm --prefix desktop run test:backend` 测试键盘交互、口令变更、布局保存、Linux 监控、SFTP 续传、目录传输、收藏和文本编辑，使用 `npm --prefix desktop run test:credentials` 测试独立凭据窗口。

覆盖密钥与算法变更、旧信任记录兼容、写盘失败回滚、无前端 ACK 的输出洪泛与确认超时、PTY 建立阶段洪泛、正常 UTF-8 输出与窗口调整、密码和加密 / 未加密 RSA 私钥认证、会话隔离，以及 SFTP 上传下载与拒绝覆盖。同时覆盖共享控制器的旧工作区兼容、主机 / 分组 / 片段操作、凭据取消、偏好写盘失败回滚、本地文件范围、日志导出保护及退出状态。测试使用自包含的 .NET 11.0.1 运行时。

片段前端回归测试只依赖 Node.js，使用模拟终端与桥接，不连接真实主机：

```powershell
node --test tests/*.test.cjs desktop/tests/*.test.cjs
```

覆盖目标选择、命令预览转义、单行无回车填入、多行确认执行、取消不发送、断线和会话替换保护，以及控制字符拒绝。

### 1.0.0 专项验收

[实测范围和复测命令](acceptance-1.0.md)涵盖 SSH 并发与保活、SFTP 大文件续传、跨版本安装、双设备离线冲突和数据库恢复。常规本地回归无需等待 2 小时。请在独立、能持续运行的机器上安排长测。

### 安装包的 Git 管理

源码仓库不包含安装包。`.gitignore` 忽略整个 `artifacts/` 目录，包括 EXE 文件；该目录只作为开发者本地构建的输出位置，不上传到 Git。

安装包统一作为 [GitHub Releases](https://github.com/JasonZcl/TermLume/releases) 附件发布，与源码版本管理分开；不要使用 `git add -f` 强行提交。发布目录、QA 文件及运行时缓存位于临时构建目录，不应提交。安装包内不得包含 `workspace.json`、`activity-log.json`、私钥或其他个人数据。

发布前将 `docs/releases/<版本>.md` 与对应代码一起合并。当前 1.0.0 采用[手动发布](release-automation.md#手动发布)。具备代码签名证书时可选择 [Windows 签名发布](release-automation.md#windows-签名发布)。重新构建或签名后须使用新安装包对应的校验文件。

## macOS 开发与打包

开发机需要 .NET 11 SDK、Node.js 24 和 Xcode Command Line Tools。使用 Electron 桌面入口构建和运行 macOS 版。

```bash
cd desktop
npm ci
npm start
# 按目标 CPU 选择一个
npm run dist:mac:arm64
# npm run dist:mac:x64
```

打包脚本将完整构建放在系统临时目录，仅把最终 DMG / ZIP 和同名校验文件复制到仓库根目录的 `artifacts/`，并输出 SHA-256；该目录仍被 Git 排除。Actions 会分别验证两种架构并将安装包保存为工作流附件，不会自动发布 Release。维护者下载并验收后，再将内层 DMG / ZIP 和校验文件上传到对应 GitHub Release 的 Assets；工作流附件外层的 ZIP 只是下载容器。

## PostgreSQL 工作区与本机联调

工作区 API 使用 ABP Framework 10.7.1，通过 Aegis-IAM 认证，连接其 Docker 环境中独立的 `termlume` 业务库，地址为 `http://127.0.0.1:18741`。在 Docker / IAM 就绪后，一键构建、备份并部署常驻 API：

以下脚本面向 Windows 本地测试，需要 Docker Desktop、.NET 11 SDK，以及位于 `../Aegis-IAM`、已启动 Docker 测试容器的 IAM 项目。桌面安装包内置 .NET 运行时。SDK 用于从源码构建服务。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File ./tools/Publish-WorkspaceDocker.ps1
Invoke-RestMethod http://127.0.0.1:18741/healthz
```

容器使用 `termlume-workspace-api:0.11.0`，配置重启策略和健康检查；同一服务及数据库承载所有工作区。数据库密码保存在被 Git 忽略的服务器本地配置中，不进入镜像或安装包。主机、分组、片段、收藏与偏好按账号或工作区同步；支持团队角色、设备撤销、活动日志同步、服务端审计、指纹参考、历史恢复和离线队列。SSH 凭据与私钥留在本机，指纹采用仍须逐设备核验。旧版配置在登录后确认导入并保留备份。本机开发也可使用 `tools/Start-WorkspaceApi.ps1`，配置和部署说明见 [PostgreSQL 工作区](postgresql.md)。

## 图标源文件

图标以 `TermLume.Windows/Assets/TermLume.svg` 为源文件。图形使用 256 × 256 画布、路径和用户坐标系中的线性或径向渐变。修改后在 Windows 上运行 `./tools/Generate-Icon.ps1`，即可同步九种尺寸的 Windows ICO、256 像素 PNG、1024 像素 macOS 图标、应用内标识和浏览器登录回调页图标。回调页的图标直接嵌入 HTML，离线也能显示。

## 项目结构

四个 .NET 项目按职责命名：`TermLume.Windows` 是 Windows 桌面入口，`TermLume.DesktopBackend` 是供 Electron 桌面壳调用的后台进程，`TermLume.Shared` 是两端共用的业务类库，`TermLume.Api` 是工作区业务与数据库服务。Windows 直接调用共享类库，不启动桌面后端。

项目更名不改变产品标识：Windows 仍生成 `TermLume.exe`，安装器升级标识、应用名称及用户数据目录保持不变。

| 路径 | 用途 |
| --- | --- |
| `TermLume.Shared/Models` | 两个平台共用的主机、分组、偏好及其他数据结构 |
| `TermLume.Shared/Services` | 配置持久化、SSH / SFTP 会话、日志及本地文件浏览 |
| `TermLume.Shared/Application` | 唯一的工作区请求处理、连接生命周期、传输调度和日志导出实现 |
| `TermLume.Shared/Abstractions` | 原生交互与线程调度接口，不依赖 WPF、Electron 或进程通信 |
| `TermLume.Windows/Views` | 原生凭据对话框和本地化界面支持 |
| `TermLume.Windows/MainWindow.xaml.cs`、`TermLume.Windows/Platform` | Windows 窗口、WebView2 消息桥及原生对话框、线程调度适配 |
| `TermLume.Windows/Web` | 工作台、设置、双栏文件管理及本地终端资源 |
| `TermLume.Api` | 验证 Aegis 访问令牌、独立工作区 API、PostgreSQL 事务与迁移 |
| `tools/Start-WorkspaceApi.ps1` | 初始化本地 Docker 业务数据库并启动 API |
| `tests/workspace-api.integration.cjs` | 使用真实 PostgreSQL 的业务、安全与并发测试 |
| `TermLume.DesktopBackend` | macOS 桌面使用的 .NET 进程入口、标准输入 / 输出桥及线程调度，项目引用共享核心 |
| `desktop` | Electron 桌面入口、受限预加载桥、macOS 凭据窗口及 DMG / ZIP 构建脚本 |
| `.github/workflows/macos.yml` | Apple Silicon / Intel 构建、回归验证与工作流安装包附件 |
| `TermLume.Windows/Assets` | 应用图标及源素材 |
| `tools/Build-Installer.ps1` | 构建自包含 Windows 安装包 |
| `tools/installer` | Inno Setup 安装 / 卸载脚本与安装器语言文件 |
| `tools/Test-Installer.ps1` | 隔离的安装、升级、数据保留及卸载清理验证 |
| `tests/TermLume.SecurityTests` | 隔离的主机身份、输出洪泛及 SSH / SFTP 回归测试 |
| `tests/TermLume.PortableTests` | 在 macOS / Windows 上复用的核心安全与文件边界回归测试 |
| `desktop/tests` | IPC 安全、平台快捷键、真实 SSH / SFTP 桥接与隔离原生窗口验证 |
| `tests/snippets.test.cjs` | 模拟终端的片段使用、执行确认与安全边界回归测试 |
| `vendor/packages`、`tools/Build-SshNet.ps1` | 固定来源的 SSH.NET 安全补丁及重建脚本 |
| `artifacts/` | 本地生成的 Windows EXE、macOS DMG / ZIP，整个目录不提交 Git |

Windows 与 macOS 通过 `ProjectReference` 使用同一份 `TermLume.Shared` 类库，不再链接编译服务源码或维护两套业务控制器。用户数据根目录保持不变；新版在其下使用账号独立缓存，旧数据通过确认导入迁移到 PostgreSQL。详细分层和开发约定见 [架构说明](architecture.md)。

第三方终端资源许可证位于 `TermLume.Windows/Web/vendor`。本地构建产生的中间产物不属于发布文件，个人配置始终保存在仓库以外的应用数据目录。
