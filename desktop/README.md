# TermLume macOS 桌面入口

Windows 正式入口仍为 `TermLume.Windows/TermLume.Windows.csproj`，原有安装器和用户目录不变。此目录提供 macOS 桌面壳，复用 `../TermLume.Windows/Web`，通过标准输入 / 输出 JSON Lines 与 `TermLume.DesktopBackend` 通信；仅在账号登录期间开启 IPv4 回环回调，不从渲染页直接访问 Node.js 或 SSH 库。使用前必须配置 Aegis-IAM 公共客户端，详见 [登录对接](../docs/aegis-iam.md)。业务数据通过独立 `TermLume.Api` 保存到 PostgreSQL，启动桌面前需先启动本地业务服务，详见 [PostgreSQL 工作区](../docs/postgresql.md)。

## 开发与构建

当前发布配置使用正式 IAM `https://iam.leisora.icu` 与 API `https://termlume.leisora.icu`；服务器上线及本机测试覆盖方法见 [正式部署](../docs/production.md)。从 Finder 启动的已打包应用读取随包 JSON。

开发与打包需要 macOS 15+、Node.js 24、.NET 11 SDK 和 Xcode Command Line Tools。安装包自带 .NET 11.0.1 运行时。Apple Silicon 和 Intel 分别构建。

```bash
cd desktop
npm ci
npm start
npm run dist:mac:arm64
# Intel: npm run dist:mac:x64
```

`scripts/build-backend.cjs` 发布带本地安全修订 SSH.NET 的自包含后端，按运行时分目录存放，避免把 Windows DLL / 本机原生运行时混入 macOS 包。`scripts/package-mac.cjs` 只允许在 macOS 执行，创建临时构建目录，将最终 DMG、ZIP 和两份同名的 `.sha256` 校验文件复制到 `../artifacts/`。构建产物、`backend/`、`node_modules/` 都不提交 Git。应用图标由既有图形生成 `../TermLume.Windows/Assets/TermLume-mac.png`，打包时转换为 ICNS。

### 构建稳定版、Beta 和 RC

不传标签时，打包使用 `desktop/package.json` 的三段版本号。预发布时在 `desktop` 目录给命令追加完整标签。下例同时构建两个架构，选择一个目标版本执行即可。

```bash
# Beta 第 1 版
npm run dist:mac:arm64 -- v0.17.0-beta.1
npm run dist:mac:x64 -- v0.17.0-beta.1

# RC 第 1 版
npm run dist:mac:arm64 -- v0.17.0-rc.1
npm run dist:mac:x64 -- v0.17.0-rc.1
```

标签格式与 Windows 一致。使用 `vX.Y.Z`、`vX.Y.Z-beta.N` 或 `vX.Y.Z-rc.N`。其中 `X.Y.Z` 必须与 Electron、TermLume.Shared 和 TermLume.DesktopBackend 的版本一致，`N` 为 1 到 9 位正整数，不能带前导零。

构建会同时设置 Electron 元数据和 .NET 后端的 `TermLumeReleaseTag`，核对应用包版本与文件名后再复制。不要将稳定版安装包改名当作测试版发布，否则已安装的应用无法正确判断同号 RC 或稳定版更新。以 Apple Silicon 的 RC 第 1 版为例，可以在仓库的 `artifacts` 目录校验文件。

```bash
shasum -a 256 -c TermLume-0.17.0-rc.1-macOS-arm64.dmg.sha256
shasum -a 256 -c TermLume-0.17.0-rc.1-macOS-arm64.zip.sha256
```

### 通过 GitHub Actions 构建

1. 打开 **Actions → macOS desktop → Run workflow**，选中代码所在分支。构建稳定版时留空 `release_tag`，测试版填入完整标签，例如 `v0.17.0-rc.1`。若通过标签触发手动运行并留空该字段，工作流会沿用所选 Git 标签。
2. 等待两个架构的任务通过。下载各自的 Actions 附件并解压，检查 DMG、ZIP 和校验文件。附件保留 14 天，工作流不会自动发布到 GitHub Releases。
3. 按下方说明完成签名、公证与真机验收，再将解压得到的文件附到**同一标签**的 Release。Beta 和 RC 要勾选 **Set as a pre-release**，稳定版保持未勾选。不要把整个 Actions 附件压缩包当作客户端安装包。

## 隔离验证

```bash
python -m pip install paramiko==4.0.0
npm test
npm run test:backend
npm run test:desktop
dotnet run --project ../tests/TermLume.PortableTests -c Release -r osx-arm64
dotnet run --project ../tests/TermLume.AuthenticationTests -c Release -r osx-arm64
# Intel 将运行时改为 osx-x64
```

- `npm test` 验证原生桥的来源 / 操作 / 路径边界、Windows 和 Mac 快捷键，不启动真实桌面。
- `test:backend` 在临时目录生成合成密钥和回环 SSH / SFTP 测试服务器，验证真实桥接、首次信任、认证取消、文件拖放入队、文件夹传输、断点续传、收藏隔离、远端文本与权限修改、日志导出保护、退出和重启后的数据保留。连接测试另启本机跳板机、SOCKS5 和 HTTP CONNECT 代理，验证独立认证、目标切换拦截、端口冲突与转发清理。
- `test:desktop` 用独立临时应用目录和隐藏窗口测试真实 Electron 自定义协议、沙箱、语言资源、设置路径和桥接；不读取真实工作空间，不连接服务器，也不显示日常应用窗口。
- 可移植 C# 测试复用 Windows 的服务器身份、RSA SHA-2、输出洪泛、接收限额、ACK 超时与 SFTP 回归，补充本机文件路径与 Command 保留键检查。

Windows 上可执行上述隔离测试，并交叉发布 `osx-arm64` / `osx-x64` 后端以检查编译。**这不能替代 macOS 运行测试、DMG 挂载安装、实际 Finder 拖放与原生签名验证。** 不要将 Windows 测试通过写成 macOS 真机已验收。

## 桌面和安全约定

- `main.cjs` 独占文件选择框、剪贴板、窗口和子进程。只允许应用主窗口的精确 URL / 主 frame 调用受限通道；凭据窗口只能初始化和提交自己的凭据，不能调用主工作台能力。
- `preload.cjs` 只暴露指定桥方法。主页面不能传入 `hostReply`、`shutdown` 或自行声明拖放的绝对路径。Finder 的真实 File 由预加载层 `webUtils.getPathForFile` 转换；后端逐项验证普通文件、路径范围、链接和队列容量。
- 密码不进入命令行参数、环境变量、工作空间或日志。托管字符串不能保证即时清零。原生窗口关闭或取消返回 `null`，提交时通过受限通道将输入及保存选项交给后端。
- 只有用户勾选并成功连接后才将 SSH 密码或私钥口令写入 macOS 钥匙串。可在「设置 → 连接设置」移除。Agent 使用应用进程继承的 `SSH_AUTH_SOCK`。键盘交互应答不会保存。
- `npm run test:backend` 包含回环 SSH、SFTP 及断点续传测试。`npm run test:credentials` 单独检查 Electron 凭据窗口及 IPC 校验。
- Windows 与 .NET 后端均通过项目引用使用 `TermLume.Shared`，工作区控制器、SSH / SFTP、认证、已知主机、持久化和本地文件服务只有一份实现。平台差异通过 `IWorkspaceHost`、`IWorkspaceDispatcher` 适配；不要在桌面壳或进程入口重复实现业务验证。必须继续使用 `NuGet.config` 固定来源的 `SSH.NET 2026.0.0.2`，不能换回没有接收限额的版本。详细约定见 [架构说明](../docs/architecture.md)。
- 配置 / 日志位于 `~/Library/Application Support/TermLume/`，Electron 浏览器缓存位于其中的 `Desktop/`。替换应用不会重置数据。默认只卸载 `.app`；彻底删除数据必须由用户明确选择并先备份，不递归清理其他目录。
- 退出时检查在线连接和传输，默认继续使用；确认退出后尝试保存双栏普通文件的断点，取消其他任务并释放连接。后端异常退出会停止界面，不自动重新连接或替换损坏配置。

## Developer ID 签名与公证

默认是没有发布者身份的 **ad-hoc 测试包**。为了避免临时签名与 Electron 已签名框架之间的库验证冲突，默认不启用 Hardened Runtime；页面隔离和 Chromium 沙箱仍启用。不要把这种包描述成已公证的正式发行版，也不要建议用户关闭 Gatekeeper。

正式公开发行需要 Apple Developer ID Application 证书及 Apple 公证凭据。由维护者在受保护的构建环境中完成以下配置，勿将证书、口令或 API 私钥提交 Git：

1. 在 `package.json` 的 `build.mac` 移除测试用 `identity: "-"`，设置 `hardenedRuntime: true`，并启用 `notarize: true`；通过 electron-builder 的 `CSC_LINK` / `CSC_KEY_PASSWORD` 注入证书，通过受保护的 Apple 公证环境变量配置认证。
2. 保留 `entitlements.mac.plist` 中 JIT 所需权限，分别验证 Electron 与内置 .NET 后端在签名后可启动；不要通过笼统关闭沙箱解决签名问题。
3. 在每种架构上验证 `codesign --verify --deep --strict TermLume.app`、`spctl --assess --type execute --verbose TermLume.app` 和公证票据，随后使用带下载隔离标记的 DMG 在干净 Mac 安装验收。
4. 退出旧版本、升级并核对主机 / 分组 / 指纹 / 快捷键 / 日志保留；测试中文与英文、密码与加密私钥、指纹变化拦截、磁盘 / 外接卷浏览、Finder 上传、双栏下载 / 取消、缩放和退出确认。

Electron 与 electron-builder 的版本、依赖覆盖项和完整依赖树可分别在 `package.json`、`package-lock.json` 核对。每次发布前在 `desktop` 目录运行 `npm ci` 和 `npm audit`，根据当次审计结果处理依赖风险。Windows 安装包使用 Inno Setup。

「设置 → 关于」支持自动或手动检查 GitHub 正式版，也可选择测试版渠道接收 Beta 和 RC。更新检查按运行架构选择 DMG 或 ZIP，点击下载会打开系统浏览器。安装和发布均需手动完成，见[发布说明](../docs/production.md#发布桌面客户端)。连接超时、保活间隔和 SFTP 操作超时可手动同步，自动重连开关保留在本机。钥匙串中的 IAM 刷新凭据和用户选择保存的 SSH 凭据均不参与工作区同步。
