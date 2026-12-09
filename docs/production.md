# TermLume 正式环境部署指南

适用环境：Linux、Docker Engine、Docker Compose v2、Python 3.9+。IAM、TermLume API 和现有 PostgreSQL 位于同一台服务器。桌面程序安装在用户电脑，服务器运行工作区 API。

| 服务 | 正式地址 |
| --- | --- |
| Aegis-IAM | `https://iam.leisora.icu` |
| TermLume API | `https://termlume.leisora.icu` |
| API 反向代理上游 | `http://127.0.0.1:18741` |
| PostgreSQL | Docker 网络中的 `aegis-postgres:5432`，以实际别名为准 |

## 配置清单：每份文件的用途

| 文件 | 使用者 | 配置内容 |
| --- | --- | --- |
| 根目录 `aegis-iam.json` | Windows / macOS 桌面端 | IAM issuer、公共客户端 ID、本机回调 |
| 根目录 `workspace-api.json` | Windows / macOS 桌面端 | 工作区 API 的 HTTPS 地址 |
| `docker/compose.production.yml` | 正式服务器 | API 和一次性迁移任务、网络、挂载、宿主机端口 |
| `docker/production/nginx.conf.example` | HTTPS 入口 | 正式域名、证书路径、代理上游 |
| `TermLume.Api/appsettings.json` | API | 通用日志级别 |
| `/etc/termlume/api-settings.local.json` | 常驻 API 容器 | 正式 IAM 与 `termlume_app` 运行连接 |
| `/etc/termlume/migration-settings.local.json` | 一次性迁移容器 | `termlume_owner` 迁移连接 |
| `/etc/termlume/compose.env` | Compose | 配置目录、已有数据库网络名、宿主机端口 |

桌面端两份 JSON 只随桌面宿主打包，不进入 API 镜像和服务器源码包。API 从挂载的服务器配置读取 IAM 和数据库连接；监听容器内 8080 由镜像设置，生成的生产 JSON 不重复设置监听地址。迁移与运行凭据分别挂载，常驻 API 只获得运行权限。

`docker/compose.development.yml` 和 Windows 本地准备脚本用于开发联调，不包含在正式服务器部署包中。本机开发详见完整源码中的 `docs/postgresql.md`。

## 1. 准备域名与 IAM 客户端

将 `termlume.leisora.icu` 解析到服务器，申请该域名的 HTTPS 证书。只有实际支持 IPv6 时才添加 AAAA 记录。

在正式 IAM 的「接入应用」确认以下公共客户端；已存在时核对其登记，不重复创建：

| 项目 | 值 |
| --- | --- |
| Client ID | `termlume-desktop` |
| 类型 | 公共客户端；授权码 + S256 PKCE |
| Scope | `openid profile email offline_access` |
| 回调地址 | `http://127.0.0.1:47831/callback/`，含末尾 `/` |

回调指向用户电脑上的桌面程序，保持此回环地址。登记样例见 [aegis-client.json](aegis-client.json)。公共桌面客户端不保存 client secret。

```bash
curl -fsS https://iam.leisora.icu/.well-known/openid-configuration
```

返回的 `issuer` 应为 `https://iam.leisora.icu`。API 会通过该 HTTPS 域名获取 JWKS 和校验 UserInfo。

## 2. 上传并解压服务器源码包

在完整源码的开发机生成发布包：

```bash
python tools/build_production_bundle.py
```

输出 `artifacts/TermLume-0.9.0-api-production.tar.gz` 和 `.sha256`。包内只包含 API、共享核心、固定来源 NuGet 包、生产部署文件及本文，不含桌面工程、开发配置、测试、密码或编译输出。

上传这两个文件，在服务器新建的空目录解压，例如：

```bash
sha256sum -c TermLume-0.9.0-api-production.tar.gz.sha256
mkdir termlume-release
tar -xzf TermLume-0.9.0-api-production.tar.gz -C termlume-release
cd termlume-release
```

目录已存在时另选空目录。使用完整 Git 仓库部署时，在项目根目录继续以下步骤。下列命令逐条确认成功后再继续。

## 3. 核对已有 PostgreSQL 和网络

按实际环境填写以下四项；默认值与 Aegis-IAM 生产模板一致。后续参数统一使用这些变量：

```bash
pg_container=postgres
pg_admin=postgres
db_network=aegis-iam-database
db_host=aegis-postgres

sudo docker ps --format 'table {{.Names}}\t{{.Ports}}'
sudo docker network inspect "$db_network"
```

PostgreSQL 容器需要已加入这个网络，并提供 `db_host` 对应的别名。尚未加入时，核对名称后执行一次：

```bash
sudo docker network connect --alias "$db_host" "$db_network" "$pg_container"
```

将网络与别名写入原数据库 Compose，保证数据库容器重建后仍保留连接。网络由已有数据库部署维护，TermLume 复用此网络；API 同时具有自己的出站网络以访问 HTTPS IAM。[Docker 外部网络说明](https://docs.docker.com/compose/how-tos/networking/#use-an-existing-network)

数据库连接使用 Docker 别名和容器内端口 5432，无需开放公网数据库端口。如果 `pg_hba.conf` 限制来源，允许两个 TermLume 角色从实际数据库网段访问 `termlume`。示例网段须以 `docker network inspect` 为准：

```text
host  termlume  termlume_owner  172.30.240.0/24  scram-sha-256
host  termlume  termlume_app    172.30.240.0/24  scram-sha-256
```

规则放在匹配的拒绝规则之前，更改后由管理员执行 `SELECT pg_reload_conf();`。本方案数据库连接限于同机私有 Docker 网络；跨主机接入需另行配置数据库 TLS。

## 4. 首次生成私密配置并建库

先按现有数据库运维流程确认备份。保留上一步变量，在项目根目录执行：

```bash
sudo python3 tools/prepare_production.py \
  --issuer https://iam.leisora.icu \
  --settings-dir /etc/termlume \
  --database-network "$db_network" \
  --database-host "$db_host" \
  --initialize-database --container "$pg_container" \
  --admin-user "$pg_admin" --ask-admin-password
```

工具通过终端读取管理员密码，只创建一个 `termlume` 业务库和两个专属角色，不将管理员密码保存在配置或命令参数中。容器本地 socket 允许管理员免密码认证时，可省略 `--ask-admin-password`。初始化要求显式填写 `--issuer`。

配置目录为 root / 0700；两份 JSON 为 UID / GID 1654、0400，以供非 root 容器读取；`compose.env` 为 root / 0600。两个业务密码随机且不同，常驻服务只挂载运行 JSON。

已有配置会校验后保留，不轮换凭据。同名数据库或角色已经存在时，首次建库会在改动对象之前退出；已有正式数据应沿用匹配的配置，直接执行下一步迁移。中途失败时先检查是否已创建部分对象，再处理，不重复生成密码或删除旧库。[PostgreSQL 建库约束](https://www.postgresql.org/docs/17/sql-createdatabase.html)

## 5. 构建、迁移与启动

在 Bash 中定义唯一的生产入口；新终端重新定义此数组即可：

```bash
production_compose=(sudo docker compose \
  --env-file /etc/termlume/compose.env \
  -f docker/compose.production.yml)

sudo test -f /etc/termlume/api-settings.local.json
sudo test -f /etc/termlume/migration-settings.local.json
"${production_compose[@]}" config --quiet
"${production_compose[@]}" build --pull workspace-api
"${production_compose[@]}" --profile migration run --rm migrate
"${production_compose[@]}" up -d --wait --wait-timeout 90 workspace-api
"${production_compose[@]}" ps
curl -fsS http://127.0.0.1:18741/healthz
```

预期返回 `status=ok`、`version=0.9.0`、`framework=ABP`。迁移任务验证已有校验值并应用待执行的 SQL。已有实例更新时也需运行迁移任务，使 `005_transfer_owner_guard.sql` 的所有权校验生效。API 以受限角色使用 16 张 RLS 业务表。

## 6. 配置 HTTPS 入口

沿用现有 IAM 的宿主机 Nginx 或站点面板，为 `termlume.leisora.icu` 新增 HTTPS 站点，上游为 `http://127.0.0.1:18741`。模板已经填写正式域名，安装真实证书后修改证书路径：

```bash
sudo install -m 644 docker/production/nginx.conf.example /etc/nginx/conf.d/termlume.conf
# 编辑 /etc/nginx/conf.d/termlume.conf 中的证书路径。
sudo nginx -t
sudo systemctl reload nginx
curl -fsS https://termlume.leisora.icu/healthz
```

使用已有面板时通过其站点和证书管理操作，避免重复创建同域名配置。模板透传 Authorization，请求体限制为 3 MiB。[Nginx 代理说明](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_pass)

如果反向代理运行在容器中，在它原有的 Compose 中接入 API 网络，通过 `workspace-api:8080` 访问；代理容器自己的 `127.0.0.1` 不指向 API。此 API 使用独立域名来源，不支持 `/termlume` 路径前缀。验收入口为 `/healthz`。

## 7. 桌面客户端发布与验收

桌面端在**开发机的完整源码仓库**中构建。根目录 `aegis-iam.json` 配置正式 IAM，`workspace-api.json` 配置正式 API，环境变量可覆盖各自 JSON；配置缺失会报错，不使用代码中的第二套地址。

Windows 构建命令：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File ./tools/Build-Installer.ps1
```

发布 `artifacts/TermLume-0.8.1-win-x64-Setup.exe` 和 `.sha256`。macOS 按完整仓库中的 `desktop/README.md` 分架构构建。服务器源码包只用于 API 部署。

验收正式 IAM 登录、工作区读取与保存、关闭重开、注销和授权撤销。旧本机测试数据需要先导出，再在正式账号中确认导入；不同 issuer / subject 的缓存及会话相互隔离，不直接替换数据库账号映射。

## 更新、备份与日常运维

更新前备份 `termlume` 业务库与 `/etc/termlume`，记录可回退的镜像。解压新源码包后重复第 5 节构建、迁移和启动，保留原配置，不重复首次建库。旧版生成的 JSON 中如含默认 `Urls` 字段仍可使用，无需为清理配置重置凭据。已应用 SQL 不修改内容。

```bash
"${production_compose[@]}" logs --tail 100 workspace-api
"${production_compose[@]}" stop workspace-api
```

停止 API 保留数据库。业务日志和审计保留七天；容器运行日志按每文件 10 MiB、最多 5 份轮转，备份与 Nginx 日志由现有运维策略管理。

| 现象 | 检查项 |
| --- | --- |
| 域名无法解析 / HTTPS 失败 | DNS、证书与现有站点入口 |
| Nginx 返回 502 | `127.0.0.1:18741/healthz`、API 健康状态；容器代理检查网络与上游地址 |
| PostgreSQL 连接被拒绝 | Docker 别名、网络、数据库角色和 `pg_hba.conf`，使用容器内端口 |
| 挂载配置读取失败 | 文件 UID 1654 / 0400；SELinux 继续使用 Compose 的 `:ro,Z` 挂载 |
| IAM 登录或 API 认证失败 | 三端 issuer 一致、公共客户端 ID / scope / 回调正确、API 可访问 IAM |
| 初始化提示对象已存在 | 沿用原库与匹配配置，检查已有对象，不重置密码 |
