# TermLume 数据库自动备份与隔离恢复演练

适用于已完成 [生产部署](production.md) 第 5 步的 Linux 服务器。下面假设 PostgreSQL 容器名为 `postgres`，数据库为 `termlume`，管理员为 `postgres`。请从新发布包的解压目录执行命令，例如 `/jason/codes/TermLume/termlume-release-0.11.0`。

| 想做什么 | 从哪里开始 |
| --- | --- |
| 只需要为这次升级备份 | [单次升级备份](#单次升级备份)，无需安装定时器 |
| 第一次开启自动备份 | 按第 1 至 4 步完成首次备份和恢复演练 |
| 每天检查备份 | 第 5 步，可接入自己的监控 |
| 验证已有升级备份或日常备份 | [选择备份目录并演练](#6-升级前备份和定期演练) |

默认每天服务器时间 **03:15** 执行一次，保留最近 **7 份**。同一天的手工备份也占一份。脚本只备份 TermLume 业务数据库。本机 SSH 凭据、Aegis-IAM 库、PostgreSQL 全局角色与密码、服务器配置和证书需分别备份。

## 单次升级备份

以下命令使用与本文配套的 `tools/database_backup.py`。如果仅更新桌面端，API 已是 `0.11.0` 且数据库已执行 `008`，无需为此次更新停止服务或执行迁移。

| 类型 | 默认目录 | 清理方式 |
| --- | --- | --- |
| `upgrade` 的升级备份 | `/var/backups/termlume-upgrade/` | 不自动清理。备份后立即校验并在临时容器中恢复演练 |
| `backup` 的日常备份 | `/var/backups/termlume/` | 每次备份成功后轮换，默认保留最近 7 份。轮换前检查全部相关备份，若损坏则暂停清理并报错 |
| 恢复演练实例 | 临时 Docker 容器及匿名卷 | 只清理由本次演练创建、身份核验通过的容器和卷，保留原始备份 |

在解压目录先执行 `python3 tools/database_backup.py upgrade --help`。如果提示 `invalid choice`，先按[部署包检查](production.md#3-把部署包放到服务器)更新脚本，无需停服。**根据登录方式只执行下面一条命令。**

已有专用备份账号和 `/etc/termlume/backup.password` 时执行以下命令。

~~~bash
sudo /usr/bin/python3 tools/database_backup.py upgrade --container postgres
~~~

尚未建立专用账号，且可通过本地套接字使用容器内的 `postgres` 管理员时执行以下命令。

~~~bash
sudo /usr/bin/python3 tools/database_backup.py upgrade --container postgres --local-admin
~~~

只有同时出现 `SHA256 OK`、`restore, migrations, tables, role and cleanup OK` 和 `backup OK` 才算成功。看到校验通过但演练失败时停止升级。检查容器名称、镜像、磁盘和权限，重新备份并演练。命令不会创建正式库角色、安装定时器或修改 PostgreSQL 认证规则。不要把日常备份目录和手动升级备份目录混用。

## 已在运行 API 0.10.0 的服务器

升级到 0.11.0 时，迁移 007 调整角色和行级权限，008 新增 `termlume.erased_grants` 表。若已按本指南为 `termlume_owner` 设置默认权限，新增表自动授予专用备份账号读取权。**不要重复创建账号或重置密码。** 已在使用专用账号时，先做一次手工备份和演练，再按[增量升级](production.md#升级)执行。迁移后再验证一次。

之前只用容器内的管理员做过手工备份，又准备启用定时备份时，先完成第 1 步，再根据是否已有专用备份账号决定是否需要第 2 步。设置定时器不会替代升级前的停写备份。

## 1. 核对环境并安装工具

在服务器上运行以下命令。若之前已修改服务中的容器名、保留份数或执行时间，先保存现有配置再决定是否覆盖。确认能看到预期的 PostgreSQL 版本、Python 3.9 以上版本和足够的磁盘空间。演练会临时解压整库，Docker 数据目录也要预留空间。

~~~bash
pg_container=postgres
pg_admin=postgres
sudo docker exec "$pg_container" postgres --version
/usr/bin/python3 --version
df -h /var/backups "$(sudo docker info --format '{{.DockerRootDir}}')" 2>/dev/null || df -h /var

sudo install -d -m 0700 /var/backups/termlume /usr/local/libexec/termlume
sudo install -m 0700 tools/database_backup.py /usr/local/libexec/termlume/database_backup.py
sudo install -m 0644 docker/production/termlume-backup.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl --no-pager cat termlume-backup.service termlume-backup.timer
~~~

如果容器名不同，修改上方 `pg_container`，并运行 `sudoedit /etc/systemd/system/termlume-backup.service`，将 `--container postgres` 中的容器名一并改掉。要改保留份数可同时调整 `--keep 7`，最少保留 1 份。这里填写 **Docker 容器名**，与 IAM 使用的数据库网络别名、数据库管理员账号无关。

## 2. 一次性创建备份账号

用管理员执行下列脚本。它会新建一个实例级登录角色，只在已迁移的 `termlume` 数据库内授予读取备份对象所需的权限。若提示角色已存在，停止创建并核实已有角色和授权，避免覆盖现有配置。升级工具时已有专用账号可以跳过本节。

~~~bash
sudo docker cp docker/production/backup-role.sql "$pg_container:/tmp/termlume-backup-role.sql" &&
sudo docker exec -it "$pg_container" psql -X -U "$pg_admin" -d termlume \
  -f /tmp/termlume-backup-role.sql
~~~

确认最后输出 `COMMIT`。接下来为备份账号准备一个专用随机密码。执行第一条命令时按提示输入两次新密码。第二条命令也输入相同的新密码，它只创建新的本机密码文件，已存在时会停止。终端不会回显密码，勿将密码写入命令行。

~~~bash
sudo docker exec -it "$pg_container" psql -X -U "$pg_admin" -d termlume \
  -c '\password termlume_backup'

sudo /usr/bin/python3 - <<'PY'
import getpass, os
password = getpass.getpass('Backup password: ')
if not password or password != getpass.getpass('Repeat password: '):
    raise SystemExit('Empty or different passwords. Retry.')
fd = os.open('/etc/termlume/backup.password', os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, 'w', encoding='utf-8') as stream:
    stream.write(password + '\n')
PY
~~~

备份账号仅获得连接、模式访问、业务表及序列和迁移清单的读取权限。为完整读取每个工作区，角色有 `BYPASSRLS` 权限，能绕过其可读表的行级安全策略。此属性在整个 PostgreSQL 实例生效。请仅授予 TermLume 所需的对象权限，检查其他库的公共授权，切勿让 API 或其他应用复用此账号。参见 [PostgreSQL 行级安全](https://www.postgresql.org/docs/current/ddl-rowsecurity.html) 和 [pg_dump](https://www.postgresql.org/docs/current/app-pgdump.html)。

脚本经 `docker exec` 在容器内部访问 `127.0.0.1`。若现有 `pg_hba.conf` 禁止该连接，请按现有管理方式配置 `host termlume termlume_backup 127.0.0.1/32 scram-sha-256`，并放到会先匹配的更宽规则之前。在共享实例上还可紧随其后拒绝此角色访问其他库及其他来源。无需开放公网 5432 端口。

## 3. 先手工备份，再验证能否恢复

~~~bash
sudo systemctl daemon-reload &&
sudo systemctl start termlume-backup.service &&
sudo /usr/bin/python3 /usr/local/libexec/termlume/database_backup.py status &&
sudo /usr/bin/python3 /usr/local/libexec/termlume/database_backup.py drill
~~~

- 服务启动命令会等备份结束。成功时服务状态可以是 `inactive (dead)`，因为每次只运行一次。
- `status` 应输出目录名、大小、距今小时数和 `SHA256 OK`。校验只证明备份文件与本机清单匹配。
- `drill` 成功的最后一行含 `restore, migrations, tables, role and cleanup OK`。它会用备份时记录的本机 PostgreSQL 镜像 ID 启动一个新容器，禁止拉取镜像，使用 [Docker 隔离网络](https://docs.docker.com/engine/network/drivers/none/)，不映射宿主端口、不挂载现有数据库卷。脚本核对临时容器标识后，在其中完整恢复、对比迁移记录、检查核心表的行级安全和应用权限，然后删除该临时容器和匿名卷。工具没有向现有实例恢复的参数。

只演练可信来源的备份。如果前述任一步失败，先按第 5 步排查。演练通过后再启用定时任务。

## 4. 开启每天自动执行

~~~bash
sudo systemctl enable --now termlume-backup.timer &&
sudo systemctl list-timers --all termlume-backup.timer
~~~

确认 `NEXT` 列的日期和时间。需要改时间时编辑 `/etc/systemd/system/termlume-backup.timer` 里的 `OnCalendar`，运行 `sudo systemctl daemon-reload && sudo systemctl restart termlume-backup.timer`。关闭定时备份可用 `sudo systemctl disable --now termlume-backup.timer`，已有备份仍会保留。

## 5. 日常检查与故障定位

~~~bash
sudo /usr/bin/python3 /usr/local/libexec/termlume/database_backup.py status --max-age-hours 36
sudo journalctl -u termlume-backup.service -n 30 --no-pager
~~~

监控系统可定期运行第一条命令，按进程退出码告警。成功返回 0。没有完整备份、最新备份超过 36 小时、校验失败、上次备份失败或另一个任务持锁都会返回非零。命令自身不会对外发送告警。

| 看到的现象 | 先检查什么 |
| --- | --- |
| `Unit file termlume-backup.timer does not exist` | 尚未安装单元文件，回到第 1 步安装 `.service`、`.timer` 并执行 `daemon-reload`。先确认第 3 步成功，再启用定时器 |
| `Read migration list failed` | 容器名、密码、迁移清单权限、容器内回环连接规则 |
| `pg_dump failed` | 备份磁盘空间、表读取权限、数据库是否正执行迁移 |
| `Check owner and private permissions` | 目录归 root 所有且权限 0700，密码文件及备份文件归 root 所有且权限 0600 |
| `SHA256 mismatch` | 保留原文件排查损坏，选另一份可信备份演练，勿重新生成清单掩盖错误 |
| `source image must be local` | 从受信任的镜像归档恢复原 PostgreSQL 镜像，核对清单中的镜像 ID |
| 备份或演练被系统强行终止 | 检查磁盘和系统日志。用 `sudo docker ps -a --filter label=termlume.drill` 查找可能残留的演练容器，核对名称、标签及无网络状态后再单独处理 |

迁移 008 之后可用下面的只读查询核对新增表。第一列应为 `t`，第二列应为 `f`。第一列为 `f` 时核对创建表的所有者和默认权限，确认 `termlume_backup` 确为专用备份角色后，可仅对该表执行 `GRANT SELECT ON termlume.erased_grants TO termlume_backup;`，再执行第 3 步。不要扩大运行角色权限。

~~~bash
sudo docker exec -it postgres psql -X -U postgres -d termlume \
  -c "SELECT has_table_privilege('termlume_backup', 'termlume.erased_grants', 'SELECT') AS backup_read,
             has_table_privilege('termlume_app', 'termlume.erased_grants', 'SELECT') AS api_direct_read;"
~~~

进行中的备份放在独立暂存目录，完成后才发布。失败时保留之前的完整备份。清理旧备份只处理脚本识别、校验通过且目录内只有规定文件的备份。遇到异常文件时会停止清理并报告失败，请先人工核实。

## 6. 升级前备份和定期演练

先按备份来源选择下面一组命令。`drill` 默认演练所选目录下最新的一份备份，不生成新备份，也不覆盖生产库。每份备份目录应同时包含 `termlume.dump` 和 `termlume.dump.json`。

**升级前的备份**　在解压后的 API 发布目录执行。无需安装定时器。[升级命令](production.md#升级)不自动轮换这批备份。早期版本如果使用了 `/var/backups/termlume-upgrade-0110.*`，请把下面两处路径改成实际目录。

~~~bash
sudo ls -1 /var/backups/termlume-upgrade/
sudo /usr/bin/python3 tools/database_backup.py --directory /var/backups/termlume-upgrade drill
~~~

**日常定时备份**　已按本文安装备份脚本和定时器时执行。默认保留最近 7 份成功备份。

~~~bash
sudo ls -1 /var/backups/termlume/
sudo /usr/bin/python3 /usr/local/libexec/termlume/database_backup.py drill
~~~

要演练较早的一份，在对应命令的 `drill` 后加 `--backup-id 目录名`。将“目录名”替换为上面列出的实际 `termlume-` 开头的子目录名，不含父路径。

建议定期在低峰时段执行演练，升级 PostgreSQL 或清理旧镜像前确认保留了对应镜像。备份包含主机信息等敏感数据，`pg_dump` 自定义格式没有加密。将整份目录和所需镜像通过受控渠道加密保存在异机，独立保管密钥和可信校验值。同机的 7 份备份无法覆盖整机或磁盘丢失。

### 注销后的备份处理

注销 TermLume 账号不会改写现有备份。备份中可能仍包含已删除的配置、设备和活动记录。日常备份按份数轮换，升级前的独立目录及异机副本需要各自设置保留期限、限制读取并按期清理。业务日志保留七天不代表备份在七天后自动销毁。

恢复到注销之前的时间点可能重新引入已删除的个人数据，也可能丢失后续的授权撤销记录及 `erased_grants` 摘要。恢复实例接入生产前，应先在隔离环境核对并处理这些差异，确认旧授权无法访问。不要直接把回退实例接入公网。

遇到真实故障时先停止业务写入、保留现有现场，另行制定切换到恢复实例的步骤。此处的演练在验证后销毁临时实例，不执行生产切换。
