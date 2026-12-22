# 桌面客户端发布指南

[手动发布](#手动发布) · [Windows 签名发布](#windows-签名发布) · [本地签名与验证](#本地签名与验证) · [安装与升级](user-guide.md#安装与升级)

## 手动发布

**Windows 1.0.0 按此流程发布。** 本次安装包未签名，用户需要通过浏览器下载并手动安装。请保留发布说明中的未签名提示，保持客户端签名校验开启。

1. **核对代码和版本。** 检查[验收记录](acceptance-1.0.md)中的待确认项。将对应源码和[版本说明](releases/1.0.0.md)合并到 `main`，确认安装包与目标提交一致。构建方法见[开发指南](development.md#构建-windows-安装包)。安装包放在 `artifacts`，无需提交到 Git。
2. **检查发布工作流。** 创建标签前，确认 [Windows release](https://github.com/JasonZcl/TermLume/actions/workflows/windows-release.yml) 已停用。启用时，推送 `v*.*.*` 标签会触发签名发布，同一个标签只用一种发布方式。
3. **准备附件。** 在 `artifacts` 目录按[校验安装包](user-guide.md#校验安装包)核对以下两个文件。重新编译或签名后应重新生成校验文件。

   - `TermLume-1.0.0-win-x64-Setup.exe`
   - `TermLume-1.0.0-win-x64-Setup.exe.sha256`

4. **[新建 GitHub Release](https://github.com/JasonZcl/TermLume/releases/new)。** 首次创建标签时填 `v1.0.0`，Target 选上面核对过的 `main` 提交。已有标签时先确认它指向同一提交。标题填 `TermLume 1.0.0`，正文使用版本说明，上传两份附件。
5. **发布并复查。** 两份文件上传完成后，正式版取消勾选 **Set as a pre-release**，选中 **Set as the latest release** 后发布。在 [Releases](https://github.com/JasonZcl/TermLume/releases) 的 **Assets** 中核对文件名和大小，再下载复核摘要。用较旧版本打开「设置 → 关于 → 检查更新」，确认能找到安装包。

**漏传附件时**，若原 Release 允许编辑，可补传相同版本的缺失文件，上传完成后点 **Update release**。如果版本已锁定或需要替换已发布的安装包，应提升版本号并重新构建发布。不要移动已发布的标签。用户端的缺包提示见[常见问题](faq.md#为什么没有检测到新版本)。

**同时发布 macOS 时**，按[独立构建流程](../desktop/README.md)确认签名、公证和实际架构。对应附件名为 `TermLume-1.0.0-macOS-arm64.dmg` 或 `TermLume-1.0.0-macOS-x64.dmg`，也支持同名 ZIP。发布其他版本时同步修改标签、说明和附件名。

## Windows 签名发布

仅在具备代码签名证书并计划启用应用内安装时使用。可以在 Windows 证书存储中使用签名密钥时，按第一步核对指纹，再跳到[本地签名与验证](#本地签名与验证)。签名提供方允许使用带密码的 PFX 时，才按下面四步配置 GitHub 自动发布。请勿导出禁止导出的私钥，也不要用网站 TLS 证书、SSH 密钥或自行生成的测试证书替代代码签名证书。

**首次启用需要手动安装一次签名版。** 签名版将发布者证书的 SHA-256 指纹写入程序集，后续才可在软件内安装由同一证书签署的兼容版本。更换证书时请通过可信渠道公布新指纹，并安排用户手动升级一次。旧客户端不自动信任新证书。

### 一、确定发布者指纹

这里使用签名证书本身的 DER 编码 SHA-256，共 64 位十六进制字符。Windows 证书详情中的普通 Thumbprint 和安装包的 SHA-256 都不能填入这个位置。

在有签名证书的 Windows 电脑上进入仓库根目录，使用 PowerShell 查询。请向签名证书管理员核对证书用途、颁发者、持有人和有效期。

~~~powershell
. ./tools/WindowsRelease.ps1
Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert |
    Select-Object Subject, Issuer, NotAfter, HasPrivateKey,
        @{Name='SignerSha256'; Expression={ Get-TermLumeSignerHash $_ }} |
    Format-List
~~~

如管理员提供了签名证书的公开 `.cer` 文件，也可以只读取公钥证书的指纹。

~~~powershell
. ./tools/WindowsRelease.ps1
$certificate = [Security.Cryptography.X509Certificates.X509Certificate2]::new(
    (Resolve-Path -LiteralPath 'D:\Signing\publisher.cer').Path)
Get-TermLumeSignerHash $certificate
~~~

### 二、配置 GitHub 生产发布环境

1. 在 GitHub 仓库 **Settings → Environments → New environment** 创建 `windows-release`。将部署限制为发布标签，例如 `v*`。保护 `main` 和发布标签，限制新建、修改及删除标签的人员。若仓库支持，配置审核人，签名前核对提交及工作流改动。
2. 在该环境内添加以下变量和密钥。只填写证书管理员允许用于自动构建的专用签名身份。

| GitHub 设置 | 名称 | 内容 |
| --- | --- | --- |
| Environment variables | `WINDOWS_SIGNER_SHA256` | 第一步核对过的 64 位指纹，去掉空格和分隔符 |
| Environment secrets | `WINDOWS_SIGNING_PFX_BASE64` | 含私钥的带密码 PFX 文件，经 Base64 编码 |
| Environment secrets | `WINDOWS_SIGNING_PASSWORD` | PFX 密码 |

3. 在 **Settings → Actions → General** 确认允许此工作流使用 GitHub 官方 Actions 和发布作业所需的 `contents: write`。工作流使用 GitHub 提供的短期令牌，无需填写个人访问令牌。
4. 确认已经有对应的 [Windows 发布工作流](../.github/workflows/windows-release.yml) 和版本说明。若缺少证书配置、信任链无效或签名时间戳服务不可用，任务会中止。不会退回未签名发布。

如已配置 GitHub CLI，可用下面的命令直接把 PFX 编码后写入指定环境的密钥。命令会修改 GitHub 环境，请先确认仓库和文件路径。密码在 GitHub 界面单独填写，避免进入命令历史。勿将证书、编码后的文本或密码提交到代码仓库。

~~~powershell
$pfxPath = (Resolve-Path -LiteralPath 'D:\Signing\publisher.pfx').Path
[Convert]::ToBase64String([IO.File]::ReadAllBytes($pfxPath)) |
    gh secret set WINDOWS_SIGNING_PFX_BASE64 --env windows-release --repo JasonZcl/TermLume
~~~

保护规则和审核权限可参考 [GitHub 部署环境说明](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments)。

### 三、发布一个版本

1. 把待发布代码合并到 `main`。确认各桌面项目、`desktop/package.json` 的三段数字版本一致，填写对应的 `docs/releases/1.0.0.md`。预发布版共用这份说明。
2. 在仓库根目录打开 PowerShell，核对远端 `main` 的最新提交和已发布标签。

~~~powershell
git fetch origin main --tags
git log -1 --oneline origin/main
git ls-remote --tags origin 'refs/tags/v1.0.0*'
~~~

3. 确认目标提交无误、标签尚未使用，再执行下面的命令。**推送标签即触发发布。** 想先测试时，将第一行改为 `$tag = 'v1.0.0-rc.1'`。不要同时在网页创建同名 Release。

~~~powershell
$tag = 'v1.0.0'
git tag -a $tag origin/main -m "TermLume $tag"
if ($LASTEXITCODE -ne 0) { throw 'Tag creation failed.' }
git push origin "refs/tags/$tag"
~~~

| 标签 | GitHub 发布类型 | Windows 安装包 |
| --- | --- | --- |
| `v1.0.0-beta.1` | Pre-release | `TermLume-1.0.0-beta.1-win-x64-Setup.exe` |
| `v1.0.0-rc.1` | Pre-release | `TermLume-1.0.0-rc.1-win-x64-Setup.exe` |
| `v1.0.0` | 正式版 | `TermLume-1.0.0-win-x64-Setup.exe` |

4. 打开 **Actions → Windows release**。先检查标签、主分支归属、版本说明并运行桌面回归测试。审核通过后，隔离的 Windows 运行器构建并签署程序、安装器和卸载器，验证签名、版本号、证书指纹、SHA-256 及实际升级器的信任检查，执行隔离安装测试。
5. 最后一个作业重新校验签名和摘要，在 GitHub 创建草稿，上传安装包和 `.exe.sha256`。只有两份附件均上传完成，文件名、大小和 GitHub 返回的摘要都与本地一致，且标签仍指向同一提交，才公开发布。若开启了环境审核，请在运行详情中完成审核。

### 四、验收和失败处理

- 在 [Releases](https://github.com/JasonZcl/TermLume/releases) 展开 **Assets**，核对两份 Windows 附件。GitHub 自动生成的源码压缩包不能替代安装包。
- 用较旧版本在「设置 → 关于」手动检查。正式渠道忽略预发布版。测试渠道可识别更高的测试版和正式版。
- 若签名阶段失败，检查环境名、指纹、证书有效期和签名时间戳服务。密钥存在时也不要在日志里输出其内容。
- 若发布阶段失败，先检查 Releases。发现该次运行留下的未公开草稿时，核实标签、作者和附件，再删除该次失败的草稿并重跑。不要删除或覆盖已公开版本。如果正式版存在且需要修复代码，请提升版本号后重新发布。
- 如果标签已存在且尚未发布，确认标签包含此工作流且属于 `main`。可在 Actions 使用 **Run workflow** 选择该标签重跑，或使用 `gh workflow run windows-release.yml --ref v1.0.0`。选择普通分支会跳过发布。
- 该工作流只发布 Windows 客户端。macOS 仍使用[独立构建流程](../desktop/README.md)，API 和数据库按[生产部署指南](production.md)单独管理。

上传内容校验使用 [GitHub Release 附件 API](https://docs.github.com/en/rest/releases/assets)。本地安装器签名细节见 [Inno Setup SignTool](https://jrsoftware.org/inno-setup/documentation/topic_setup_signtool.htm) 和 [Windows SDK SignTool](https://learn.microsoft.com/en-us/windows/win32/seccrypto/signtool)。

## 本地签名与验证

在装有 Windows SDK x64 SignTool、Inno Setup 6 和对应 .NET SDK 的受信任 Windows 构建机执行。签名身份应出现在当前用户的个人证书存储并具有私钥。使用第一步核对过的指纹。

~~~powershell
$pin = Read-Host 'Publisher certificate SHA256'
./tools/Build-Installer.ps1 -SignerSha256 $pin -ReleaseTag v1.0.0
. ./tools/WindowsRelease.ps1
$release = Get-TermLumeRelease 'v1.0.0' '1.0.0'
Assert-TermLumeReleaseFiles (Resolve-Path ./artifacts).Path $release $pin
~~~

通过后，使用 `artifacts` 中同名的 `.exe` 和 `.exe.sha256`。若选择网页手动发布，按[手动发布步骤](#手动发布)操作。与自动发布分开执行，避免两个流程使用同一标签。

仅检查发布判断逻辑时，执行 `./tools/Test-WindowsRelease.ps1`。它使用临时文件和模拟响应，不访问 GitHub，也不需要证书私钥。
