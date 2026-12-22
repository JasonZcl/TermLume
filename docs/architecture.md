# 代码架构与开发约定

## 分层与依赖

项目名用于区分平台和职责，产品仍叫 TermLume。Windows 项目显式保留 `AssemblyName=TermLume`，因此可执行文件仍是 `TermLume.exe`；桌面后端生成 `TermLume.DesktopBackend`，共享类库生成 `TermLume.Shared.dll`。


```text
Windows: Web UI → WebView2 → WPF 平台适配 ─────────┐
                                                ├→ TermLume.Shared → SSH.NET → 服务器
macOS:   Web UI → Electron → JSON Lines → Backend ┘

TermLume.Shared → HTTPS / 本机 HTTP → TermLume.Api → PostgreSQL
                                    └→ Aegis-IAM（令牌与实时授权校验）
```

- **共享界面**：`TermLume.Windows/Web` 保存 HTML、CSS、原生 JavaScript 和本地 xterm.js 资源。`platform.js` 处理平台显示差异，`i18n.js` 处理中英文切换。
- `TermLume.Shared` 是 `net11.0` 类库，由 Windows 应用和后端通过 `ProjectReference` 共享模型、服务与请求处理。
- **业务 API**：`TermLume.Api` 基于 ABP Framework 10.7.1，通过 `TermLumeApiModule` 配置服务与管线、Autofac 注入 `WorkspaceAppService`，由显式 MVC 控制器保持 `/v1/workspace` 桌面协议。标准认证处理器验证 Aegis 访问令牌与实时授权，再由应用服务按账号访问 PostgreSQL。它与桌面后台进程是独立服务，数据库凭据只存在于服务器配置。
- **Windows 入口**：`TermLume.Windows` 是 WPF / WebView2 应用，负责窗口、系统剪贴板、文件选择和原生对话框。
- **macOS 入口**由 `desktop` 负责 Electron 窗口与系统能力。`TermLume.DesktopBackend` 负责启动核心、JSON Lines 通信和工作区线程调度。账号登录回调、跳板机通道和用户开启的本地转发按需使用 IPv4 回环端口。

## 界面偏好

`theme.js` 使用本机 `localStorage` 保存界面主题。`WorkspaceController.Display.cs` 按账号和工作区将侧栏宽度、主机标签、列表视图、排序与引导状态保存到本机 `workspace-display.json`。侧栏折叠状态随平台偏好同步，终端配色与界面主题独立设置。

## 连接方式与转发

`WorkspaceController.Routes.cs` 在当前账号和工作区目录读取 `connection-routes.json`。它将界面提交的目标、跳板或代理与本地记录及当前主机配置逐项核对。配置独立于同步队列和导出数据，SSH 与 SFTP 共用校验逻辑。

`SshTransport` 为单次连接管理跳板机客户端和临时回环通道。目标密码重试可复用已认证的跳板机，目标信任记录仍使用原始地址和端口。代理模式由 SSH.NET 处理 SOCKS5 或 HTTP CONNECT。用户手动开启的转发由 `SshSession` 持有，跟随该会话关闭。重连更换会话标识，不继承转发规则。

## 终端工具

- `terminal-tabs.js` 负责标签、成对分屏和剪贴板确认。各标签的终端实例和会话相互独立，恢复的标签首次显示时才初始化终端，分屏控制显示和焦点。`WorkspaceController.TerminalLayout.cs` 校验工作区与主机引用，并在当前本机工作区原子替换布局文件。恢复时仅创建断开状态的标签。
- `terminal-search.js` 在本地 Worker 匹配滚动缓冲的逻辑行，再映射到 xterm 的单元格坐标。`terminal-actions.js` 管理命令面板与批量发送，每次投递前检查账号、工作区、会话及生产标记。
- `monitor.js` 通过 `WorkspaceController.Monitor.cs` 请求或取消单次采样。`SshSession.Monitor.cs` 在现有 SSH 连接的独立 exec 通道执行固定命令，检查输出后仅返回统计值。

## 核心目录

| 目录 | 职责 |
| --- | --- |
| `TermLume.Shared/Models` | 持久化模型及相关数据结构；使用 `TermLume.Shared.Models` 命名空间 |
| `TermLume.Shared/Services` | SSH / SFTP、认证、文件边界、信任、配置、日志、设置和翻译服务；使用 `TermLume.Shared.Services` 命名空间 |
| `TermLume.Shared/Application` | `WorkspaceController`：工作区请求、会话生命周期、传输队列、信任确认和日志导出 |
| `TermLume.Shared/Abstractions` | `IWorkspaceHost` 和 `IWorkspaceDispatcher`：平台必须提供的能力 |

核心不能引用 WPF、WebView2、Electron 或 `TermLume.DesktopBackend`。应用和后端只引用核心，核心不能反向引用入口项目。SSH.NET 的固定包源和安全修订仍由仓库根目录 `NuGet.config` 管理。

## 平台适配

### 原生交互

`IWorkspaceHost.Send` 发送请求回复和状态事件；`RequestAsync` 请求凭据、首次信任确认、安全提醒、文件夹选择、日志保存位置、剪贴板读写和私钥文件选择。

- Windows 的 `Platform/WindowsWorkspaceHost` 调用 WPF 原生窗口和系统文件对话框。
- 后端的 `DesktopRpc` 发送 `hostRequest`，Electron 主进程执行原生操作，再通过 `hostReply` 返回结果。
- 原生窗口取消返回 `null`。提交返回 `{ secret, remember, useSaved }`，仅由共享核心读取。Agent 与交互模式先确认端点，每个交互问题单独弹出遮罩输入框，最多应答 8 次。原生适配器不保存凭据，不向工作区页面返回密码。
- `WorkspaceController.Credentials.cs` 在请求前后核对目标、连接方式和当前账号。`SshCredentialStore` 把凭据及绑定摘要交给 `NativeCredentialStore`。本机索引 `ssh-credentials.json` 仅保存元数据。绑定包含工作区、主机、路由和服务器信任记录。每次写入使用独立修订号，防止旧请求的延迟失败删除新凭据。IAM 和 SSH 使用不同的系统凭据名称。
- `SshAgent` 通过 Windows OpenSSH 管道或 `SSH_AUTH_SOCK` 获取公开指纹，仅允许选中的密钥签署当前 SSH 用户认证请求，不提供代理转发。`SshAuthentication` 为 SSH、SFTP 和跳板机提供相同的认证选项。
- `WorkspaceController.Sftp.cs` 管理任务。`WorkspaceController.SftpCheckpoints.cs` 与 `SftpCheckpointStore.cs` 使用系统凭据库中的密钥和 AES-GCM，将双栏普通文件断点保存在账号工作区目录。仅接受当前工作区的断点标识。重开后须重新取得本地访问范围并核对主机、路线、指纹和两端已传内容。
- `SftpSession.Transfer.cs` 在已确认的数据块边界暂停。`SftpSession.Commit.cs` 处理同名策略，比较传输流、源文件和接收端临时文件的 SHA-256。覆盖前检查原目标状态，提交后核验备份再清理。
- 系统剪贴板和私钥文件选择由共享控制器统一鉴权后调用桌面壳；原生实现保留在平台适配器。窗口控制由桌面壳直接处理。

### 调度与退出

`WorkspaceController` 的请求和生命周期操作必须在同一个工作区线程处理。`IWorkspaceDispatcher` 将 SSH / SFTP 后台回调送回该线程。Windows 使用 WPF Dispatcher，后端使用自己的单线程 SynchronizationContext。

主机指纹校验需要同步等待用户决定：Windows 原生交互在 UI 线程返回已完成任务；后端必须在读取线程直接完成 `hostReply`，不能把回复排到正在等待的工作区线程，以免死锁。SSH / SFTP 服务在后台启动 SSH.NET 建连，避免库中同步握手或异常清理路径占用工作区线程，导致主机指纹回调无法调度。

退出时由平台展示确认框，再调用同一份 `ShutdownAsync`。Windows 在异步清理期间取消首次窗口关闭事件，清理完成后再次关闭，避免重复确认；核心取消传输并释放 SSH / SFTP 会话。

### 拖放和文件边界

`HandleAsync(request, nativePaths)` 的第二个参数只能来自原生可信文件对象：Windows 使用 WebView2 的 `CoreWebView2File`，Electron 使用预加载层取得的真实 File 路径。核心不读取网页请求自行声明的 `nativePaths` 字段，仍需逐项验证路径、普通文件类型、会话与队列容量。

日志导出、主机参数、已知主机核验、SFTP 文件边界和拒绝覆盖规则统一由核心执行，不能只在 JavaScript 或平台对话框中校验。

### SFTP 目录与编辑

- `SftpSession.Folders.cs` 在同一个连接的串行队列内预检目录树，按文件复用普通传输的临时写入与提交逻辑。一个目录使用一个任务 ID，汇总字节数和文件数。嵌套文件不创建独立续传断点。
- `SftpSession.Editor.cs` 按会话保存远端元数据及内容摘要，使用一次性票据校验提交。先准备私有临时目录和新文件，再移走原文件并提交。遇到不确定的远端状态保留恢复材料。
- `WorkspaceController.SftpPlaces.cs` 通过受登录保护的桥接操作处理当前工作区的收藏与最近目录。远端身份取自连接快照。目录记录不能改变本机文件浏览授权范围，选择路径后仍走原有目录加载流程。

## 数据兼容与资源

项目与命名空间调整不改变工作区 JSON 字段或用户数据目录：

- Windows：`%LOCALAPPDATA%/TermLume/`。
- macOS：`~/Library/Application Support/TermLume/`。

程序目录和版本号不参与用户数据定位。根目录旧文件保留；PostgreSQL 工作区使用 `accounts/<账号与服务标识>/` 保存每个账号的本机缓存、私钥路径、信任和日志，旧数据通过明确确认导入，不自动归属第一个登录账号。Web 资源继续由 Windows 工程复制、Electron 打包脚本收集；后端同时携带原生翻译所需的本地词典。`artifacts/` 存放本机生成的安装包、部署包和校验文件，由 Git 忽略。桌面安装包通过 GitHub Releases 发布。

## 开发与验证

新增跨平台功能时，优先在 `TermLume.Shared/Application` 增加请求处理和校验，再修改共享 Web 界面。确实需要新的系统能力时，才扩展原生交互接口并实现两端适配，不另建一套业务控制器。

```powershell
# Windows：同时构建两个入口和共享核心
dotnet build TermLume.sln -c Release

# 跨平台：只构建核心与后端，不构建 WPF 工程
dotnet build TermLume.DesktopBackend/TermLume.DesktopBackend.csproj -c Release

# 配置隔离的测试 Python 环境后执行，具体步骤见 docs/development.md
dotnet run --project tests/TermLume.SecurityTests -c Release -p:SelfContained=true
dotnet run --project tests/TermLume.PortableTests -c Release -r win-x64
node --test tests/*.test.cjs desktop/tests/*.test.cjs
npm --prefix desktop test
npm --prefix desktop run test:backend
npm --prefix desktop run test:desktop
```

macOS 的 PortableTests 使用 `-r osx-arm64` 或 `-r osx-x64`。共享控制器测试使用临时目录和模拟原生适配器，覆盖旧数据读取、主机 / 分组 / 片段、偏好回滚、凭据取消、文件边界、导出保护和退出状态；SSH / SFTP 集成测试只连接隔离的本地测试服务器。Windows 测试或交叉编译不能代替 macOS 真机安装和系统交互验收。

## 账号认证

共享核心的 `AegisAuthentication` 管理 OIDC 授权码 / PKCE、签名校验、刷新轮换、UserInfo 校验和撤销，令牌不进入 Web 界面。`WorkspaceApiClient` 从后端的 `IWorkspaceAccessTokenProvider` 获取访问令牌，通过受信配置的业务 API 读写工作区；不把数据库连接串交给桌面。`IAegisSessionStore` 保存与 issuer、client ID 和账号绑定的刷新凭据；生产实现 `SystemAegisSessionStore` 调用 Windows 凭据管理器或 macOS 钥匙串，不依赖 WPF 或 Electron。按数据目录隔离的进程锁防止多个实例消费同一刷新凭据，数据目录内仅保存无令牌的启用标记。启动时使用保存的凭据刷新并完成签名与 UserInfo 校验后才解锁；关闭仅释放会话，退出登录则删除系统凭据并请求服务端撤销。`WorkspaceController` 在处理所有工作区操作前检查账号授权；退出或失效会关闭 SSH / SFTP。`IWorkspaceAuthentication` 和 `IAegisSessionStore` 供隔离测试替换依赖，两个生产入口始终使用真实 Aegis 实现，没有免登录开关。Windows / Electron 负责打开系统浏览器。部署与协议说明见 [Aegis-IAM 对接](aegis-iam.md)。

## 工作区协作

`WorkspaceController` 按账号及工作区隔离缓存、信任、日志和 `WorkspaceOutbox`。队列先落盘，服务器以操作 ID 去重并以修订号检测冲突。工作区切换在认证代次之外也更新访问代次，使旧网络回复、凭据窗口和文件对话框失效，并关闭连接与传输。

`TermLume.Api` 使用数据库事务、RLS 和固定 search_path 的权限函数执行团队成员、设备、历史、审计与信任参考管理。历史只保存共享资产，个人偏好与本机信任不随恢复回退。客户端上报日志会被双重过滤；服务端审计由 API 生成，运行角色仅可追加读取。完整部署、备份恢复与权限说明见 [PostgreSQL 工作区](postgresql.md)。

## 变更对比和个人设置

- `WorkspaceController.Conflicts.cs` 在工作区锁内读取最新版本，返回原版本、云端和草稿的可移植快照。客户端按记录选择。提交必须匹配预览票据、账号代次、原队列和服务器版本，只能选择已有操作。先验证整组再替换写前日志，随后按原顺序逐条提交。
- `WorkspaceController.ProfileSync.cs` 只通过 `PersonalSettings` 交换允许的个人配置。服务端按工作区与用户隔离保存独立的修订号。远端收藏另按已验证的 SFTP 会话限定范围。SSH 私钥、Agent 选择和本机信任不会写入这些记录。
- 主机删除、回收站和恢复记录由工作区数据库事务管理。恢复只复制共享字段，使用新的主机标识。回收站与 50 份共享历史、7 天日志分别清理。

## 桌面端安全与隐私

Windows 由 `MainWindow.Lock.cs` 监听空闲、会话和电源事件，原生 `WindowLockView` 处理密码、恢复码和 Hello。渲染层只发起设置和锁定。`LocalDataProtection` 统一处理工作区文件读写、完整性校验及中断后继续转换。`SshCredentialStore` 维护本机 SSH 凭据，`AccountDataCleanup` 仅处理受管文件。剪贴板到期时 Windows 核对系统序列号，Electron 校验格式及文本摘要。

`WorkspaceController.Account.cs` 将注销请求绑定当前认证代次。`WorkspaceRepository.Account.cs` 实现设备提醒、确认与注销，迁移 008 在数据库事务内检查所有权和授权。用户重新授权时，客户端若发现个人工作区 ID 变化，将使用独立目录以隔离旧队列。

## 0.11.0 ABP 工作区服务

服务端采用单项目模块结构：`Application/WorkspaceAppService.cs` 实现 ABP 应用服务，`HttpApi/` 提供控制器与兼容桌面端的安全错误响应，`Security/` 将已验证的 IAM 身份映射为标准认证主体及请求作用域上下文。身份、设备和工作区选择始终从已认证请求读取，应用服务仍执行授权检查。

已有 Npgsql 仓储继续负责事务内 RLS 上下文、操作去重和修订号。应用服务及控制器禁用自动 ABP 工作单元，避免与这些显式事务重叠；SQL 迁移及其历史校验值保持稳定。框架参数审计关闭，业务审计由原有仓储写入。仅发现业务及健康控制器，ABP 基础设施 API 不加入路由；严格 JSON、请求大小限制、Origin 拒绝和实时授权校验均有集成测试覆盖。

`tools/Publish-WorkspaceDocker.ps1` 先备份已有 `termlume` 库，再准备配置、构建 `termlume-workspace-api:0.11.0`、验证迁移并启动容器。容器以非 root 身份和只读文件系统运行，数据库配置只读挂载，健康探针访问实际数据库。Docker 与本机开发服务使用相同的 `18741` 端口，部署脚本会关闭自己启动的本机 API。

## 桌面更新和诊断

- `DesktopUpdates` 在设备上保存渠道、检查时间和跳过的版本。`UpdateVersion` 按三段版本号比较，同一版本按 Beta、RC、正式版依次排序。只有已发布的有效安装包可以进入下载或跳转流程。
- `UpdatePackageDownloader` 仅接受固定仓库的校验文件和 Windows 安装包。`UpdatePackageTrust` 用 Windows 验签结果中的叶证书指纹与构建时写入的指纹比对。原生端接手安装前保持文件只读锁，并确认本机应用登记和工作区状态。
- `WorkspaceController.Diagnostics` 只从预定义字段生成报告。前端预览后提交一次性标识，原生对话框由用户指定保存位置。详见[诊断与反馈](diagnostics.md)。
- 未配置发布者指纹时，Windows 客户端通过浏览器下载并由用户手动安装。签名发布工作流使用 GitHub Release 草稿，验证签名和附件后再公开。两种发布方式见[桌面客户端发布指南](release-automation.md)。工作区 API 不承担安装包分发或接收诊断报告。
