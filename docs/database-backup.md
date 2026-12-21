# TermLume 数据库自动备份与隔离恢复演练

适用于已完成 [生产部署](production.md) 第 5 步的 Linux 服务器。下面假设 PostgreSQL 容器名为 `postgres`，数据库为 `termlume`，管理员为 `postgres`。请从新发布包的解压目录执行命令。

| 想做什么 | 从哪里开始 |
| --- | --- |
| 第一次开启自动备份 | 按第 1 至 4 步完成首次备份和恢复演练 |
| 每天检查备份 | 第 5 步，可接入自己的监控 |
| 升级前另存一份，或验证旧备份 | 第 6 步 |

默认每天服务器时间 **03:15** 执行一次，保留最近 **7 份**。同一天的手工备份也占一份。脚本只备份 TermLume 业务数据库。本机 SSH 凭据、Aegis-IAM 库、PostgreSQL 全局角色与密码、服务器配置和证书需分别备份。

## 1. 核对环境并安装工具

在服务器上运行以下命令。确认能看到预期的 PostgreSQL 版本、Python 3.9 以上版本和足够的磁盘空间。演练会临时解压整库，Docker 数据目录也要预留空间。

~~~bash
pg_container=postgres
pg_admin=postgres
sudo docker exec "$pg_container" postgres --version
/usr/bin/python3 --version
df -h /var/backups "$(sudo docker info --format '{{.DockerRootDir}}')" 2>/dev/null || df -h /var

sudo install -d -m 0700 /var/backups/termlume /usr/local/libexec/termlume
sudo install -m 0700 tools/database_backup.py /usr/local/libexec/termlume/database_backup.py
sudo install -m 0644 docker/production/termlume-backup.{service,timer} /etc/systemd/system/
~~~

如果容器名不同，修改上方 `pg_container`，并运行 `sudoedit /etc/systemd/system/termlume-backup.service`，将 `--container postgres` 中的容器名一并改掉。要改保留份数可同时调整 `--keep 7`，最少保留 1 份。这里填写 **Docker 容器名**，与 IAM 使用的数据库网络别名、数据库管理员账号无关。

## 2. 一次性创建备份账号

用管理员执行下列脚本。它只在已经完成迁移的 `termlume` 库开户和授权。若提示角色已存在，停止创建并核实已有角色和授权，避免覆盖现有配置。升级工具时已有专用账号可以跳过本节。

~~~bash
sudo docker cp docker/production/backup-role.sql "$pg_container:/tmp/termlume-backup-role.sql"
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
sudo systemctl daemon-reload
sudo systemctl start termlume-backup.service
sudo /usr/bin/python3 /usr/local/libexec/termlume/database_backup.py status
sudo /usr/bin/python3 /usr/local/libexec/termlume/database_backup.py drill
~~~

- 服务启动命令会等备份结束。成功时服务状态可以是 `inactive (dead)`，因为每次只运行一次。
- `status` 应输出目录名、大小、距今小时数和 `SHA256 OK`。校验只证明备份文件与本机清单匹配。
- `drill` 成功的最后一行含 `restore, migrations, tables, role and cleanup OK`。它会用备份时记录的本机 PostgreSQL 镜像 ID 启动一个新容器，禁止拉取镜像，使用 [Docker 隔离网络](https://docs.docker.com/engine/network/drivers/none/)，不映射宿主端口、不挂载现有数据库卷。脚本核对临时容器标识后，在其中完整恢复、对比迁移记录、检查核心表的行级安全和应用权限，然后删除该临时容器和匿名卷。工具没有向现有实例恢复的参数。

只演练可信来源的备份。如果前述任一步失败，先按第 5 步排查。演练通过后再启用定时任务。

## 4. 开启每天自动执行

~~~bash
sudo systemctl enable --now termlume-backup.timer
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
| `Read migration list failed` | 容器名、密码、迁移清单权限、容器内回环连接规则 |
| `pg_dump failed` | 备份磁盘空间、表读取权限、数据库是否正执行迁移 |
| `Check owner and private permissions` | 目录归 root 所有且权限 0700，密码文件及备份文件归 root 所有且权限 0600 |
| `SHA256 mismatch` | 保留原文件排查损坏，选另一份可信备份演练，勿重新生成清单掩盖错误 |
| `source image must be local` | 从受信任的镜像归档恢复原 PostgreSQL 镜像，核对清单中的镜像 ID |
| 备份或演练被系统强行终止 | 检查磁盘和系统日志。用 `sudo docker ps -a --filter label=termlume.drill` 查找可能残留的演练容器，核对名称、标签及无网络状态后再单独处理 |

进行中的备份放在独立暂存目录，完成后才发布。失败时保留之前的完整备份。清理旧备份只处理脚本识别、校验通过且目录内只有规定文件的备份。遇到异常文件时会停止清理并报告失败，请先人工核实。

## 6. 升级前备份和定期演练

升级前重新执行第 3 步，记下输出的备份目录名。每份目录包含 `termlume.dump` 和 `termlume.dump.json`。如需演练某个历史版本，先列出目录，再把实际目录名填入下方命令。

~~~bash
sudo ls -1 /var/backups/termlume/
sudo /usr/bin/python3 /usr/local/libexec/termlume/database_backup.py drill \
  --backup-id termlume-20261221T031500Z-0123456789ab
~~~

建议定期在低峰时段执行演练，升级 PostgreSQL 或清理旧镜像前确认保留了对应镜像。备份包含主机信息等敏感数据，`pg_dump` 自定义格式没有加密。将整份目录和所需镜像通过受控渠道加密保存在异机，独立保管密钥和可信校验值。同机的 7 份备份无法覆盖整机或磁盘丢失。

遇到真实故障时先停止业务写入、保留现有现场，另行制定切换到恢复实例的步骤。此处的演练在验证后销毁临时实例，不执行生产切换。
