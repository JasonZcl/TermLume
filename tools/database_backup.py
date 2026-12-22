#!/usr/bin/env python3
"""Create, check and rehearse TermLume PostgreSQL backups on a Docker host."""
import argparse
import hashlib
import json
import os
import re
import secrets
import stat
import subprocess
import sys
import tempfile
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

DEFAULT_DIR = Path("/var/backups/termlume")
UPGRADE_DIR = Path("/var/backups/termlume-upgrade")
PASSWORD_FILE = Path("/etc/termlume/backup.password")
NAME = re.compile(r"termlume-(\d{8}T\d{6}Z)-[a-f0-9]{12}")
IMAGE = re.compile(r"sha256:[0-9a-f]{64}")
MIGRATION = re.compile(r"TermLume\.Api\.Migrations\.\d{3}_[a-z0-9_]+\.sql")
DUMP = "termlume.dump"
MANIFEST = DUMP + ".json"
FAILED = ".last-backup-failed"
MIGRATIONS = """SELECT coalesce(json_agg(m ORDER BY version),'[]'::json)
  FROM (SELECT version,checksum FROM public.termlume_migrations) m;"""
PSQL = ["psql", "-X", "-qAt", "-w", "-v", "ON_ERROR_STOP=1", "-d", "termlume"]


class BackupError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise BackupError(message)


def docker(*args, step, stdin=None, stdout=subprocess.PIPE, timeout=60, env=None):
    # Don't copy database output, connection settings, or SQL errors into journald.
    try:
        run = subprocess.run(["docker", *args], stdout=stdout, stderr=subprocess.PIPE,
                             stdin=stdin if stdin is not None else subprocess.DEVNULL,
                             timeout=timeout, env=env, check=False)
    except subprocess.TimeoutExpired:
        raise BackupError(step + " timed out") from None
    require(run.returncode == 0, step + " failed")
    return (run.stdout or b"").decode("utf-8").strip()


def require_private(path, directory=False):
    info = path.lstat()
    valid = stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)
    require(valid and not path.is_symlink(), "Unexpected file type: " + path.name)
    if os.name == "posix":
        require(info.st_uid == os.geteuid() and (info.st_mode & 0o077) == 0,
                "Check owner and private permissions: " + path.name)


@contextmanager
def locked(directory):
    require_private(directory, directory=True)
    if os.name != "posix":
        yield  # Local test harness on Windows. Production runs on Linux.
        return
    import fcntl
    fd = os.open(directory, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def source(container, password_file, command, **kwargs):
    # Explicit one-off upgrade mode only. The scheduled job always uses the dedicated role.
    if password_file is None:
        return docker("exec", "-u", "postgres", container, *command, "-U", "postgres", **kwargs)
    # The password travels on stdin only. No shell interpolation or host port is needed.
    require_private(password_file)
    require(password_file.stat().st_size <= 4096, "Unexpected password file size")
    with password_file.open("rb") as secret:
        data = secret.read()
        require(data.endswith(b"\n") and len(data) > 1 and b"\n" not in data[:-1]
                and b"\x00" not in data and b"\r" not in data, "Expected one LF-terminated password")
        secret.seek(0)
        return docker("exec", "-i", container, "sh", "-ceu",
                      'IFS= read -r PGPASSWORD; export PGPASSWORD; exec "$@"', "backup",
                      *command, "-h", "127.0.0.1", "-U", "termlume_backup", stdin=secret, **kwargs)


def validate_migrations(records):
    require(isinstance(records, list) and 0 < len(records) <= 1000 and
            all(isinstance(item, dict) and set(item) == {"version", "checksum"}
                and isinstance(item["version"], str) and MIGRATION.fullmatch(item["version"])
                and isinstance(item["checksum"], str) and re.fullmatch("[0-9A-Fa-f]{64}", item["checksum"])
                for item in records), "Invalid migration list")
    require(len({item["version"] for item in records}) == len(records), "Duplicate migration")


def digest(path):
    hasher = hashlib.sha256()
    with path.open("rb") as stream:
        require(stream.read(5) == b"PGDMP", "Not a PostgreSQL custom archive")
        stream.seek(0)
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            hasher.update(block)
    return hasher.hexdigest()


def archives(directory):
    return sorted((entry for entry in directory.iterdir() if NAME.fullmatch(entry.name)), reverse=True)


def verify(folder):
    match = NAME.fullmatch(folder.name)
    require(match, "Invalid backup directory name")
    require_private(folder, directory=True)
    manifest, dump = folder / MANIFEST, folder / DUMP
    require_private(manifest)
    require_private(dump)
    require(manifest.stat().st_size <= 512 * 1024, "Unexpected manifest size")
    data = json.loads(manifest.read_text(encoding="utf-8"))
    require(isinstance(data, dict) and data.get("application") == "TermLume"
            and data.get("database") == "termlume" and data.get("formatVersion") == 1
            and data.get("backupId") == folder.name and isinstance(data.get("image"), str)
            and IMAGE.fullmatch(data["image"]), "Invalid backup manifest")
    validate_migrations(data.get("migrations"))
    created = datetime.strptime(match[1], "%Y%m%dT%H%M%SZ").replace(tzinfo=timezone.utc)
    require(data.get("createdAt") == created.isoformat(), "Invalid backup timestamp")
    require(data.get("size") == dump.stat().st_size and data.get("sha256") == digest(dump),
            "Backup size or SHA256 mismatch")
    return data


def prune(directory, keep):
    require(keep >= 1, "Keep at least one backup")
    folders = archives(directory)
    if len(folders) <= keep:
        return
    # A damaged recent archive must not displace a working older one. Validate the
    # entire rotation before removing anything, including the copies being retained.
    for folder in folders:
        verify(folder)
    for folder in folders[keep:]:
        require({file.name for file in folder.iterdir()} == {DUMP, MANIFEST},
                "Extra files in expired backup; manual review required")
    for folder in folders[keep:]:
        (folder / DUMP).unlink()
        (folder / MANIFEST).unlink()
        folder.rmdir()


def backup(directory, container, password_file, keep):
    require(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}", container), "Invalid container name")
    require(keep is None or keep >= 1, "Keep at least one backup")
    image = docker("container", "inspect", "--format", "{{.Image}}", container, step="Inspect source image")
    require(IMAGE.fullmatch(image), "Invalid PostgreSQL image ID")

    def migrations():
        records = json.loads(source(container, password_file, [*PSQL, "-c", MIGRATIONS],
                                    step="Read migration list"))
        validate_migrations(records)
        return records

    records = migrations()
    with tempfile.TemporaryDirectory(prefix=".partial-", dir=directory) as stage:
        dump = Path(stage) / DUMP
        with dump.open("xb") as output:
            source(container, password_file, ["pg_dump", "-w", "-Fc", "-d", "termlume",
                   "--lock-wait-timeout=30s"],
                   step="pg_dump", stdout=output, timeout=6000)
            output.flush()
            os.fsync(output.fileno())
        require(records == migrations(), "Migrations changed during backup; retry after deployment")
        now = datetime.now(timezone.utc).replace(microsecond=0)
        timestamp = now.strftime("%Y%m%dT%H%M%SZ")
        name = f"termlume-{timestamp}-" + uuid.uuid4().hex[:12]
        previous = archives(directory)
        require(not previous or NAME.fullmatch(previous[0].name)[1] < timestamp,
                "Last backup is too recent or in the future; check clock and retry")
        metadata = {"application": "TermLume", "database": "termlume", "formatVersion": 1,
                    "backupId": name, "image": image, "createdAt": now.isoformat(),
                    "size": dump.stat().st_size, "sha256": digest(dump), "migrations": records}
        with (Path(stage) / MANIFEST).open("x", encoding="utf-8") as output:
            json.dump(metadata, output, indent=2)
            output.flush()
            os.fsync(output.fileno())
        # Publish both files together before aging any older backups out.
        Path(stage).rename(directory / name)
    verify(directory / name)
    if keep is not None:
        prune(directory, keep)
    return name


def latest(directory):
    folders = archives(directory)
    require(folders, "No completed TermLume backup")
    return folders[0]


def status(directory, max_age):
    folder = latest(directory)
    data = verify(folder)
    created = datetime.fromisoformat(data["createdAt"])
    age = (datetime.now(timezone.utc) - created).total_seconds() / 3600
    print(f"{folder.name}  {data['size']} bytes  age={age:.2f}h  SHA256 OK")
    require(0 <= age <= max_age, "Latest backup expired or clock incorrect")
    require(not (directory / FAILED).exists(), "The last backup attempt failed; check service log")


@contextmanager
def scratch(image):
    # There is intentionally no CLI parameter for an existing restore destination.
    require(IMAGE.fullmatch(image), "Invalid source image ID")
    name = "termlume-drill-" + uuid.uuid4().hex
    environment = dict(os.environ, POSTGRES_PASSWORD=secrets.token_hex(32))
    identifier = docker("run", "--detach", "--pull=never", "--network=none",
                        "--name", name, "--label", "termlume.drill=" + name,
                        "--env", "POSTGRES_PASSWORD", "--env", "POSTGRES_DB=termlume",
                        image, step="Start isolated PostgreSQL (source image must be local)", env=environment)
    require(re.fullmatch(r"[0-9a-f]{64}", identifier), "Invalid temporary container ID")
    inspected = docker("container", "inspect", "--format",
                       '{{index .Config.Labels "termlume.drill"}} {{.HostConfig.NetworkMode}}',
                       identifier, step="Check temporary container identity")
    require(inspected == name + " none", "Wrong temporary container identity or network")
    try:
        # TCP becomes ready only after the official image's initial local bootstrap completes.
        docker("exec", identifier, "sh", "-ceu",
               "until pg_isready -q -h 127.0.0.1 -U postgres -d termlume; do sleep 1; done",
               step="Wait for temporary PostgreSQL", timeout=90)
        yield identifier
    finally:
        docker("rm", "-fv", identifier, step="Remove temporary PostgreSQL and anonymous volumes")


def drill(folder):
    data = verify(folder)
    with scratch(data["image"]) as identifier:
        def sql(query):
            return docker("exec", identifier, *PSQL, "-U", "postgres", "-c", query, step="Drill SQL")
        sql("CREATE ROLE termlume_owner; CREATE ROLE termlume_app; CREATE ROLE termlume_backup;")
        with (folder / DUMP).open("rb") as archive:
            docker("exec", "-i", identifier, "pg_restore", "-w", "--exit-on-error",
                   "-U", "postgres", "-d", "termlume", stdin=archive, step="Isolated pg_restore", timeout=6000)
        require(json.loads(sql(MIGRATIONS)) == data["migrations"], "Restored migration history differs")
        require(sql("""SELECT count(*) FROM pg_class WHERE relrowsecurity
                AND oid IN ('termlume.app_users'::regclass, 'termlume.workspaces'::regclass,
                            'termlume.hosts'::regclass, 'termlume.snippets'::regclass)""") == "4",
                "Expected restored workspace tables with row-level security")
        require(sql("SELECT has_table_privilege('termlume_app','termlume.hosts','SELECT')") == "t",
                "Restored application role is missing access")
        sql("SELECT count(*) FROM termlume.workspaces; SELECT count(*) FROM termlume.hosts;")
    print(folder.name + "  restore, migrations, tables, role and cleanup OK")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, help="Override the default directory for this command")
    commands = parser.add_subparsers(dest="action", required=True)
    create = commands.add_parser("backup")
    create.add_argument("--container", default="postgres")
    create.add_argument("--password-file", type=Path, default=PASSWORD_FILE)
    create.add_argument("--keep", type=int, default=7)
    upgrade = commands.add_parser("upgrade", help="Back up termlume and rehearse recovery without rotating archives")
    upgrade.add_argument("--container", default="postgres")
    credentials = upgrade.add_mutually_exclusive_group()
    credentials.add_argument("--password-file", type=Path, default=PASSWORD_FILE)
    credentials.add_argument("--local-admin", action="store_true",
                             help="Use the existing postgres user via the container's local socket")
    check = commands.add_parser("status")
    check.add_argument("--max-age-hours", type=int, default=36)
    rehearse = commands.add_parser("drill")
    rehearse.add_argument("--backup-id", help="Directory name of an older backup; default: latest")
    args = parser.parse_args(argv)
    manual = args.action == "upgrade"
    directory = (args.directory or (UPGRADE_DIR if manual else DEFAULT_DIR)).absolute()
    previous_umask = os.umask(0o077)
    try:
        if args.action in ("backup", "upgrade"):
            directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        with locked(directory):
            if args.action in ("backup", "upgrade"):
                try:
                    password = None if manual and args.local_admin else args.password_file
                    name = backup(directory, args.container, password, None if manual else args.keep)
                    if manual:
                        print(f"{directory / name}  SHA256 OK", flush=True)
                        drill(directory / name)
                    (directory / FAILED).unlink(missing_ok=True)
                except Exception:
                    try:
                        (directory / FAILED).touch(exist_ok=False)
                    except FileExistsError:
                        pass
                    raise
                print(name + "  backup OK")
            elif args.action == "status":
                status(directory, args.max_age_hours)
            else:
                if args.backup_id:
                    require(NAME.fullmatch(args.backup_id), "Invalid backup ID")
                drill(directory / args.backup_id if args.backup_id else latest(directory))
    except (OSError, BackupError, ValueError) as error:
        print("TermLume backup error:", error, file=sys.stderr)
        return 1
    finally:
        os.umask(previous_umask)
    return 0


if __name__ == "__main__":
    sys.exit(main())
