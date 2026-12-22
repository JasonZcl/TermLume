# TermLume 1.0.0 验收记录

2026-12-22 本地验证。目标为 Windows x64 桌面端 1.0.0、TermLume.Api 0.11.0 和数据库迁移 008。以下是开发机实测范围，公开发行状态见 [GitHub Releases](https://github.com/JasonZcl/TermLume/releases)。

## 本次结果

| 项目 | 验证方式及结果 |
| --- | --- |
| 关闭与重新打开 | Windows 11 build 26300。隔离 WPF / WebView2 测试使用本机模拟 IAM、模拟工作区同步和真实 Windows 凭据库，关闭四次窗口只触发一次授权。两次点 × 后重新创建窗口可恢复工作区、主题与侧栏宽度，主动退出账号后再次打开显示登录页。另有桌面后端跨进程恢复和刷新中退出测试。未使用生产账号。 |
| 12 路 SSH | 通过本机回环服务运行 300 秒，每路至少 60 次保活，五轮独立回显与输出确认通过。第 13 路在索取凭据前被拒绝。断开后 12 路均可重新建立，退出后测试服务端通道归零。仅代表短时稳定性。 |
| SSH Agent | 在一次性 Linux 容器中使用 OpenSSH 10.2p1、临时 Agent 和临时密钥。12 路并发认证、回显、保活和退出清理通过。 |
| SFTP 大文件下载 | 实际传输 10,737,418,313 字节（10 GiB 加 73 字节）。断线后确认落盘 4,311,678,976 字节，重启桌面后端并手动重连，从相同偏移恢复。约 314 秒收齐，472 秒完成应用校验和提交，481 秒独立 SHA256 复核一致，临时数据已清理。只代表本机回环下载。 |
| 多人和离线修改 | 隔离 API 和双客户端合计 32 项检查通过。包含成员分权、停服期间保存草稿、重新上线、冲突确认和合并。 |
| 数据库 | 一次性 PostgreSQL 17.12。验证从迁移 006 重复升级到 008、保留旧片段、空库初始化、权限检查、备份校验以及隔离恢复后的业务数据。生产配置及备份自动测试 17 项通过（含 8 项备份测试）。本地使用 .NET 发布目录与原 Dockerfile 的运行阶段构建临时 API 镜像，通过生产 Compose 在隔离环境启动并完成健康检查。未连接生产数据库。 |
| 安装升级 | 75 项安装器断言通过。使用 Git 历史中的 0.12.0 安装器源码和 1.0.0 的安装器源码，分别以隔离产品 ID 和模拟程序文件构建。直接升级后配置、日志及 WebView2 缓存保留。另由当前工作区存储代码读写旧版格式样本，复查主机、收藏、指纹、片段与偏好。未在用户的真实安装上做覆盖试验。 |
| 更新与安全 | 验证 0.18.0 识别正式 1.0.0、同版本不降级、缺少附件和错误更新包的处理。NuGet（含间接依赖）和 npm 审计未报告已知漏洞。依赖审计和自动回归不能排除全部风险。 |
| 回归 | Release 编译零警告、零错误。493 项认证及核心检查、90 项安全回归、182 项前端和桌面单测、84 项后端集成检查、9 项锁定检查、6 项窗口几何检查通过。两项 Electron 界面测试在多套任务同时运行时超时，原有超时设置下逐项复测均通过。 |

## 公开稳定版前仍需确认

- 本次验收目标为 12 路 SSH 连续运行 2 小时。保留完整日志，核对每轮输出、保活、退出清理和测试进程退出码。休眠、断电、提前结束或缺失结束记录均不计通过。
- 在 Windows 10、Windows 11 的真实安装上核对系统 Agent、Windows Hello、窗口跨屏缩放、锁屏唤醒和实际账号授权。另测公网和真实服务器上的长连接、大文件上传。Linux Agent 和本机回环下载不能覆盖这些场景。
- 团队当前选择手工分发未签名包。它无法提供发布者身份验证，不能走应用内签名安装流程。保留客户端验证。外部分发时明确标示未签名，若恢复签名计划按[签名发布流程](release-automation.md)验收。
- macOS 不在本次 Windows 安装包的验证范围内。独立发布前需实机验证、签名与公证。
- 本次未部署生产 API。现有生产 PostgreSQL 18 环境的日常备份与恢复演练仍按[数据库备份](database-backup.md)执行。

## 如何复测

从仓库根目录运行。准备 .NET 11、Node.js 和 Python。以下示例使用 PowerShell，测试期间不需要提供任何生产凭据。建议逐项运行，避免多套编译、Docker 和图形测试互相争用资源。

### SSH 并发与长连接

```powershell
$venv = Join-Path $PWD '.local/test-python'
if (-not (Test-Path "$venv/Scripts/python.exe")) {
    python -m venv $venv
}
$env:TERMLUME_TEST_PYTHON = "$venv/Scripts/python.exe"
& $env:TERMLUME_TEST_PYTHON -m pip install paramiko==4.0.0
dotnet run --project tests/TermLume.SshStabilityTests -c Release -- --seconds 300
```

用下方命令手动复测时，请保持终端打开并让电脑连续运行 2 小时。先完成上面的短测，再执行下方命令。脚本不修改系统电源策略。

```powershell
$log = Join-Path $PWD ('.local/ssh-2h-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.log')
dotnet run --project tests/TermLume.SshStabilityTests -c Release --no-build -- --seconds 7200 2>&1 | Tee-Object -FilePath $log
if ($LASTEXITCODE -ne 0) { throw "SSH 长测未通过，检查 $log" }
```

Linux 独立 Agent 验证要求已安装 Python、Paramiko、`ssh-agent`、`ssh-add` 和 `ssh-keygen`。只在隔离测试环境执行 `dotnet run --project tests/TermLume.SshStabilityTests -c Release -- --agent`。不要导入个人密钥。

### SFTP 断线和重启

沿用上述 Python 环境，先按[桌面端构建说明](../desktop/README.md)安装依赖。临时文件所在分区请至少预留 22 GiB。脚本只使用生成的文件，正常结束会清理测试目录。

```powershell
node desktop/scripts/build-backend.cjs
node desktop/tests/sftp-large.acceptance.cjs 32
node desktop/tests/sftp-large.acceptance.cjs 10240
```

参数以 MiB 计，实际文件额外增加 73 字节。断线后以客户端确认写入的数据为准。重连时会先重读两端已传的前缀，传输完成后还要校验完整文件，期间进度可能暂时不变。

### Windows 跨版本升级

需要完整 Git 历史、Windows x64 和 Inno Setup 6。安装测试另用随机产品标识和临时数据目录，不运行历史正式包。第一条构建命令会刷新本地 artifacts 下的同版本安装包和校验文件。

```powershell
$build = Join-Path $env:TEMP ('TermLume-qa-' + [guid]::NewGuid().ToString('N'))
./tools/Build-Installer.ps1 -BuildDirectory $build
./tools/Test-Installer.ps1 -BuildDirectory $build -UpgradeFrom012
dotnet run --project tests/TermLume.AuthenticationTests -c Release -r win-x64
```

### 工作区、数据库与备份

安装并启动 Docker，准备 `postgres:17.12-alpine` 镜像。在 Windows PowerShell 7.2 以上的独立进程中运行。使用一次性数据库、随机测试凭据及独立临时工作区，避免连接生产实例。

```powershell
pwsh -NoProfile -File tools/Test-WorkspaceUpgrade.ps1 -Upgrade -VerifyBackup
$env:TERMLUME_TEST_POSTGRES_IMAGE = 'postgres:17.12-alpine'
python tests/test_database_backup.py -v
```

其余回归命令见[开发指南](development.md)。对外发布前请再次核对版本、目标提交、实际安装包和校验文件。
