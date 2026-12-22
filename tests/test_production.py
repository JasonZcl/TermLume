"""Production setup regressions; Docker tests use only their own disposable resources."""
import importlib.util
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import tarfile
import tempfile
import time
import unittest
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location('prepare_production', ROOT / 'tools/prepare_production.py')
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)
bundle_spec = importlib.util.spec_from_file_location('build_production_bundle', ROOT / 'tools/build_production_bundle.py')
bundle = importlib.util.module_from_spec(bundle_spec)
bundle_spec.loader.exec_module(bundle)


@unittest.skipUnless(os.name == 'nt' or os.geteuid() == 0, 'Linux settings tests require root ownership')
class SettingsTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='TermLume-production-settings-')
        self.directory = Path(self.temporary.name) / 'settings'
        self.addCleanup(self.temporary.cleanup)

    def prepare(self, **changes):
        values = dict(directory=self.directory, issuer='https://iam.leisora.icu', host='aegis-postgres',
                      port=5432, network='aegis-iam-database', api_port=18741)
        values.update(changes)
        return setup.prepare_settings(**values)

    def test_repeated_preparation_preserves_credentials_and_separates_roles(self):
        api, migration, created = self.prepare()
        self.assertTrue(created)
        owner, runtime = setup.read_passwords(api, migration)
        self.assertNotEqual(owner, runtime)
        before = {name: (self.directory / name).read_bytes() for name in setup.FILES}
        self.assertFalse(self.prepare()[2])
        self.assertEqual(before, {name: (self.directory / name).read_bytes() for name in setup.FILES})
        self.assertNotIn(owner, api['ConnectionStrings']['Workspace'])
        self.assertNotIn(runtime, migration['ConnectionStrings']['Workspace'])
        self.assertNotIn(owner, (self.directory / 'compose.env').read_text())
        if os.name == 'posix':
            self.assertEqual(self.directory.stat().st_mode & 0o777, 0o700)
            self.assertEqual((self.directory / setup.FILES[0]).stat().st_uid, 1654)
            self.assertEqual((self.directory / setup.FILES[0]).stat().st_mode & 0o777, 0o400)

    def test_changed_parameters_cannot_silently_replace_existing_settings(self):
        self.prepare()
        before = {name: (self.directory / name).read_bytes() for name in setup.FILES}
        with self.assertRaisesRegex(ValueError, 'Existing settings differ'):
            self.prepare(host='different-database')
        self.assertEqual(before, {name: (self.directory / name).read_bytes() for name in setup.FILES})

    def test_old_listening_setting_is_accepted_without_rotating_credentials(self):
        api, _, _ = self.prepare()
        api['Urls'] = 'http://0.0.0.0:8080'
        (self.directory / setup.FILES[0]).write_text(json.dumps(api), encoding='utf-8')
        before = {name: (self.directory / name).read_bytes() for name in setup.FILES}
        self.assertFalse(self.prepare()[2])
        self.assertEqual(before, {name: (self.directory / name).read_bytes() for name in setup.FILES})

    def test_partial_settings_do_not_generate_replacement_passwords(self):
        self.directory.mkdir()
        marker = self.directory / setup.FILES[0]
        marker.write_text('existing configuration', encoding='utf-8')
        with self.assertRaisesRegex(ValueError, 'Incomplete'):
            self.prepare()
        self.assertEqual(marker.read_text(), 'existing configuration')
        self.assertEqual(len(list(self.directory.iterdir())), 1)

    def test_unrelated_directory_is_not_repurposed(self):
        self.directory.mkdir()
        marker = self.directory / 'unrelated.txt'
        marker.write_text('keep', encoding='utf-8')
        mode = self.directory.stat().st_mode
        with self.assertRaisesRegex(ValueError, 'dedicated settings directory'):
            self.prepare()
        self.assertEqual(marker.read_text(), 'keep')
        self.assertEqual(self.directory.stat().st_mode, mode)


class BundleTests(unittest.TestCase):
    def test_bundle_contains_server_dependencies_without_desktop_or_local_configuration(self):
        with tempfile.TemporaryDirectory(prefix='TermLume-production-bundle-') as directory:
            package, _, _ = bundle.build_bundle(ROOT, Path(directory))
            with tarfile.open(package, 'r:gz') as archive:
                names = set(archive.getnames())
                self.assertTrue({'TermLume.Api/Dockerfile', 'TermLume.Shared/TermLume.Shared.csproj',
                                 'global.json', 'NuGet.config', 'docker/compose.production.yml',
                                 'tools/prepare_production.py', 'docs/production.md',
                                 'TermLume.Api/Migrations/004_log_retention.sql',
                                 'TermLume.Api/Migrations/006_workspace_tools.sql',
                                 'TermLume.Api/Migrations/007_split_editor_roles.sql',
                                 'TermLume.Api/Migrations/008_account_security.sql',
                                 'tools/database_backup.py', 'docs/database-backup.md',
                                 'docker/production/backup-role.sql', 'docker/production/termlume-backup.service',
                                 'docker/production/termlume-backup.timer',
                                 'vendor/packages/SSH.NET.2026.0.0.2.nupkg'} <= names)
                self.assertTrue(all(not name.startswith(('desktop/', 'TermLume.Windows/', 'tests/', '.local/')) for name in names))
                self.assertTrue({'aegis-iam.json', 'workspace-api.json', 'docker/compose.development.yml'}.isdisjoint(names))
                settings = json.load(archive.extractfile('TermLume.Api/appsettings.json'))
                self.assertNotIn('Aegis', settings)
                self.assertNotIn('Urls', settings)

    def test_same_size_edits_change_build_context_metadata_but_identical_builds_are_reproducible(self):
        with tempfile.TemporaryDirectory(prefix='TermLume-bundle-edits-') as directory:
            root = Path(directory)
            for name in bundle.source_files(ROOT):
                target = root / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(ROOT / name, target)
            def snapshot():
                package, digest, _ = bundle.build_bundle(root, root / 'artifacts')
                with tarfile.open(package, 'r:gz') as archive:
                    item = archive.getmember('TermLume.Api/TermLume.Api.csproj')
                    return item.size, item.mtime, digest
            first = snapshot()
            self.assertEqual(first, snapshot())
            project = root / 'TermLume.Api/TermLume.Api.csproj'
            project.write_bytes(project.read_bytes().replace(b'<Version>0.11.0', b'<Version>0.10.0'))
            second = snapshot()
            self.assertEqual(first[0], second[0])
            self.assertNotEqual(first[1], second[1])
            self.assertNotEqual(first[2], second[2])

    def test_bundle_excludes_operator_files_inside_project_directories(self):
        with tempfile.TemporaryDirectory(prefix='TermLume-production-inputs-') as directory:
            root = Path(directory)
            for name in bundle.source_files(ROOT):
                target = root / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(ROOT / name, target)
            scratch = ('TermLume.Api/appsettings.Production.json', 'TermLume.Shared/workspace-export.json')
            for name in scratch:
                (root / name).write_text('{}', encoding='utf-8')
            package, _, _ = bundle.build_bundle(root, root / 'artifacts')
            with tarfile.open(package, 'r:gz') as archive:
                self.assertTrue(set(scratch).isdisjoint(archive.getnames()))


@unittest.skipUnless(os.environ.get('TERMLUME_PRODUCTION_DOCKER_TEST') == '1', 'Opt-in isolated Docker check')
class DockerTests(unittest.TestCase):
    def test_existing_postgres_bootstrap_migrations_and_production_compose(self):
        prefix = 'termlume-production-check-' + secrets.token_hex(6)
        network, container = prefix + '-net', prefix + '-postgres'
        (ROOT / '.local').mkdir(exist_ok=True, mode=0o700)
        with tempfile.TemporaryDirectory(prefix='TermLume-production-docker-', dir=ROOT / '.local') as directory:
            temporary = Path(directory)
            postgres_password = secrets.token_hex(32)
            hidden = [postgres_password]

            def run(*command):
                result = subprocess.run(command, capture_output=True, text=True, timeout=120)
                if result.returncode:
                    message = result.stdout + result.stderr
                    for password in hidden:
                        message = message.replace(password, '[redacted]')
                    self.fail('Disposable production fixture failed: ' + message[-1800:])
                return result.stdout.strip()

            def sql(query):
                return run('docker', 'exec', container, 'psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1',
                           '-U', 'postgres', '-d', 'termlume', '-c', query)

            with socket.socket() as listener:
                listener.bind(('127.0.0.1', 0))
                port = listener.getsockname()[1]
            api, migration, _ = setup.prepare_settings(temporary / 'settings', 'https://iam.leisora.icu',
                                                       'aegis-postgres', 5432, network, port)
            hidden.extend(setup.read_passwords(api, migration))
            environment = temporary / 'postgres.env'
            environment.write_text('POSTGRES_PASSWORD=' + postgres_password + '\n', encoding='utf-8')
            compose = ['docker', 'compose', '-p', prefix, '--env-file', str(temporary / 'settings/compose.env'),
                       '-f', str(ROOT / 'docker/compose.production.yml')]
            if image := os.environ.get('TERMLUME_PRODUCTION_TEST_IMAGE'):
                override = temporary / 'image.yml'
                override.write_text(json.dumps({'services': {name: {'image': image}
                    for name in ('workspace-api', 'migrate')}}), encoding='utf-8')
                compose.extend(('-f', str(override)))
            network_created = container_created = False
            try:
                run('docker', 'network', 'create', '--internal', network)
                network_created = True
                run('docker', 'run', '--detach', '--name', container, '--network', network,
                    '--network-alias', 'aegis-postgres', '--tmpfs', '/var/lib/postgresql/data:rw,size=512m',
                    '--env-file', str(environment), os.environ.get('TERMLUME_TEST_POSTGRES_IMAGE', 'postgres:17.12-alpine'))
                container_created = True
                for attempt in range(60):
                    ready = subprocess.run(['docker', 'exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'],
                                           capture_output=True)
                    if ready.returncode == 0:
                        break
                    time.sleep(0.5)
                else:
                    self.fail('Disposable PostgreSQL did not become ready')
                setup.initialize_database(container, 'postgres', '', api, migration)
                hashes = sql("SELECT rolname,rolpassword FROM pg_authid WHERE rolname LIKE 'termlume_%' ORDER BY rolname")
                with self.assertRaisesRegex(ValueError, 'already exists'):
                    setup.initialize_database(container, 'postgres', '', api, migration)
                self.assertTrue(hashes == sql("SELECT rolname,rolpassword FROM pg_authid WHERE rolname LIKE 'termlume_%' ORDER BY rolname"),
                                'A repeated bootstrap must preserve stored credentials')
                self.assertEqual(sql("SELECT rolsuper,rolcreatedb,rolcreaterole,rolbypassrls FROM pg_roles WHERE rolname='termlume_app'"), 'f|f|f|f')
                run(*compose, 'config', '--quiet')
                run(*compose, '--profile', 'migration', 'run', '--rm', 'migrate')
                self.assertEqual(sql('SELECT count(*) FROM public.termlume_migrations'), '8')
                self.assertEqual(sql("SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='termlume' AND c.relkind='r' AND c.relrowsecurity"), '19')
                run(*compose, 'up', '-d', '--no-build', '--wait', '--wait-timeout', '60', 'workspace-api')
                run(*compose, 'exec', '-T', 'workspace-api', 'sh', '-c',
                    'test ! -e /app/aegis-iam.json && test ! -e /app/workspace-api.json')
                with urllib.request.urlopen(f'http://127.0.0.1:{port}/healthz', timeout=5) as response:
                    self.assertEqual(json.load(response), {'status': 'ok', 'version': '0.11.0', 'framework': 'ABP'})
                with self.assertRaises(urllib.error.HTTPError) as denied:
                    urllib.request.urlopen(f'http://127.0.0.1:{port}/v1/workspace', timeout=5)
                self.assertEqual(denied.exception.code, 401)
                self.assertEqual(denied.exception.headers.get('WWW-Authenticate'), 'Bearer')
                invalid = subprocess.run([*compose, 'run', '--rm', '--no-deps',
                    '-e', 'TERMLUME_Aegis__BackchannelUrl=http://host.docker.internal:18080',
                    '-e', 'TERMLUME_Aegis__AllowLocalDockerBackchannel=true', 'workspace-api'],
                    capture_output=True, timeout=30)
                self.assertNotEqual(invalid.returncode, 0, 'A production issuer requires a TLS backchannel')
                self.assertIn(b'IAM backchannel must use HTTPS', invalid.stderr + invalid.stdout)
            finally:
                subprocess.run([*compose, 'down', '--remove-orphans'], capture_output=True)
                if container_created:
                    subprocess.run(['docker', 'rm', '--force', container], capture_output=True)
                if network_created:
                    subprocess.run(['docker', 'network', 'rm', network], capture_output=True)


if __name__ == '__main__':
    unittest.main()
