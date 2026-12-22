# TermLume 正式部署指南

这份指南以**同一台 CentOS 服务器已运行 Aegis-IAM、PostgreSQL 和 Nginx**为例。本次配套版本为 **工作区 API 0.11.0、数据库迁移 008、桌面端 0.18.0**。若现有 API 已为 0.11.0 且迁移已到 008，本次只更新桌面端即可。

| 你现在的情况 | 从这里开始 |
| --- | --- |
| API 已是 0.11.0 且有 001 至 008 | 仅升级桌面补丁时直接[验收](#验收)，跳过建库、停机和迁移 |
| 第一次部署 TermLume | [首次部署](#首次部署) |
| 已有 API 0.10.0 / 006 或 0.9.0 / 005 | [升级](#升级) |
| 服务器上已经返回 `status=ok`，桌面端打不开 | [验收](#验收) |

标为**服务器**的命令在 SSH 终端的 Bash 中执行。标为**你的电脑**的命令在本机执行。

## 首次部署

### 1. 在腾讯云确认域名可以对外访问

查看云服务器的实例地域。**中国内地实例须先完成 `leisora.icu` 的 ICP 备案和腾讯云接入，才能开通域名公网访问。** 等待备案生效时，可以先安装服务并验证服务器本机。 [腾讯云 ICP 备案说明](https://cloud.tencent.com/document/product/1207/45756)

在 DNS 控制台，把 `termlume.leisora.icu` 的 A 记录指向运行 IAM 的服务器公网 IPv4。IAM 和 TermLume 共用原来的 Nginx 和公网 `80/443` 端口。Nginx 按域名选择证书和后端。API 的 `18741` 只在服务器本机监听，数据库的 `5432` 走 Docker 私有网络。 [Nginx 多域名 HTTPS](https://nginx.org/en/docs/http/configuring_https_servers.html#sni)

### 2. 在 IAM 后台登记 TermLume

**你的电脑**打开 `https://iam.leisora.icu`，进入 **接入应用 → 登记应用**。已有 `termlume-desktop` 时，打开该记录核对。域名暂时打不开时，可以先做第 3 至 5 步，公网可访问后再回来登记。

| 表单字段 | 填写值 |
| --- | --- |
| 应用标识 | `termlume-desktop` |
| 应用名称 | `TermLume Desktop` |
| 客户端类型 | 公共客户端（浏览器 / 移动应用） |
| 回调地址 | `http://127.0.0.1:47831/callback/` |
| 允许的授权范围 | `openid`、`profile`、`email`、`offline_access` |

回调地址照填，保留最后的 `/`。`offline_access` 用于重开桌面端时恢复登录。修改已有应用并保存会撤销现有授权。 [IAM 登记示例](aegis-client.json)

### 3. 把部署包放到服务器

**你的电脑**在完整仓库根目录运行下方命令。已有现成的部署包和校验文件时，直接上传即可。

```powershell
python tools/build_production_bundle.py
```

用 SFTP 把 `artifacts/TermLume-0.11.0-api-production.tar.gz` 和同名的 `.tar.gz.sha256` 上传到服务器的发布目录。下面沿用 `/jason/codes/TermLume`，如果文件在 SSH 用户主目录，只需把第一行改为 `release_base="$HOME"`。请用有权限读取和解压文件的账号执行。

```bash
release_base="/jason/codes/TermLume"
release_dir="$release_base/termlume-release-0.11.0"
cd "$release_base" &&
sha256sum -c TermLume-0.11.0-api-production.tar.gz.sha256 &&
mkdir "$release_dir" &&
tar -xzf TermLume-0.11.0-api-production.tar.gz -C "$release_dir" &&
cd "$release_dir"
```

校验成功会显示 `OK`。若 `mkdir` 提示已存在，先核对目录内容，需要重新解压时请换新目录，不要覆盖正在使用的版本。重新 SSH 登录时先进入解压目录。用 Git 部署时，从要发布的版本的仓库根目录继续。

### 4. 在现有 PostgreSQL 中创建 TermLume 数据库

**服务器**需要 Docker Compose v2 和 Python 3.9+。先确认现有 PostgreSQL 容器名，核对 IAM 正在使用的数据库网络、地址和端口。IAM 使用其他环境文件时，把第二行的文件路径换成实际路径。

```bash
sudo docker ps --format 'table {{.Names}}\t{{.Image}}'
sudo grep -E '^EXISTING_POSTGRES_(NETWORK|HOST|PORT)=' /etc/aegis-iam/production.env
```

这三项未写入环境文件时，IAM 使用下表的默认网络、地址和端口。下方建库命令已填好示例，实际值不同时改对应参数。

| 参数 | 示例 | 从哪里找 |
| --- | --- | --- |
| `--container` | `postgres` | 上一步列出的 PostgreSQL 容器名 |
| `--admin-user` | `postgres` | 现有数据库的管理员账号 |
| `--database-network` | `aegis-iam-database` | `EXISTING_POSTGRES_NETWORK` |
| `--database-host` | `aegis-postgres` | `EXISTING_POSTGRES_HOST` |
| `--database-port` | `5432` | `EXISTING_POSTGRES_PORT`，用容器内端口 |

备份数据库后，首次部署运行下方命令。按提示输入现有 PostgreSQL 管理员密码并回车，终端会隐藏输入。已有 TermLume 库和配套配置的实例从升级步骤继续。 [升级](#升级)

```bash
sudo python3 tools/prepare_production.py \
  --issuer https://iam.leisora.icu \
  --initialize-database --container postgres --admin-user postgres \
  --database-network aegis-iam-database --database-host aegis-postgres \
  --database-port 5432 --ask-admin-password
```

看到 `Created termlume database and dedicated roles in the existing PostgreSQL.` 即建库成功。脚本创建一个 `termlume` 数据库和两个专用账号，连接配置保存在 `/etc/termlume`。Docker 网络或数据库权限报错时，按实际错误处理。 [排障](#排障)

### 5. 构建、迁移并启动工作区服务

**服务器**进入已校验的解压目录。以下命令可在 Bash 中直接执行。构建需要访问 Microsoft 容器镜像源和 NuGet。

```bash
sudo docker compose -p termlume-production --env-file /etc/termlume/compose.env \
  -f docker/compose.production.yml config --quiet &&
sudo docker compose -p termlume-production --env-file /etc/termlume/compose.env \
  -f docker/compose.production.yml build --pull workspace-api &&
sudo docker compose -p termlume-production --env-file /etc/termlume/compose.env \
  -f docker/compose.production.yml --profile migration run --rm migrate &&
sudo docker compose -p termlume-production --env-file /etc/termlume/compose.env \
  -f docker/compose.production.yml up -d --no-build --wait --wait-timeout 90 workspace-api &&
sudo docker compose -p termlume-production --env-file /etc/termlume/compose.env \
  -f docker/compose.production.yml ps
```

看到 `Workspace database migrations applied.` 和 `workspace-api` 的 `healthy` 后，检查 API 能否访问 PostgreSQL。使用自定义 API 端口时，按 `/etc/termlume/compose.env` 的 `TERMLUME_API_PORT` 替换 `18741`。

```bash
curl -fsS http://127.0.0.1:18741/healthz
```

成功时服务器本机会返回 `{"status":"ok","version":"0.11.0","framework":"ABP"}`。

启动 API 不会启用定时备份。需要每日备份时，按[数据库自动备份与恢复演练](database-backup.md)安装服务和定时器。手动升级可以单独完成备份。

### 6. 把 TermLume 接到现有 Nginx

使用站点面板或容器代理的实例，按对应的入口配置操作。 [面板或容器中的 Nginx](#面板或容器中的-nginx)

#### 安装 HTTPS 证书

服务器已有可用证书时，可以直接到下一小节填写实际路径。

在腾讯云 **SSL 证书 → 我的证书** 下载覆盖 `termlume.leisora.icu` 的 Nginx 格式证书。解压后，用 SFTP 把 `*_bundle.crt` 和 `*.key` 上传到同一个 SSH 用户的 `~/.termlume-tls/`。可以先在服务器运行 `install -d -m 0700 "$HOME/.termlume-tls"` 创建目录。 [腾讯云 Nginx 证书指南](https://cloud.tencent.com/document/product/1207/47027)

**服务器**运行下方命令。下载文件名不同时，只修改命令中的两个上传路径。

```bash
sudo install -D -v -o root -g root -m 0644 \
  "$HOME/.termlume-tls/termlume.leisora.icu_bundle.crt" \
  /etc/pki/tls/certs/termlume-bundle.crt &&
sudo install -D -v -o root -g root -m 0600 \
  "$HOME/.termlume-tls/termlume.leisora.icu.key" \
  /etc/pki/tls/private/termlume.key
```

#### 添加 TermLume 站点

在解压目录执行下方命令。首次添加站点时会复制模板。已有站点时，用 `sudoedit /etc/nginx/conf.d/termlume.conf` 核对相应内容。

```bash
sudo test -e /etc/nginx/conf.d/termlume.conf ||
  sudo install -m 0644 docker/production/nginx.conf.example /etc/nginx/conf.d/termlume.conf
```

模板默认使用域名 `termlume.leisora.icu`、上面安装的证书路径和 `proxy_pass http://127.0.0.1:18741;`。如果 API 端口改过，或正在用 Let's Encrypt 等其他目录的证书，在站点配置中填实际端口、证书链路径和私钥路径。

#### 检查并重载 Nginx

启用 SELinux 的 CentOS 先恢复相关文件的标签。 [SELinux 标签命令](#selinux-和配置文件权限)

```bash
sudo nginx -t &&
sudo systemctl reload nginx
```

配置检查显示 `test is successful` 且重载成功后，继续验证服务器本机和实际使用的电脑。 [验收](#验收)

## 验收

### 先在服务器检查 Nginx 和证书

这些命令连接服务器本机的 `443`，且会检查对应域名的 HTTPS 证书。TermLume 应返回 `status=ok`，IAM 两行应返回 `HTTP 200`。

```bash
curl --noproxy '*' --resolve termlume.leisora.icu:443:127.0.0.1 \
  -fsS -w '\n' https://termlume.leisora.icu/healthz

for path in /.well-known/openid-configuration /.well-known/jwks.json; do
  curl --noproxy '*' --resolve iam.leisora.icu:443:127.0.0.1 \
    -sS -o /dev/null -w "$path HTTP %{http_code}\n" "https://iam.leisora.icu$path"
done
```

### 再在你的电脑检查公网

在 **Windows 的 PowerShell 或命令提示符**执行下方命令。IAM 两项应返回 `200`，TermLume 应返回 `status=ok`。macOS 或 Linux 用 `curl`，把 `NUL` 换成 `/dev/null`。

```powershell
curl.exe -fsS -m 10 -o NUL -w "IAM discovery HTTP %{http_code}\n" https://iam.leisora.icu/.well-known/openid-configuration
curl.exe -fsS -m 10 -o NUL -w "IAM keys HTTP %{http_code}\n" https://iam.leisora.icu/.well-known/jwks.json
curl.exe -fsS -m 10 https://termlume.leisora.icu/healthz
```

服务器本机通过而电脑访问失败时，先查域名解析、备案接入和公网 HTTPS。 [公网排障](#排障)

### 最后在桌面端登录

首次使用 Windows 桌面端时，在你的电脑运行 `artifacts/TermLume-0.18.0-win-x64-Setup.exe` 安装。打开 TermLume，点击 **使用浏览器登录**，完成 IAM 授权。进入工作区后保存一条测试配置，退出程序并重开，确认可以恢复登录且能看到该配置。团队工作区另用管理员和只读成员验证权限。

## 发布桌面客户端

**先核对工作区 API 为 0.11.0，迁移记录包含 007 和 008。** 仍在使用 API 0.9.0 或 0.10.0 时，请先[升级服务端](#升级)。完成服务器验收后，分发安装包和同名的 `.sha256` 文件。0.9.x 用户需手动安装一次。

从 0.17.0 起，请优先使用[签名与自动发布流程](release-automation.md)。它会先验证 Windows 安装包和校验文件，再公开发布。已启用工作流时请勿同时手工创建同标签的 Release。未配置签名证书的开发包只能手动安装，不应作为签名正式包分发。

手动发布时，请在 [GitHub Releases](https://github.com/JasonZcl/TermLume/releases) 创建版本，选择与安装包对应的代码提交，发布说明见完整仓库的 `docs/releases/0.18.0.md`。

如果没有配置 Windows 签名证书，使用手工发布流程前，先在 GitHub 的 Actions 中停用 `Windows release` 工作流，避免创建版本标签时触发签名任务。保留客户端的签名校验，在发布说明中明确标注未签名并提示手动安装。

1. 准备与客户端版本一致的标签，例如 `v0.18.0`。填写简短的发布说明，客户端按纯文本显示。
2. 附上 `TermLume-0.18.0-win-x64-Setup.exe` 和同名的 `.exe.sha256` 文件。发布 macOS 版本时，按实际架构附上 `TermLume-0.18.0-macOS-arm64.dmg` 或 `TermLume-0.18.0-macOS-x64.dmg`，也支持同名 ZIP。每次发布都要同步替换标签和文件名里的版本号。
3. 确认附件上传完成后再公开发布。打开发布页的 **Assets**，核对安装包和校验文件的名称与大小。GitHub 自动生成的两份 Source code 源码压缩包不算安装包。

**发布后漏传安装包怎么办？** 打开原 Release，点击铅笔图标，补传与该标签版本一致的安装包和校验文件，等上传完成后点击 **Update release**。无需删除或重新创建标签。不要把不同版本的文件改名上传。

旧版客户端可能把缺包的正式版显示成“当前已是最新版本”。从 0.16.1 起，如果存在更高的正式版，但没有任何适合本机的新安装包，「关于」会显示已发布的版本号和缺包提示。草稿和预发布版仍会被忽略。

客户端直接查询 GitHub，不需要在 Nginx、工作区 API 或 PostgreSQL 中新增更新服务。可在「设置 → 关于 → 检查更新」验证。

## 已经部署过，怎样核对服务器版本

桌面端 0.18.0 的团队分权、设备登录提醒和个人数据删除需要工作区 API 0.11.0 和数据库迁移 008。`/healthz` 返回的版本号不能说明服务器已装齐此前的依赖补丁和数据库迁移。

要核对现有实例，在**服务器**执行以下只读命令。示例沿用第 4 步的 PostgreSQL 容器名和管理员账号。若启用了数据库密码验证，按提示输入，密码不要写在命令里。

```bash
api_id=$(sudo docker ps -q \
  --filter label=com.docker.compose.project=termlume-production \
  --filter label=com.docker.compose.service=workspace-api)
sudo docker exec "$api_id" dotnet --list-runtimes
sudo docker exec "$api_id" cat /app/TermLume.Api.deps.json |
  grep -m1 -oE 'Microsoft.Bcl.Cryptography/[0-9.]+'
sudo docker exec -it postgres psql -X -U postgres -d termlume \
  -c 'SELECT version, applied_at FROM public.termlume_migrations ORDER BY version;'
```

当前仓库使用 .NET 和 ASP.NET Core `11.0.1`、`Microsoft.Bcl.Cryptography/11.0.1`，迁移记录应包含 `001` 到 `008_account_security.sql`。若容器 ID 为空或有多行，先用 `sudo docker ps` 确认在运行的 API 容器，再将命令中的 `"$api_id"` 替换为该容器名。若依赖比上述版本旧或缺少迁移，请用当前源码重新生成生产包，按下节升级。不要手动改迁移记录。

## 升级

本节适用于已有独立 `termlume` 数据库的生产环境。即使 PostgreSQL 容器同时运行 IAM、`appdb` 等库，也只需要短暂停止 `workspace-api`。保持 PostgreSQL、IAM 和 Nginx 运行，沿用 `/etc/termlume` 的连接和密码。**跳过首次部署第 4 步，不要重新建库，也不要重启整个 Docker 服务。**

| 目前状态 | 本次迁移命令会执行什么 |
| --- | --- |
| API 0.10.0，最后一条为 `006_workspace_tools.sql` | 仅应用 007、008 |
| API 0.9.0，最后一条为 `005_transfer_owner_guard.sql` | 依次应用 006、007、008。006 增加回收站、个人设置及片段分组，旧片段默认为空分组。此前删除的主机不会补进回收站 |
| API 0.11.0，已有 001 至 008 | 无缺失迁移时不重复执行。按[验收](#验收)核对即可 |

### 第一步　确认目标库并构建新镜像

按上节查看迁移清单。只执行首次部署的 **第 3 步** 上传、校验并解压新包。保留旧发布目录与原镜像。下面命令从部署包根目录执行。SSH 重连后先回来核对当前状态，无需重新定义临时函数。示例使用 `postgres` 容器，发布目录按实际位置调整。

```bash
cd /jason/codes/TermLume/termlume-release-0.11.0 &&
test -s TermLume.Api/Migrations/007_split_editor_roles.sql &&
test -s TermLume.Api/Migrations/008_account_security.sql &&
sudo grep -E '^TERMLUME_(SETTINGS_DIR|DATABASE_NETWORK|API_PORT)=' /etc/termlume/compose.env &&
sudo docker exec -it postgres psql -X -U postgres -d termlume \
  -c "SELECT current_database(), schemaname, tableowner, count(*)
      FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')
      GROUP BY schemaname, tableowner;"
```

确认数据库为 `termlume`，业务表在 `termlume` 模式下，`public` 中的迁移清单也归 `termlume_owner`。如果同一个库里混有其他项目的表，先核实部署和备份范围。以下只读检查适用于第 4 步脚本生成的标准配置，仅输出目标地址、库名和角色，勿直接打印配置文件。

```bash
sudo python3 - <<'PY'
from pathlib import Path
import json
for name, role in [('api', 'termlume_app'), ('migration', 'termlume_owner')]:
    file = Path('/etc/termlume') / (name + '-settings.local.json')
    conn = json.loads(file.read_text())['ConnectionStrings']['Workspace']
    fields = dict(part.split('=', 1) for part in conn.split(';') if '=' in part)
    if fields.get('Database') != 'termlume' or fields.get('Username') != role:
        raise SystemExit('STOP: check ' + name + ' database and role')
    print(name, fields['Host'], fields['Port'], 'termlume', role)
PY
```

两行的地址和端口应指向同一实例，例如 `aegis-postgres 5432`。如果 `TERMLUME_SETTINGS_DIR` 不同于 `/etc/termlume`，请按实际目录调整上面的只读检查和下面的配置备份命令。确认后备份配置并构建镜像。此时旧 API 继续运行。

```bash
cd /jason/codes/TermLume/termlume-release-0.11.0 &&
config_copy=$(sudo mktemp -d /root/termlume-before-0110.XXXXXXXX) &&
sudo cp -a /etc/termlume "$config_copy/" &&
echo "Configuration backup: $config_copy" &&
sudo docker compose -p termlume-production --env-file /etc/termlume/compose.env \
  -f docker/compose.production.yml config --quiet &&
sudo docker compose -p termlume-production --env-file /etc/termlume/compose.env \
  -f docker/compose.production.yml build --pull workspace-api
```

### 第二步　检查备份，再停止旧 API

先让用户同步或导出草稿。运行下面的检查，确认镜像内实际发布的是所需版本。检查失败时保留旧服务。

```bash
sudo docker run --rm --pull never --network none --entrypoint sh termlume-workspace-api:0.11.0 \
  -c 'grep -F "TermLume.Api/0.11.0" /app/TermLume.Api.deps.json'
sudo /usr/bin/python3 tools/database_backup.py upgrade --help
```

本版工具提供 `upgrade` 子命令。若显示 `invalid choice`，说明解压目录中仍是旧脚本，请先从与本文对应的仓库版本更新 `tools/database_backup.py`。无需为更新脚本重新部署 API。

下面按已有 `postgres` 容器、可通过本地套接字使用 `postgres` 管理员的环境举例。只导出 `termlume` 库，保持 PostgreSQL、IAM 和 Nginx 运行。**已有专用备份账号时**，从下面的两条备份命令中去掉 `--local-admin`，使用 `/etc/termlume/backup.password`。不要为了跑备份修改数据库认证规则。

先在旧服务运行时验证备份与隔离恢复。备份使用 `/var/backups/termlume-upgrade/`，不会触发日常轮换。

```bash
cd /jason/codes/TermLume/termlume-release-0.11.0 &&
sudo /usr/bin/python3 tools/database_backup.py upgrade --container postgres --local-admin
```

必须同时看到 `SHA256 OK`、`restore, migrations, tables, role and cleanup OK` 以及 `backup OK`。记录备份目录。若失败，先解决备份问题，保持旧服务运行。

然后仅停止工作区 API，再做最终备份。第二次也需要看到以上三项成功提示，并将停写后的备份加密另存。

```bash
cd /jason/codes/TermLume/termlume-release-0.11.0 &&
sudo docker compose -p termlume-production --env-file /etc/termlume/compose.env \
  -f docker/compose.production.yml stop workspace-api &&
sudo /usr/bin/python3 tools/database_backup.py upgrade --container postgres --local-admin
```

SSH 中断后回到解压目录，按[运维命令](#文件和运维命令)检查容器状态并核对迁移记录及最后一次备份。没有确认停写备份成功时不要迁移。

仅在备份失败、尚未开始迁移且旧容器仍在时，用下方命令恢复旧服务。

```bash
sudo docker compose -p termlume-production --env-file /etc/termlume/compose.env \
  -f docker/compose.production.yml start workspace-api
```

### 第三步　增量迁移并启动 API

```bash
cd /jason/codes/TermLume/termlume-release-0.11.0 &&
sudo docker compose -p termlume-production --env-file /etc/termlume/compose.env \
  -f docker/compose.production.yml --profile migration run --rm migrate &&
sudo docker compose -p termlume-production --env-file /etc/termlume/compose.env \
  -f docker/compose.production.yml up -d --no-build --wait --wait-timeout 90 workspace-api &&
sudo docker compose -p termlume-production --env-file /etc/termlume/compose.env \
  -f docker/compose.production.yml ps &&
curl -fsS https://termlume.leisora.icu/healthz && echo
curl -sS -o /dev/null -w 'HTTP %{http_code}\n' https://termlume.leisora.icu/v1/workspace
sudo docker exec -it postgres psql -X -U postgres -d termlume \
  -c 'SELECT version, applied_at FROM public.termlume_migrations ORDER BY version;'
```

逐项确认迁移显示 `Workspace database migrations applied.`，容器为 `healthy`，健康响应版本为 `0.11.0`，不带令牌访问工作区返回 `HTTP 401`。迁移表共 8 行，最后两行如下。

| 新增迁移 | 作用 |
| --- | --- |
| `007_split_editor_roles.sql` | 增加主机编辑者、片段编辑者和数据库行级权限，原成员及邀请角色保持不变 |
| `008_account_security.sql` | 增加设备登录提醒、注销确认和已删除授权摘要。迁移本身不会删除现有账号 |

### 第四步　验收后发布桌面版

1. 用桌面版 0.18.0 登录，检查已有主机、片段、收藏和个人设置。用测试团队验证主机编辑者不能改片段、片段编辑者不能恢复已删除主机，二者都不能整版恢复或导入配置。
2. 从另一台设备登录测试账号，检查原设备能看到提醒。注销会永久删除 TermLume 个人工作区，不要拿正式账号做删除测试。删除边界及备份保留见[备份指南](database-backup.md)。
3. 再执行第二步中的单次备份命令验证新库的恢复能力。已启用自动备份的实例可按[备份指南](database-backup.md)检查定时器。验收成功后再[发布桌面客户端](#发布桌面客户端)。

若迁移或启动失败，保留迁移命令输出，按[运维命令](#文件和运维命令)查看日志，暂停分发客户端。不要手工改迁移记录。回退前在隔离实例用升级前备份和旧镜像核对数据，处理升级后新增数据、已注销账号和已撤销授权后再切换。不要覆盖共享 PostgreSQL 实例或整卷回滚。

## 排障

| 看到的现象 | 下一步 |
| --- | --- |
| `127.0.0.1:18741/healthz` 失败 | [检查容器和日志](#文件和运维命令)，再核对 API 端口、数据库网络和迁移是否成功 |
| `nginx -t` 提示证书或私钥不存在 | 核对站点的 `ssl_certificate` 和 `ssl_certificate_key` 路径，然后按第 6 步安装对应文件。 |
| 本机 API 正常，HTTPS 返回 `502` | 核对 Nginx 的 `proxy_pass` 端口和 `/var/log/nginx/termlume-error.log`。容器代理检查是否能访问 `workspace-api:8080`。 |
| 服务器本机 HTTPS 正常，电脑访问被重置或超时 | 在电脑上用 `nslookup termlume.leisora.icu` 核对服务器地址，检查公网 `443`。用下方 HTTP 命令检查是否遇到了备案拦截。 |
| HTTP 返回 `302` 并跳到 `dnspod.qcloud.com/static/webblock.html` | 核对腾讯云侧的 ICP 备案和接入状态。生效后，在电脑上重跑公网验收。 [腾讯云域名拦截说明](https://cloud.tencent.com/document/product/243/73180) |
| 桌面端提示无法读取发现文档或签名公钥 | 对照验收中的服务器和电脑结果。两侧可访问时，再看 IAM 的 `issuer` 是否为 `https://iam.leisora.icu`，并核对第 2 步的应用登记。 |
| 桌面端显示 **重新打开工作区**，提示工作区 HTTPS 失败 | 此时已进入读取工作区阶段。先在同一台电脑上验证 TermLume 的 `/healthz`。HTTPS 恢复后再点 **重新打开工作区**。 |
| 手动请求 `/v1/workspace` 返回 `401` 和 `WWW-Authenticate: Bearer` | 这是未带登录令牌的预期结果，说明请求已到工作区 API。接下来用桌面端登录。 |

在 **Windows** 检查 HTTP 跳转时，执行 GET 请求并查看 `Location`。正常应返回 `301`，跳到 `https://termlume.leisora.icu/healthz`。

```powershell
curl.exe -sS -m 10 -D - -o NUL http://termlume.leisora.icu/healthz
```

### 数据库网络或权限

如遇 `network not found` 或数据库名解析失败，在服务器运行下方命令。把 `postgres` 换成实际容器名。默认部署的第二条命令会列出 `aegis-iam-database [aegis-postgres]`。

```bash
sudo docker network ls
sudo docker inspect postgres \
  --format '{{range $name, $network := .NetworkSettings.Networks}}{{println $name $network.Aliases}}{{end}}'
```

如果容器尚未加入现有数据库网络，用 `sudo docker network connect --alias aegis-postgres aegis-iam-database postgres` 连接一次，再把网络和别名写回数据库原有的 Compose 配置，供容器重建时使用。 [Docker 外部网络](https://docs.docker.com/compose/how-tos/networking/#use-an-existing-external-network)

- `pg_hba.conf` 拒绝连接时，用 `sudo docker network inspect aegis-iam-database` 查 `IPAM.Config.Subnet`。将下面示例网段换成实际网段，把规则加在会先命中的通用规则之前。在 PostgreSQL 执行 `SELECT pg_reload_conf();` 后，重试第 5 步失败的命令。示例用于同一主机的私有 Docker 网络。 [PostgreSQL 访问规则](https://www.postgresql.org/docs/17/auth-pg-hba-conf.html)
- `database or role already exists` 时，核对原数据库与配套的 `/etc/termlume`。已有可用配置时按升级执行迁移。首次初始化中断时，先检查库和两个账号是否只创建了一部分。

```text
host  termlume  termlume_owner  172.30.240.0/24  scram-sha-256
host  termlume  termlume_app    172.30.240.0/24  scram-sha-256
```

### SELinux 和配置文件权限

启用 SELinux 的 CentOS，使用实际站点、证书和私钥路径恢复标签，再执行 `nginx -t`。

```bash
sudo restorecon -v /etc/nginx/conf.d/termlume.conf \
  /etc/pki/tls/certs/termlume-bundle.crt /etc/pki/tls/private/termlume.key
```

API 报无法读取配置时，检查 `/etc/termlume` 由 root 持有、权限 `0700`，两份 JSON 为 `1654:1654`、权限 `0400`，以及 Compose 原有的 `:ro,Z` 挂载。`compose.env` 为 root 所有、权限 `0600`。

## 其他配置和日常维护

### 面板或容器中的 Nginx

面板管理宿主机 Nginx 时，在面板添加 `termlume.leisora.icu`，绑定证书，并把 `/` 转发到 `http://127.0.0.1:18741` 或实际回环端口。另一个容器运行代理时，在代理的 Compose 中加入 TermLume 的应用网络，默认是 `termlume-production_default`，上游使用 `http://workspace-api:8080`。两种入口都保留 `Authorization` 请求头和 3 MiB 请求体上限。 [跨 Compose 项目联网](https://docs.docker.com/compose/how-tos/networking/#connecting-multiple-compose-projects)

### 自定义端口或重打包桌面端

- 默认回环端口 `18741` 已被占用时，首次初始化加上 `--api-port` 和空闲端口，并在 Nginx 上游和本机健康检查中使用同一个端口。已部署的实例同步修改 `/etc/termlume/compose.env` 的 `TERMLUME_API_PORT` 与 Nginx 上游，再启动 API 并重载 Nginx。
- 使用自有域名时，更新 IAM 的 issuer、TermLume 初始化命令和 Nginx 站点，并在完整仓库的 `aegis-iam.json`、`workspace-api.json` 填写对应的正式 HTTPS 地址。Windows 用 `powershell -NoProfile -ExecutionPolicy Bypass -File ./tools/Build-Installer.ps1` 生成 `artifacts/TermLume-0.18.0-win-x64-Setup.exe`，macOS 按完整仓库的 `desktop/README.md` 分架构构建。

### 文件和运维命令

| 文件 | 用途 |
| --- | --- |
| `docker/compose.production.yml` | 配置常驻 API 和一次性迁移服务 |
| `docker/production/nginx.conf.example` | 新建 TermLume 的 HTTPS 站点模板 |
| `/etc/termlume/compose.env` | 记录配置目录、数据库网络和 API 回环端口 |
| `/etc/termlume/api-settings.local.json` | 常驻 API 的 IAM 地址和 `termlume_app` 连接 |
| `/etc/termlume/migration-settings.local.json` | 迁移服务的 `termlume_owner` 连接 |
| `TermLume.Api/appsettings.json` | 镜像内的通用日志配置 |

在已校验的解压目录运行以下只读命令。SSH 重连后不需要恢复上次的函数。

```bash
sudo docker compose -p termlume-production --env-file /etc/termlume/compose.env \
  -f docker/compose.production.yml ps -a
sudo docker compose -p termlume-production --env-file /etc/termlume/compose.env \
  -f docker/compose.production.yml logs --tail=100 workspace-api
```

业务活动和审计日志保留七天，容器日志每份最多 10 MiB，最多保留 5 份。备份保留策略见[备份指南](database-backup.md)。
