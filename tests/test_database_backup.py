"""Run with TERMLUME_TEST_POSTGRES_IMAGE=postgres:17.12-alpine to include the isolated Docker drill."""
import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import contextmanager, redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import database_backup as backup

IMAGE = "sha256:" + "f" * 64
MIGRATIONS = [{"version": "TermLume.Api.Migrations.001_workspace.sql", "checksum": "B" * 64}]


class BackupTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.directory = Path(temp.name) / "backups"
        self.password = Path(temp.name) / "test.password"
        self.password.write_bytes(b"synthetic-backup-pass\n")
        self.password.chmod(0o600)

    def run_command(self, *args):
        self.log = io.StringIO()
        with redirect_stdout(self.log), redirect_stderr(self.log):
            code = backup.main(["--directory", str(self.directory), *args])
        self.assertNotIn("synthetic-backup-pass", self.log.getvalue())
        return code

    def make(self, container="fixture", keep="7"):
        return self.run_command("backup", "--container", container,
                                "--password-file", str(self.password), "--keep", keep)

    def fake(self, *args, **kwargs):
        self.assertNotIn("synthetic-backup-pass", " ".join(args))
        if args[:2] == ("container", "inspect"):
            return IMAGE
        self.assertEqual(args[:3], ("exec", "-i", "fixture"))
        self.assertEqual(kwargs["stdin"].read(), b"synthetic-backup-pass\n")
        self.assertIn("termlume_backup", args)
        if "pg_dump" in args:
            kwargs["stdout"].write(b"PGDMPsynthetic")
            return ""
        self.assertIn("psql", args)
        return json.dumps(MIGRATIONS)

    def test_status_rejects_damage_old_or_failed_backup(self):
        self.assertEqual(self.run_command("status"), 1)
        with patch.object(backup, "docker", self.fake):
            self.assertEqual(self.make(), 0)
        self.assertEqual(self.run_command("status"), 0)
        self.assertEqual(self.run_command("status", "--max-age-hours", "0"), 1)
        (self.directory / backup.FAILED).touch()
        self.assertEqual(self.run_command("status"), 1)
        (backup.latest(self.directory) / backup.DUMP).write_bytes(b"PGDMPcorrupted")
        with patch.object(backup, "docker") as docker:
            self.assertEqual(self.run_command("drill"), 1)
            self.assertEqual(self.run_command("drill", "--backup-id", "../production"), 1)
            docker.assert_not_called()
        self.assertEqual(self.run_command("status"), 1)

    def test_retention_removes_only_owned_verified_pairs(self):
        with patch.object(backup, "docker", self.fake):
            self.assertEqual(self.make(), 0)
        latest = backup.latest(self.directory)
        old = self.directory / "termlume-20200101T000000Z-eeeeeeeeeeee"
        old.mkdir(mode=0o700)
        data = backup.verify(latest)
        data.update(createdAt="2020-01-01T00:00:00+00:00", backupId=old.name)
        (old / backup.DUMP).write_bytes((latest / backup.DUMP).read_bytes())
        (old / backup.MANIFEST).write_text(json.dumps(data), encoding="utf8")
        for path in old.iterdir():
            path.chmod(0o600)
        unrelated = self.directory / "unrelated.dump"
        unrelated.touch()
        extra = old / "keep-this"
        extra.touch()
        with self.assertRaises(backup.BackupError):
            backup.prune(self.directory, 1)
        self.assertTrue(extra.exists())
        extra.unlink()
        backup.prune(self.directory, 1)
        self.assertFalse(old.exists())
        self.assertTrue(unrelated.exists())
        self.assertTrue(latest.exists())

    def test_failure_never_publishes_partial_backup_or_prunes(self):
        def interrupted(*args, **kwargs):
            if "pg_dump" in args:
                kwargs["stdout"].write(b"PGDMPpartial")
                raise backup.BackupError("simulated failure")
            return self.fake(*args, **kwargs)
        with patch.object(backup, "docker", self.fake):
            self.assertEqual(self.make(), 0)
        original = backup.latest(self.directory)
        with patch.object(backup, "docker", interrupted):
            self.assertEqual(self.make(keep="1"), 1)
        self.assertEqual(backup.archives(self.directory), [original])
        self.assertFalse(list(self.directory.glob(".partial-*")))
        self.assertEqual(self.run_command("status"), 1)

    def test_damaged_retained_or_expired_copy_blocks_entire_rotation(self):
        with patch.object(backup, "docker", self.fake):
            self.assertEqual(self.make(), 0)
        latest = backup.latest(self.directory)
        for day in (1, 2):
            old = self.directory / f"termlume-2020010{day}T000000Z-eeeeeeeeeeee"
            old.mkdir(mode=0o700)
            data = backup.verify(latest)
            data.update(createdAt=f"2020-01-0{day}T00:00:00+00:00", backupId=old.name)
            (old / backup.DUMP).write_bytes((latest / backup.DUMP).read_bytes())
            (old / backup.MANIFEST).write_text(json.dumps(data), encoding="utf8")
            for path in old.iterdir():
                path.chmod(0o600)
        folders = backup.archives(self.directory)
        for folder in (latest, folders[-1]):
            path = folder / backup.DUMP
            original = path.read_bytes()
            path.write_bytes(b"PGDMPcorrupt")
            with self.assertRaises(backup.BackupError):
                backup.prune(self.directory, 1)
            self.assertTrue(all((item / backup.DUMP).exists() for item in folders))
            path.write_bytes(original)

    def test_upgrade_requires_a_successful_drill_and_never_rotates(self):
        with patch.object(backup, "docker", self.fake), patch.object(backup, "prune") as prune, \
                patch.object(backup, "drill", side_effect=backup.BackupError("restore failed")) as drill:
            result = self.run_command("upgrade", "--container", "fixture", "--password-file", str(self.password))
            self.assertEqual(result, 1)
            self.assertTrue((self.directory / backup.FAILED).exists())
            drill.assert_called_once_with(backup.latest(self.directory))
            prune.assert_not_called()

    def test_mismatched_identity_never_executes_or_removes_container(self):
        with patch.object(backup, "docker", side_effect=["a" * 64, "some-other-container bridge"]) as docker:
            with self.assertRaises(backup.BackupError):
                with backup.scratch(IMAGE):
                    self.fail("Unexpected drill")
        self.assertEqual(docker.call_count, 2)
        self.assertIn("--network=none", docker.call_args_list[0].args)
        self.assertIn("--pull=never", docker.call_args_list[0].args)

    def test_drill_error_cleans_only_the_generated_container(self):
        identifier = "b" * 64
        name = None

        def mock(*args, **kwargs):
            nonlocal name
            if args[0] == "run":
                name = args[args.index("--name") + 1]
                return identifier
            if args[0] == "container":
                return name + " none"
            if args[0] == "exec":
                raise backup.BackupError("startup failed")
        with patch.object(backup, "docker", side_effect=mock) as docker:
            with self.assertRaises(backup.BackupError):
                with backup.scratch(IMAGE):
                    self.fail("Unexpected drill")
        self.assertEqual(docker.call_args.args, ("rm", "-fv", identifier))

    @unittest.skipUnless(os.getenv("TERMLUME_TEST_POSTGRES_IMAGE"), "Set a preloaded local PostgreSQL image for the isolated drill")
    def test_isolated_postgres(self):
        image = backup.docker("image", "inspect", "--format", "{{.Id}}",
                              os.environ["TERMLUME_TEST_POSTGRES_IMAGE"], step="Inspect local test image")
        scratch = backup.scratch
        with scratch(image) as fixture:
            # Both the source and restore target are disposable, network-disabled containers.
            setup = [
                "CREATE ROLE termlume_app; CREATE ROLE termlume_owner; ALTER DATABASE termlume OWNER TO termlume_owner;",
                "REVOKE ALL ON DATABASE termlume FROM PUBLIC; REVOKE ALL ON SCHEMA public FROM PUBLIC;",
                "GRANT USAGE,CREATE ON SCHEMA public TO termlume_owner; SET ROLE termlume_owner;",
                "CREATE TABLE public.termlume_migrations (version text PRIMARY KEY, checksum text NOT NULL);"
            ]
            for script in sorted((ROOT / "TermLume.Api/Migrations").glob("*.sql")):
                sql = script.read_text(encoding="utf-8-sig")
                digest = hashlib.sha256(sql.encode()).hexdigest().upper()
                setup += [sql, f"INSERT INTO public.termlume_migrations VALUES ('TermLume.Api.Migrations.{script.name}', '{digest}');"]
            setup.extend([
                "INSERT INTO termlume.app_users (id,issuer,subject) VALUES (gen_random_uuid(),'https://example.test','fixture');",
                "BEGIN; INSERT INTO termlume.workspaces (id,owner_id) SELECT gen_random_uuid(),id FROM termlume.app_users;",
                "INSERT INTO termlume.workspace_members (workspace_id,user_id,role) SELECT id,owner_id,'owner' FROM termlume.workspaces; COMMIT;",
                "RESET ROLE;",
                (ROOT / "docker/production/backup-role.sql").read_text(encoding="utf-8"),
                "ALTER ROLE termlume_backup PASSWORD 'synthetic-backup-pass';"
            ])
            run = subprocess.run(["docker", "exec", "-i", fixture, *backup.PSQL, "-U", "postgres"],
                                 input="\n".join(setup).encode(), capture_output=True, timeout=60)
            self.assertEqual(run.returncode, 0, run.stderr.decode())
            self.assertEqual(self.make(fixture), 0, self.log.getvalue())
            self.assertEqual(self.run_command("status"), 0, self.log.getvalue())

            @contextmanager
            def check_restored(image_id):
                with scratch(image_id) as restored:
                    self.assertNotEqual(restored, fixture)
                    yield restored
                    rows = backup.docker("exec", restored, *backup.PSQL, "-U", "postgres", "-c",
                                         "SELECT count(*) FROM termlume.workspaces", step="Check recovered fixture")
                    self.assertEqual(rows, "1")

            with patch.object(backup, "scratch", check_restored):
                self.assertEqual(self.run_command("drill"), 0, self.log.getvalue())
                self.directory = self.directory.parent / "upgrade"
                self.assertEqual(self.run_command("upgrade", "--container", fixture, "--local-admin"), 0,
                                 self.log.getvalue())
                self.assertIn("SHA256 OK", self.log.getvalue())
                self.assertIn("restore, migrations, tables, role and cleanup OK", self.log.getvalue())


if __name__ == "__main__":
    unittest.main()
