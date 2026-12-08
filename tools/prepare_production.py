#!/usr/bin/env python3
"""Prepare Linux production settings and optionally initialize one existing Docker PostgreSQL."""

import argparse
import getpass
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys
from urllib.parse import urlsplit


PSQL_COMMAND = '''IFS= read -r PGPASSWORD
export PGPASSWORD
exec psql --no-psqlrc --no-password --set ON_ERROR_STOP=1 --username "$1" --dbname postgres
'''
FILES = ('api-settings.local.json', 'migration-settings.local.json', 'compose.env')


def https_origin(value):
    """Match the desktop/API restriction: HTTPS origin, no credentials or path prefix."""
    try:
        parsed = urlsplit(value)
        if (parsed.scheme != 'https' or not parsed.hostname or parsed.username is not None
                or parsed.password is not None or parsed.path not in ('', '/')
                or parsed.query or parsed.fragment or not 1 <= (parsed.port or 443) <= 65535
                or '\\' in value or any(ord(ch) <= 32 or ord(ch) == 127 for ch in value)):
            raise ValueError()
        return value.rstrip('/')
    except ValueError:
        raise argparse.ArgumentTypeError('Use an HTTPS origin without credentials, query or path prefix') from None


def identifier(value):
    if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]{0,252}', value):
        raise argparse.ArgumentTypeError('Invalid Docker host, network, or container name')
    return value


def connection(host, port, role, password):
    # SSL is disabled only on the existing same-host Docker private network.
    return (f'Host={host};Port={port};Database=termlume;Username={role};Password={password};'
            'SSL Mode=Disable;GSS Encryption Mode=Disable;Timeout=10;Command Timeout=30;'
            'Maximum Pool Size=20;Include Error Detail=false')


def create_private_file(path, content, application_file=False):
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0)
    descriptor = os.open(path, flags, 0o600)
    with os.fdopen(descriptor, 'w', encoding='utf-8', newline='\n') as stream:
        stream.write(content)
    if os.name == 'posix':
        os.chmod(path, 0o400 if application_file else 0o600)
        # Bind files individually: their root-only host parent stays 0700, while the
        # non-root image user (1654) can read its own file inside /run/secrets.
        if application_file:
            os.chown(path, 1654, 1654)


def prepare_settings(directory, issuer, host, port, network, api_port):
    directory = directory.expanduser().absolute()
    if any(part.is_symlink() for part in (directory, *directory.parents)):
        raise ValueError('Settings directory must not use symbolic links')
    if any(ch in str(directory) for ch in ('\r', '\n', '$', '\x00')):
        raise ValueError('Invalid settings directory')
    if directory.exists() and (not directory.is_dir() or any(item.name not in FILES for item in directory.iterdir())):
        raise ValueError('Use a dedicated settings directory without unrelated files')
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    if os.name == 'posix':
        if directory.stat().st_uid != 0:
            raise ValueError('Settings directory must belong to root')
        directory.chmod(0o700)
    present = [(directory / name).exists() or (directory / name).is_symlink() for name in FILES]
    if any(present):
        if not all(present):
            raise ValueError('Incomplete production settings; inspect existing files before retrying')
        for name in FILES:
            path = directory / name
            if path.is_symlink() or not stat.S_ISREG(path.stat().st_mode):
                raise ValueError('Settings must be regular files')
            if os.name == 'posix' and path.stat().st_mode & 0o077:
                raise ValueError('Settings permissions are too broad')
        api = json.loads((directory / FILES[0]).read_text(encoding='utf-8'))
        migration = json.loads((directory / FILES[1]).read_text(encoding='utf-8'))
        owner_password, app_password = read_passwords(api, migration)
        expected_env = compose_environment(directory, network, api_port)
        if (api.get('Aegis') != {'Issuer': issuer, 'ClientId': 'termlume-desktop'}
                or api.get('Urls') not in (None, 'http://0.0.0.0:8080')
                or api['ConnectionStrings']['Workspace'] != connection(host, port, 'termlume_app', app_password)
                or migration['ConnectionStrings']['Workspace'] != connection(host, port, 'termlume_owner', owner_password)
                or (directory / FILES[2]).read_text(encoding='utf-8') != expected_env):
            raise ValueError('Existing settings differ; preserve their credentials and review changes manually')
        return api, migration, False
    owner_password, app_password = secrets.token_hex(32), secrets.token_hex(32)
    api = {'Aegis': {'Issuer': issuer, 'ClientId': 'termlume-desktop'},
           'ConnectionStrings': {'Workspace': connection(host, port, 'termlume_app', app_password)}}
    migration = {'ConnectionStrings': {'Workspace': connection(host, port, 'termlume_owner', owner_password)}}
    create_private_file(directory / FILES[0], json.dumps(api, indent=2) + '\n', True)
    create_private_file(directory / FILES[1], json.dumps(migration, indent=2) + '\n', True)
    create_private_file(directory / FILES[2], compose_environment(directory, network, api_port))
    return api, migration, True


def compose_environment(directory, network, api_port):
    # Single quotes prevent Compose from expanding spaces or literal path characters.
    path = str(directory).replace('\\', '/').replace("'", "\\'")
    return (f"TERMLUME_SETTINGS_DIR='{path}'\nTERMLUME_DATABASE_NETWORK={network}\n"
            f'TERMLUME_API_PORT={api_port}\n')


def read_passwords(api, migration):
    result = []
    for value, role in ((migration, 'termlume_owner'), (api, 'termlume_app')):
        text = value['ConnectionStrings']['Workspace']
        match = re.search(r'(?:^|;)Password=([a-f0-9]{64})(?:;|$)', text)
        if f';Username={role};' not in text or ';Database=termlume;' not in text or match is None:
            raise ValueError('Settings do not contain the expected dedicated TermLume roles')
        result.append(match.group(1))
    if secrets.compare_digest(*result):
        raise ValueError('Owner and runtime passwords must differ')
    return tuple(result)


def initialize_database(container, admin_user, admin_password, api, migration):
    if not admin_user or any(ch in admin_user + admin_password for ch in ('\r', '\n', '\x00')):
        raise ValueError('Invalid administrator credentials')
    owner_password, app_password = read_passwords(api, migration)
    sql = (Path(__file__).resolve().parent.parent / 'docker/production/init-database.sql').read_text(encoding='utf-8')
    payload = f'{admin_password}\n\\set owner_password {owner_password}\n\\set app_password {app_password}\n{sql}'
    command = ['docker', 'exec', '--interactive', container, 'sh', '-c', PSQL_COMMAND, 'termlume-prepare-db', admin_user]
    result = subprocess.run(command, input=payload.encode('utf-8'), capture_output=True, timeout=180)
    if result.returncode:
        details = result.stderr.decode('utf-8', errors='replace')
        for secret in (admin_password, owner_password, app_password):
            if secret:
                details = details.replace(secret, '[redacted]')
        raise ValueError('Database initialization failed; existing objects were not reset.\n' + details[-1800:])


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--settings-dir', type=Path, default=Path('/etc/termlume'))
    parser.add_argument('--issuer', type=https_origin, required=True, help='Exact HTTPS issuer of the production IAM')
    parser.add_argument('--database-host', type=identifier, default='aegis-postgres')
    parser.add_argument('--database-port', type=int, default=5432)
    parser.add_argument('--database-network', type=identifier, default='aegis-iam-database')
    parser.add_argument('--api-port', type=int, default=18741)
    parser.add_argument('--initialize-database', action='store_true', help='First time only: create one database and two dedicated roles')
    parser.add_argument('--container', type=identifier, help='Existing PostgreSQL container; no new container is created')
    parser.add_argument('--admin-user', default='postgres')
    parser.add_argument('--ask-admin-password', action='store_true')
    args = parser.parse_args(argv)
    if os.name != 'posix' or os.geteuid() != 0:
        parser.error('Run this production setup as root on the target Linux server')
    if not all(1 <= port <= 65535 for port in (args.database_port, args.api_port)):
        parser.error('Ports must be between 1 and 65535')
    if args.initialize_database and not args.container:
        parser.error('--initialize-database requires --container')
    try:
        api, migration, created = prepare_settings(args.settings_dir, args.issuer, args.database_host,
                                                  args.database_port, args.database_network, args.api_port)
        print('Production settings created.' if created else 'Existing production settings preserved.')
        if args.initialize_database:
            password = getpass.getpass('Existing PostgreSQL administrator password: ') if args.ask_admin_password else ''
            initialize_database(args.container, args.admin_user, password, api, migration)
            print('Created termlume database and dedicated roles in the existing PostgreSQL.')
        print('Settings directory: ' + str(args.settings_dir.absolute()))
        return 0
    except (OSError, ValueError, KeyError, subprocess.TimeoutExpired, EOFError) as error:
        # Configuration exceptions can contain JSON source. Keep them out of output.
        message = 'Invalid settings JSON' if isinstance(error, json.JSONDecodeError) else str(error)
        print('Production setup failed: ' + message, file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
