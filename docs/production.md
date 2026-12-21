# TermLume 正式部署指南

这份指南以**同一台 CentOS 服务器已运行 Aegis-IAM、PostgreSQL 和 Nginx**为例。你要在服务器上新增 TermLume 工作区服务，再在自己的电脑上打开 TermLume 桌面端。

| 你现在的情况 | 从这里开始 |
| --- | --- |
| 第一次部署 TermLume | [首次部署](#首次部署) |
| 已有 TermLume 数据库，要发布新版 | [升级](#升级) |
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

用 SFTP 把 `artifacts/TermLume-0.10.0-api-production.tar.gz` 和同名的 `.tar.gz.sha256` 上传到 SSH 用户的主目录。**服务器**执行下方命令。示例解压目录已存在时，把第一行改成一个新目录。

```bash
release_dir="$HOME/termlume-release-0.10.0"
cd "$HOME" &&
sha256sum -c TermLume-0.10.0-api-production.tar.gz.sha256 &&
mkdir "$release_dir" &&
tar -xzf TermLume-0.10.0-api-production.tar.gz -C "$release_dir" &&
cd "$release_dir"
```

校验成功会显示 `OK`。后续服务器命令从解压目录运行，重新 SSH 登录时先进入该目录。用 Git 部署时，从要发布的版本的仓库根目录继续。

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

**服务器**在解压目录整段粘贴。第一段定义本次 SSH 会话使用的 Compose 命令，重连后重新运行这段定义。构建需要访问 Microsoft 容器镜像源和 NuGet。

```bash
termlume_compose() {
  sudo docker compose -p termlume-production \
    --env-file /etc/termlume/compose.env \
    -f docker/compose.production.yml "$@"
}

termlume_compose config --quiet &&
termlume_compose build --pull workspace-api &&
termlume_compose --profile migration run --rm migrate &&
termlume_compose up -d --no-build --wait --wait-timeout 90 workspace-api &&
termlume_compose ps
```

看到 `Workspace database migrations applied.` 和 `workspace-api` 的 `healthy` 后，检查 API 能否访问 PostgreSQL。使用自定义 API 端口时，按 `/etc/termlume/compose.env` 的 `TERMLUME_API_PORT` 替换 `18741`。

```bash
curl -fsS http://127.0.0.1:18741/healthz
```

成功时服务器本机会返回 `{"status":"ok","version":"0.10.0","framework":"ABP"}`。

首次部署完成后请按 [数据库自动备份与恢复演练](database-backup.md) 创建专用备份账号并启用定时器。仅启动 API 不会启用备份。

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

首次使用 Windows 桌面端时，在你的电脑运行 `artifacts/TermLume-0.15.0-win-x64-Setup.exe` 安装。打开 TermLume，点击 **使用浏览器登录**，完成 IAM 授权。进入工作区后保存一条测试配置，退出程序并重开，确认可以恢复登录且能看到该配置。团队工作区另用管理员和只读成员验证权限。

## 发布桌面客户端

**先核对工作区 API 为 0.10.0，迁移记录包含 006。** 仍在使用 API 0.9.0 时，先按下方「升级」操作。完成服务器验收后，分发安装包和同名的 `.sha256` 文件。0.9.x 用户需手动安装一次。

若要让 0.10.0 及后续客户端发现新版本，请到 [GitHub Releases](https://github.com/JasonZcl/TermLume/releases) 发布正式版。

1. 准备与客户端版本一致的标签，例如 `v0.15.0`。填写简短的发布说明，客户端按纯文本显示。
2. 附上 `TermLume-0.15.0-win-x64-Setup.exe` 和同名的 `.exe.sha256` 文件。发布 macOS 版本时，按实际架构附上 `TermLume-0.15.0-macOS-arm64.dmg` 或 `TermLume-0.15.0-macOS-x64.dmg`，也支持同名 ZIP。每次发布都要同步替换标签和文件名里的版本号。
3. 确认附件已上传完成并公开发布。草稿、预发布版以及缺少当前平台安装包的版本不会触发提示。只有高于当前客户端版本的正式版才会提示下载。

客户端直接查询 GitHub，不需要在 Nginx、工作区 API 或 PostgreSQL 中新增更新服务。可在「设置 → 关于 → 检查更新」验证。

## 已经部署过，怎样核对服务器版本

桌面端 0.15.0 的片段分组、个人设置同步和回收站需要工作区 API 0.10.0 和数据库迁移 006。`/healthz` 返回的版本号不能说明服务器已装齐此前的依赖补丁和数据库迁移。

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

当前仓库使用 .NET 和 ASP.NET Core `11.0.1`、`Microsoft.Bcl.Cryptography/11.0.1`，迁移记录应包含 `001` 到 `006_workspace_tools.sql`。若容器 ID 为空或有多行，先用 `sudo docker ps` 确认在运行的 API 容器，再将命令中的 `"$api_id"` 替换为该容器名。若依赖比上述版本旧或缺少迁移，请用当前源码重新生成生产包，按下节升级。不要手动改迁移记录。

## 升级

从工作区 API 0.9.0 升级到 0.10.0 时，沿用服务器上的 PostgreSQL、`/etc/termlume`、IAM 和 Nginx。**跳过首次部署的第 4 步**，不要再初始化数据库、创建应用账号或改密码。安排一个短暂停写窗口，提醒成员先同步或导出离线草稿。

### 第一步　准备新包和回退资料

按上面第 3 步上传、校验并解压到一个新目录。保留旧发布目录、旧 API 镜像，并安全备份 `/etc/termlume` 和数据库角色。下面命令都在**服务器的新解压目录**执行。

```bash
cd "$HOME/termlume-release-0.10.0" &&
sudo test -s /etc/termlume/compose.env &&
sudo test -s /etc/termlume/api-settings.local.json &&
sudo test -s /etc/termlume/migration-settings.local.json &&
test -s TermLume.Api/Migrations/006_workspace_tools.sql &&
echo 'OK'
```

看到 `OK` 再继续。先构建镜像，此时旧 API 仍可使用。SSH 重连后请重新进入新目录并定义下面的函数。

```bash
termlume_compose() {
  sudo docker compose -p termlume-production \
    --env-file /etc/termlume/compose.env \
    -f docker/compose.production.yml "$@"
}
termlume_compose config --quiet &&
termlume_compose build --pull workspace-api
```

### 第二步　停止旧 API，备份并验证现有数据

第一次使用随包备份工具时，先按照 [备份指南](database-backup.md) 第 1、2 步安装工具和创建专用备份账号。已有定时器时避开正在执行的任务。已有经过验证的整库备份流程也可沿用。下列命令仅停止 TermLume 工作区 API，IAM、Nginx 和 PostgreSQL 继续运行。

```bash
termlume_compose stop workspace-api &&
sudo systemctl daemon-reload &&
sudo systemctl start termlume-backup.service &&
sudo /usr/bin/python3 /usr/local/libexec/termlume/database_backup.py status &&
sudo /usr/bin/python3 /usr/local/libexec/termlume/database_backup.py drill
```

记下备份目录并另存到受保护的位置，避免日常轮换覆盖。确认看到 `SHA256 OK` 和 `restore, migrations, tables, role and cleanup OK`。如果此处失败，不要执行迁移。可运行 `termlume_compose start workspace-api` 恢复仍未替换的旧容器，排除备份问题后再安排升级。

### 第三步　迁移并启动新 API

```bash
termlume_compose --profile migration run --rm migrate &&
termlume_compose up -d --no-build --wait --wait-timeout 90 workspace-api &&
termlume_compose ps &&
curl -fsS https://termlume.leisora.icu/healthz
```

应看到迁移成功，容器为 `healthy`，响应版本为 `0.10.0`。按上节查迁移清单，最后一项应以 `006_workspace_tools.sql` 结尾。该迁移给原有片段添加空分组，创建回收站和个人设置表。升级前已删除的主机不会自动进入回收站，可查看历史版本。

### 第四步　验证客户端再发布

1. 按「验收」检查匿名请求返回 401，原账号登录可看到原主机和片段。
2. 用专门的测试主机验证删除、恢复和历史差异。用第二台设备对比个人配置，确认只有主动应用才改变连接方式。
3. 再做一次备份和演练。按 [备份指南](database-backup.md) 第 4、5 步确认定时器已启用，最后分发桌面版 0.15.0。

迁移或启动失败时保留日志和现有数据，停止发布客户端。在新目录运行 `termlume_compose logs --tail 100 workspace-api` 查看启动错误。不要改写迁移清单。迁移后如需回退，在隔离实例用升级前备份和旧版镜像核对数据，确认回退窗口内的新增数据已妥善处理后再切换。恢复演练命令只操作临时容器。

## 排障

| 看到的现象 | 下一步 |
| --- | --- |
| `127.0.0.1:18741/healthz` 失败 | 回到第 5 步看 `termlume_compose ps` 和 `termlume_compose logs --tail=100 workspace-api`。先检查容器和数据库，再检查 Nginx。 |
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
- 使用自有域名时，更新 IAM 的 issuer、TermLume 初始化命令和 Nginx 站点，并在完整仓库的 `aegis-iam.json`、`workspace-api.json` 填写对应的正式 HTTPS 地址。Windows 用 `powershell -NoProfile -ExecutionPolicy Bypass -File ./tools/Build-Installer.ps1` 生成 `artifacts/TermLume-0.15.0-win-x64-Setup.exe`，macOS 按完整仓库的 `desktop/README.md` 分架构构建。

### 文件和运维命令

| 文件 | 用途 |
| --- | --- |
| `docker/compose.production.yml` | 配置常驻 API 和一次性迁移服务 |
| `docker/production/nginx.conf.example` | 新建 TermLume 的 HTTPS 站点模板 |
| `/etc/termlume/compose.env` | 记录配置目录、数据库网络和 API 回环端口 |
| `/etc/termlume/api-settings.local.json` | 常驻 API 的 IAM 地址和 `termlume_app` 连接 |
| `/etc/termlume/migration-settings.local.json` | 迁移服务的 `termlume_owner` 连接 |
| `TermLume.Api/appsettings.json` | 镜像内的通用日志配置 |

在第 5 步定义 `termlume_compose` 后，可执行 `termlume_compose ps` 查看状态，或执行 `termlume_compose logs --tail=100 workspace-api` 查看日志。`termlume_compose stop workspace-api` 停止 API，数据库由原有的 PostgreSQL 部署继续管理。业务活动和审计日志保留七天，容器日志每份最多 10 MiB，最多保留 5 份。
