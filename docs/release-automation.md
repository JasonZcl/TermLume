# Windows 客户端自动发布

适用于 Windows x64，从桌面版 0.17.0 开始。只有准备发布安装包的人需要配置本页。日常使用者见[用户手册](user-guide.md)。

## 先选发布方式

| 需求 | 操作 |
| --- | --- |
| 在自己电脑上测试 | 运行 `./tools/Build-Installer.ps1`。默认生成未签名的本机测试包，不具备应用内安装权限。 |
| 签名密钥能在 Windows 证书存储中使用 | 按下文的本地签名步骤生成安装包。也适用于已配置 Windows 密钥提供程序的硬件令牌。 |
| 签名服务允许使用带密码的 PFX | 配置 GitHub 的 `windows-release` 环境。推送发布标签后自动测试、签名和发布。 |

没有可用的代码签名证书时，请先使用本机测试包。不要把 TLS 网站证书、SSH 密钥或自行生成的测试证书当成正式签名证书。若签名提供方禁止导出私钥，请保留原有硬件或托管签名流程，勿尝试导出。

**首次启用需要手动安装一次签名版。** 旧版及未内置发布者证书指纹的客户端仍可在 GitHub 下载。签名版将发布者证书的 SHA-256 指纹写入程序集，后续才可在软件内安装由同一证书签署的兼容版本。更换证书时请通过可信渠道公布新指纹，并安排用户手动升级一次。旧客户端不自动信任新证书。

## 一、确定发布者指纹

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

## 二、配置 GitHub 生产发布环境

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

## 三、发布一个版本

1. 把待发布代码合并到 `main`。确认各桌面项目、`desktop/package.json` 的三段数字版本一致，填写对应的 `docs/releases/0.17.0.md`。预发布版共用这份说明。
2. 在仓库根目录打开 PowerShell，核对远端 `main` 的最新提交和已发布标签。

~~~powershell
git fetch origin main --tags
git log -1 --oneline origin/main
git ls-remote --tags origin 'refs/tags/v0.17.0*'
~~~

3. 确认目标提交无误、标签尚未使用，再执行下面的命令。**推送标签即触发发布。** 想先测试时，将第一行改为 `$tag = 'v0.17.0-rc.1'`。不要同时在网页创建同名 Release。

~~~powershell
$tag = 'v0.17.0'
git tag -a $tag origin/main -m "TermLume $tag"
if ($LASTEXITCODE -ne 0) { throw 'Tag creation failed.' }
git push origin "refs/tags/$tag"
~~~

| 标签 | GitHub 发布类型 | Windows 安装包 |
| --- | --- | --- |
| `v0.17.0-beta.1` | Pre-release | `TermLume-0.17.0-beta.1-win-x64-Setup.exe` |
| `v0.17.0-rc.1` | Pre-release | `TermLume-0.17.0-rc.1-win-x64-Setup.exe` |
| `v0.17.0` | 正式版 | `TermLume-0.17.0-win-x64-Setup.exe` |

4. 打开 **Actions → Windows release**。先检查标签、主分支归属、版本说明并运行桌面回归测试。审核通过后，隔离的 Windows 运行器构建并签署程序、安装器和卸载器，验证签名、版本号、证书指纹、SHA-256 及实际升级器的信任检查，执行隔离安装测试。
5. 最后一个作业重新校验签名和摘要，在 GitHub 创建草稿，上传安装包和 `.exe.sha256`。只有两份附件均上传完成，文件名、大小和 GitHub 返回的摘要都与本地一致，且标签仍指向同一提交，才公开发布。若开启了环境审核，请在运行详情中完成审核。

## 四、验收和失败处理

- 在 [Releases](https://github.com/JasonZcl/TermLume/releases) 展开 **Assets**，核对两份 Windows 附件。GitHub 自动生成的源码压缩包不能替代安装包。
- 用较旧版本在「设置 → 关于」手动检查。正式渠道忽略预发布版。测试渠道可识别更高的测试版和正式版。
- 若签名阶段失败，检查环境名、指纹、证书有效期和签名时间戳服务。密钥存在时也不要在日志里输出其内容。
- 若发布阶段失败，先检查 Releases。发现该次运行留下的未公开草稿时，核实标签、作者和附件，再删除该次失败的草稿并重跑。不要删除或覆盖已公开版本。如果正式版存在且需要修复代码，请提升版本号后重新发布。
- 如果标签已存在且尚未发布，确认标签包含此工作流且属于 `main`。可在 Actions 使用 **Run workflow** 选择该标签重跑，或使用 `gh workflow run windows-release.yml --ref v0.17.0`。选择普通分支会跳过发布。
- 该工作流只发布 Windows 客户端。macOS 仍使用[独立构建流程](../desktop/README.md)，API 和数据库按[生产部署指南](production.md)单独管理。

上传内容校验使用 [GitHub Release 附件 API](https://docs.github.com/en/rest/releases/assets)。本地安装器签名细节见 [Inno Setup SignTool](https://jrsoftware.org/inno-setup/documentation/topic_setup_signtool.htm) 和 [Windows SDK SignTool](https://learn.microsoft.com/en-us/windows/win32/seccrypto/signtool)。

## 本地签名与验证

在装有 Windows SDK x64 SignTool、Inno Setup 6 和对应 .NET SDK 的受信任 Windows 构建机执行。签名身份应出现在当前用户的个人证书存储并具有私钥。使用第一步核对过的指纹。

~~~powershell
$pin = Read-Host 'Publisher certificate SHA256'
./tools/Build-Installer.ps1 -SignerSha256 $pin -ReleaseTag v0.17.0
. ./tools/WindowsRelease.ps1
$release = Get-TermLumeRelease 'v0.17.0' '0.17.0'
Assert-TermLumeReleaseFiles (Resolve-Path ./artifacts).Path $release $pin
~~~

通过后，使用 `artifacts` 中同名的 `.exe` 和 `.exe.sha256`。若选择网页手动发布，按[手动发布步骤](production.md#发布桌面客户端)操作。与自动发布分开执行，避免两个流程使用同一标签。

仅检查发布判断逻辑时，执行 `./tools/Test-WindowsRelease.ps1`。它使用临时文件和模拟响应，不访问 GitHub，也不需要证书私钥。
