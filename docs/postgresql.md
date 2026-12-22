# PostgreSQL 工作区（服务端 0.11.0 / 桌面端 0.16.0）

桌面程序通过基于 ABP Framework 10.7.1 的 `TermLume.Api` 访问 PostgreSQL，必须先通过 Aegis-IAM 登录。安装包只携带 API 地址和公共客户端配置；数据库密码只在服务端保存。所有账号和工作区共用一套 API 及 `termlume` 业务库。

正式环境使用 `https://iam.leisora.icu` 和 `https://termlume.leisora.icu`，复用服务器已有 Docker PostgreSQL 的步骤见 [正式部署](production.md)。下文的 Windows 工具、回环端口和 `.env.test` 配置用于本机联调。

## 已接入的数据与功能

| 数据 / 功能 | 保存位置与行为 |
| --- | --- |
| 账号与个人工作区 | 按 IAM 颁发方和用户标识隔离，每个有效账号有一个个人工作区 |
| 共享工作区 | 六种成员角色，支持一次性邀请、退出、成员移除和所有权转让 |
| 主机回收站 | `host_trash` 保存删除的共享主机字段，30 天内可恢复，要求有主机编辑权限 |
| 可选个人设置 | `personal_settings` 按账号、工作区隔离，保存用户主动上传的超时、保活、路线、认证偏好、端口转发模板和远端 SFTP 收藏 |
| 主机、分组、片段 | 工作区内可读，主机和命令片段可分别授权编辑，连接时各自提供凭据 |
| 收藏、最近 SSH 连接 | 按账号、工作区和主机隔离，成员之间不共享 |
| 偏好 | 通用偏好随账号同步；快捷键、字体与侧栏分别保存 Windows / macOS 配置 |
| 配置历史 | 最近 50 个资产版本，可预览和恢复；恢复生成新版本，不回退个人偏好和本机信任 |
| 设备 | 安装实例随机标识、名称、平台、版本和访问时间；与 OAuth 授权绑定，可撤销。记录登录事件及本机已确认的提醒 |
| 注销与旧授权 | `device_grants` 暂存确认票据的摘要和有效期。注销后 `erased_grants` 保留已绑定授权的摘要，拒绝旧授权重建个人数据 |
| 跨设备活动日志 | 仅当前账号自己的事件，服务端保留 7 天；可暂停上传或清空云端个人日志 |
| 服务端审计 | API 生成的配置、成员、安全操作，保留 7 天；所有者 / 管理员可看，运行角色不能任意修改或删除 |
| 指纹参考 | 管理员发布；成员在可信渠道核验并通过原生确认后才能采用到本机 |
| 离线修改 | 本机持久队列，最多 200 项 / 4 MiB；恢复服务后重试，操作 ID 去重，冲突需显式处理 |
| 导入 / 导出 | 原生文件对话框；导出当前草稿，导入合并配置；不含私钥路径和本机信任 |
| SSH 凭据 / 私钥 | 密码或私钥口令可选保存在本机系统凭据库。私钥、路径和交互回答不上传。认证方式偏好可选择同步 |
| 会话 / 传输队列 | 会话仅在运行时存在。双栏普通文件断点仅在本机加密保存，不写入数据库，不在设备间迁移 |
| 登录刷新凭据 | Windows 凭据管理器 / macOS 钥匙串，不进入页面、JSON、日志或数据库 |

跨设备日志会在客户端和服务端双重过滤：只保留事件代码、时间、主机等有限元数据，以及白名单数值、方向和指纹。消息原文、异常详情、任意字段、路径和终端输入输出不会上传。主机地址和用户名仍属于可同步元数据；不要在主机名、备注或命令片段中保存秘密。

服务端业务日志按连续 7 × 24 小时保留：活动日志以服务端 `received_at` 为准，审计以 `created_at` 为准。过期记录立即从查询结果排除；API 启动时及每小时执行物理清理，包括不再登录或上传的账号。停机期间暂停清理，恢复服务后补做。数据库提供无参数、固定期限的清理函数，运行角色仍没有审计表的 UPDATE / DELETE 权限。本机活动日志维持最多 2,000 条；数据库备份和容器运行输出由各自运维策略管理。

## 启动本机测试 API

本机 Docker 使用 `docker/compose.development.yml`，由下面的 Windows 工具准备测试配置。桌面端默认是正式地址；需要联调本机 API 时，在启动桌面的同一终端设置：

```powershell
$env:TERMLUME_IAM_ISSUER = 'http://localhost:18080'
$env:TERMLUME_WORKSPACE_API_URL = 'http://127.0.0.1:18741'
dotnet run --project TermLume.Windows
```

先启动上一级 `Aegis-IAM` 项目的 Docker 测试环境，然后在本仓库运行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File ./tools/Start-WorkspaceApi.ps1
Invoke-RestMethod http://127.0.0.1:18741/healthz
```

脚本从 `../Aegis-IAM/.env.test` 读取端口与 issuer，通过已有 PostgreSQL 容器中的管理员环境初始化独立业务库，不修改 IAM 的数据库和客户端登记。密码经标准输入传递，不进入命令行或控制台。

| 项目 | 本地测试值 |
| --- | --- |
| PostgreSQL 容器 | `aegis-iam-test-postgres-1` |
| PostgreSQL 地址 | `127.0.0.1:54330`，取自 IAM 测试配置 |
| 数据库 / schema | `termlume` / `termlume` |
| 迁移角色 | `termlume_owner`，仅用于迁移 |
| API 运行角色 | `termlume_app`，非超级用户、非表所有者、不可绕过 RLS |
| API | `http://127.0.0.1:18741` |
| IAM / 客户端 | `http://localhost:18080` / 公共客户端 `termlume-desktop` |

服务端配置及随机角色密码位于 Git 忽略的 `.local/`。启动、备份、恢复和 Docker 配置脚本会自动收紧该目录权限：Windows 仅允许当前用户、SYSTEM 和管理员，其他平台使用 700。API 发布到 `.local/api` 并在后台运行，PID、标准输出和错误输出也保存在 `.local/`。重复启动只停止记录的、路径匹配的 API 进程。`-SkipBuild` 复用发布文件，`-PrepareOnly` 初始化并迁移后不启动。停止本机 API：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File ./tools/Stop-WorkspaceApi.ps1
```

桌面端读取根目录 `workspace-api.json` 的 `baseUrl`，也可设置 `TERMLUME_WORKSPACE_API_URL`。HTTPS 为默认要求，仅回环测试地址允许 HTTP。当前回环地址只服务这台电脑；其他设备需要能访问的 HTTPS API 和 IAM 地址。

## 工作区与权限

从左侧工作区按钮进入管理页。新建或凭邀请码加入后，可选择切换；切换会关闭 SSH / SFTP 连接、取消传输，各工作区待同步修改分别保留。所有者不能直接退出，须先转让给现有成员。个人工作区不能邀请成员、单独删除或转让。

| 操作 | 所有者 | 管理员 | 编辑者 | 主机编辑者 | 片段编辑者 | 只读成员 |
| --- | --- | --- | --- | --- | --- | --- |
| 读取配置与历史、连接主机、修改个人偏好和收藏 | 是 | 是 | 是 | 是 | 是 | 是 |
| 编辑主机与分组、查看回收站和恢复主机 | 是 | 是 | 是 | 是 | 否 | 否 |
| 编辑命令片段和片段分组 | 是 | 是 | 是 | 否 | 是 | 否 |
| 导入配置或恢复整个历史版本 | 是 | 是 | 是 | 否 | 否 | 否 |
| 邀请、管理非所有者成员、发布指纹参考、查看团队审计 | 是 | 是 | 否 | 否 | 否 | 否 |
| 转让或删除共享工作区 | 是 | 否 | 否 | 否 | 否 | 否 |

从「工作区 → 成员与邀请」设置角色。邀请默认只读。新增的 `hostEditor` 和 `snippetEditor` 拆分写权限，不隐藏另一类配置。需要限制可见范围时，请分开建共享工作区。旧版客户端可能把新角色当成只读成员，建议成员先升级桌面程序再调整角色。

邀请码为 256 位随机值，服务端只保存散列；默认 24 小时，API 可指定 1 至 168 小时。仅向预期成员分享。使用后其他账号不能再次领取，同一成员可安全重试丢失的加入响应。

设备撤销绑定已签发令牌的 `gid`。去掉设备头或换设备标识不能绕过撤销，刷新同一 grant 也不会恢复权限。在线桌面端在下一次请求或 30 秒检查时退出并关闭连接；再次使用需要重新登录。此操作撤销 TermLume 工作区访问，不影响用户在其他应用的登录。

### 设备提醒与注销

其他设备新登记、被撤销后重新授权或平台变化时，已登记设备可查看登录提醒。在线客户端每分钟检查一次，每台设备独立确认。旧设备在升级时不会批量产生提醒。确认提醒不会撤销访问，遇到不认识的设备可直接撤销。

注销前先转让或删除本人拥有的共享工作区，切回个人工作区，结束 SSH、SFTP 和传输，处理待同步修改。注销确认的有效期为 5 分钟，绑定本人、当前设备和当前授权。

- 服务端删除 TermLume 个人工作区、个人配置、成员关系、设备与个人活动数据，保留不可用于登录的旧授权摘要。再次通过 IAM 取得新授权后可创建空白账号。
- 共享工作区仍保留团队资产和历史，例如历史版本里的操作人显示名。团队审计清除该用户的关联与显示名，沿用七天保留期。Aegis-IAM 账号及其他应用数据不受影响。
- 当前设备尝试清理账号缓存和本机凭据，请核对清理结果。其他设备上的离线副本、已导出的文件、外部私钥和已有数据库备份需另行管理。

## 缓存、离线与冲突

本机缓存按 `API + issuer + client ID + sub` 的散列隔离。个人目录默认为 `accounts/<账号标识>/`，共享目录为其下 `workspaces/<工作区 ID>/`。在其他设备注销后重新开通时，如检测到个人工作区 ID 变化，会为新工作区使用单独目录，避免带入旧草稿和信任。`workspace.json` 保存当前草稿及本机私钥路径 / 信任，`pending-changes.json` 保存已确认快照和待提交操作。切换账号或工作区会取消旧请求；旧回复和文件对话框不得写入新工作区。

可按工作区启用本机配置加密，密钥由系统凭据库保护。加密覆盖工作区、待同步修改、连接路线、端口转发模板、SFTP 收藏、终端布局、凭据索引和本地活动日志。导出的草稿、服务端数据库和备份各自管理。

API 暂时不可达时，已通过 IAM 校验且有本账号缓存的设备可以读取并修改草稿。队列先落盘，再尝试提交；新主机和片段使用稳定标识，服务端在事务中记录操作 ID。响应丢失、重启、重试不会重复创建或反复切换收藏。IAM 仍必须验证登录，缓存不会绕过 IAM；服务端拒绝授权时也不会降级为缓存登录。

冲突时暂停重放并保留草稿。可先「导出草稿」留存，再选择「对比并处理」，按记录决定保留哪些本机修改，其余记录使用云端版本。冲突预览和提交时分别校验当前角色，已失去编辑权限的记录不能重放；已提交到服务端的操作不会因放弃队列回退。文件导入、历史恢复和工作区删除须先处理待同步修改。

旧版根目录的 `workspace.json` 不自动归属账号。确认导入后，先生成 `workspace.pre-postgres.json` 并落盘归属，再请求 API；网络失败也不能被其他账号领取。原文件和备份保留。私钥路径和信任只保留在当前设备，不通过旧配置导入上传。

## 服务端边界与迁移

### 接口概览

| 方法与路径 | 用途 |
| --- | --- |
| `GET /healthz` | 匿名健康检查，检查实际数据库并返回服务端版本 |
| `GET /v1/workspace` | 读取个人或选定工作区的快照 |
| `POST /v1/workspace/changes` | 提交带预期修订号及可选操作 ID 的配置修改 |
| `POST /v1/workspace/import` | 将校验通过的导入配置合并到工作区 |
| `POST /v1/workspace/actions` | 工作区、成员、设备、历史、日志与指纹管理；`capabilities` 返回服务端版本和能力 |

0.10.0 新增 `hostTrash.list`、`hostTrash.restore`、`personal.read` 和 `personal.save`，均经 `POST /v1/workspace/actions` 调用。前两项要求主机编辑权限，后两项仅操作本人的配置。个人配置有独立修订号，清空后保留版本，避免旧设备覆盖。片段分组存入 `snippets.group_name`，已有片段默认无分组。

0.11.0 的 `capabilities` 增加 `splitEditorRoles`。工作区描述使用 `canEditHosts`、`canEditSnippets` 分别表示两类写权限，`canWrite` 仍表示完整编辑权限。新增 `device.alerts`、`device.review`、`account.prepareDelete` 和 `account.delete`，通过同一个操作接口处理设备提醒和两步注销。首次部署和升级均执行到 `008_account_security.sql`。生产定时备份和恢复演练见 [数据库备份](database-backup.md)。

业务请求通过 `Authorization: Bearer <access-token>` 认证，可携带 `X-TermLume-Workspace`、`X-TermLume-Device`、`X-TermLume-Version` 和 `X-TermLume-Platform`。工作区与设备使用不带连字符的 GUID；平台为 `windows` 或 `macos`。这些请求头是选择参数，仓储仍核验成员权限及设备授权绑定。错误响应为 `{ "error": "安全的错误说明" }`，状态码区分 400 / 401 / 403 / 404 / 409 / 413 / 503；缺失或无效 Bearer 令牌的认证质询带有 `WWW-Authenticate: Bearer`。

JSON 请求严格拒绝未知顶层字段、缺失必填参数和无效类型，正文上限为 3 MiB，工作区本身上限为 2 MiB。日志详情按允许字段过滤，无效或空的可选详情被丢弃，日志批次结构无效时返回 400。

### 认证、事务与版本迁移

API 只接受 `termlume-desktop` 的签名访问令牌（实际 client ID 为 `termlume-desktop`），校验 RS256、issuer、audience、用途、`sub/sid/gid/openid`，拒绝管理台和 ID 令牌。每次请求再调用 IAM UserInfo 校验实时会话 / grant，且核对 subject。JWKS 有缓存与受限即时轮换刷新。不启用 CORS，拒绝 Origin 请求，不记录令牌或请求正文。

19 张业务表启用 RLS。事务内从已验证身份设置 issuer / subject；工作区、成员和资产按角色授权，个人状态按账号隔离。少量固定 search_path 的安全定义函数处理当前角色、邀请兑换、所有权转让和修订号；运行角色只能直接修改工作区名称，不能任意更改 owner 或修订号。审计表只授予 SELECT / INSERT。

RLS 身份由可信 API 设置，数据库运行凭据必须由服务端保管。它用于约束业务查询和隔离账号，不能代替 API 认证，也不应把运行角色的数据库访问权交给桌面用户。连接上下文仅在当前事务有效，归还连接池后不会保留前一账号身份。

`001` 创建个人数据，`002` 修复级联删除，`003` 增加协作和同步数据，`004` 增加七天日志保留规则，`005` 收紧数据库所有权转让的身份校验，`006` 增加回收站、个人设置与片段分组。`007` 拆分主机及片段编辑权限，按资产类别写入。`008` 增加设备提醒与个人数据删除保护。版本与 SQL 的 SHA-256 记录在 `public.termlume_migrations`，迁移在事务与部署锁中执行。已有个人工作区会迁为个人类型并补所有者成员。

从 API 0.10.0 / 006 升级时，只需增量应用 007、008。从 0.9.0 / 005 升级时，迁移器会先补 006。同一 PostgreSQL 实例内的 IAM 数据库无需迁移。请按[正式部署指南](production.md#升级)先备份、演练再升级。

新增结构变化应增加下一份迁移，不修改已有 SQL 的语句、注释或换行内容。ABP 宿主及应用服务复用已有仓储事务，服务端框架迁移不新增业务库。

## 本机测试库的备份与恢复

以下脚本适用于 Windows 开发环境。共享生产实例按[数据库备份](database-backup.md)执行，恢复演练使用独立临时容器。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File ./tools/Backup-WorkspaceDatabase.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File ./tools/Restore-WorkspaceDatabase.ps1 -BackupFile '完整路径/TermLume-termlume-时间.dump'
```

备份默认保存在 `.local/backups/`，包含 PostgreSQL custom-format dump 与同名 `.dump.json` 清单，记录 SHA-256 和迁移校验值。二进制文件在容器内生成后复制，兼容 Windows PowerShell 5。备份包括工作区配置、历史和审计，应独立保管。

恢复先校验散列和迁移，只允许创建新的 `termlume_restore_*` 数据库，目标已存在则拒绝；不会覆盖 `termlume` 或 IAM 库。恢复权限后执行缺失迁移并写出 `.local/restores/` 中的运行配置，默认验证端口 18745。脚本仅供测试恢复验证，工具不会自动切换服务。迁移角色和运行角色密码单独保管，桌面端本机信任与私钥路径需另行备份。

恢复验收产生的库属于临时资源。验收完成后，操作者应核对名称、连接和备份，再清理临时库及对应配置；正常运行只需要一个 `termlume` 业务库。集成测试直接使用可清理的独立测试身份，结束后清除自己的数据，不额外创建数据库。

## 本机 Docker 部署 API

推荐通过独立 Docker 容器运行 API，和现有 IAM PostgreSQL 共用宿主测试端口。在 Aegis-IAM 测试容器就绪后，一键备份、构建、检查迁移并启动：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File ./tools/Publish-WorkspaceDocker.ps1
Invoke-RestMethod http://127.0.0.1:18741/healthz
docker compose -f docker/compose.development.yml ps
```

镜像为 `termlume-workspace-api:0.11.0`。健康响应包含 `status: ok`、`version: 0.11.0` 和 `framework: ABP`；当前 0.16.0 桌面包可直接连接。需要分步执行时：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File ./tools/Start-WorkspaceApi.ps1 -PrepareOnly
powershell -NoProfile -ExecutionPolicy Bypass -File ./tools/Prepare-WorkspaceDocker.ps1
docker compose -f docker/compose.development.yml build workspace-api
docker compose -f docker/compose.development.yml --profile migration run --rm migrate
powershell -NoProfile -ExecutionPolicy Bypass -File ./tools/Stop-WorkspaceApi.ps1
docker compose -f docker/compose.development.yml up -d workspace-api
Invoke-RestMethod http://127.0.0.1:18741/healthz
```

容器默认绑定本机 18741，使用非 root 用户、只读文件系统、临时目录、无额外 capabilities，重启策略为 `unless-stopped`。镜像内置健康探针，检查 API 与实际数据库连接。此服务仅使用 Bearer 认证，数据保护提供器明确使用内存密钥；登录凭据仍由桌面系统凭据库和 IAM 管理。数据库设置通过 `.local/` 的只读文件挂载，不进入镜像；迁移容器只在显式调用时使用 owner 配置。停止容器可运行 `docker compose -f docker/compose.development.yml down`，不会删除数据库。

本地 Docker 下，签名校验仍使用原 issuer；只有服务端回源改为 `host.docker.internal`。明文 Docker 回源必须显式启用 `Aegis:AllowLocalDockerBackchannel`，仅允许该宿主别名；正式部署使用 HTTPS。浏览器授权和桌面端不接受这个内部回源地址。

## 验证

```powershell
dotnet build TermLume.sln
dotnet run --project tests/TermLume.AuthenticationTests
dotnet run --project tests/TermLume.SecurityTests
# Windows + PowerShell 7.2 以上，使用临时 PostgreSQL 容器验证全新安装和从 0.10.0 升级
pwsh -NoProfile -File tools/Test-WorkspaceUpgrade.ps1
pwsh -NoProfile -File tools/Test-WorkspaceUpgrade.ps1 -Upgrade
# 可选，以下三行需要另行准备专用测试数据库和对应的本地配置
# 使用刚构建的实际 Docker 镜像运行 API 集成测试
$env:TERMLUME_TEST_DOCKER_IMAGE = 'termlume-workspace-api:0.11.0'
node --test tests/workspace-api.integration.cjs
Remove-Item Env:TERMLUME_TEST_DOCKER_IMAGE
node --test tests/*.test.cjs
cd desktop
npm test
npm run test:backend
npm run test:desktop
```

SSH 测试需可导入 Paramiko 的 Python，通过 `TERMLUME_TEST_PYTHON` 指定。PostgreSQL 集成测试默认读取 `.local/api-settings.local.json` 和 `.local/api/TermLume.Api.exe`，以临时签名颁发方、随机 API 端口和可清理账号验证真实数据库，测试结束只清理该临时 issuer 的数据。隔离库可通过 `TERMLUME_TEST_API_SETTINGS`、`TERMLUME_TEST_API_EXECUTABLE`、`TERMLUME_TEST_DATABASE` 指定。

`Test-WorkspaceUpgrade.ps1` 使用一次性 PostgreSQL 17.12 容器、随机回环端口和测试账号，运行 API 集成及设备联调检查。`-Upgrade` 会先创建包含迁移 001 至 006 和旧片段的 0.10.0 测试库，再重复运行迁移并核对数据。最新构建、依赖扫描、修复与回归结果见 [提交前安全检查](security-review-2026-11-20.md)，此前记录见 [2026-11-19 检查](security-review-2026-11-19.md)。macOS 共用实现与界面，本次未在 macOS 机器构建或验收安装包。
