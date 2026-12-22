#!/usr/bin/env python3
"""Build the API-only production source bundle and its SHA-256 manifest."""

import argparse
import gzip
import hashlib
import io
from pathlib import Path
import re
import tarfile
import xml.etree.ElementTree as ET


ROOT = Path(__file__).resolve().parent.parent
FILES = ('.dockerignore', 'global.json', 'NuGet.config', 'docker/compose.production.yml',
         'docker/production/init-database.sql', 'docker/production/nginx.conf.example',
         'tools/database_backup.py', 'docs/database-backup.md',
         'docker/production/backup-role.sql', 'docker/production/termlume-backup.service', 'docker/production/termlume-backup.timer',
         'tools/prepare_production.py', 'docs/production.md', 'docs/aegis-client.json',
         'TermLume.Api/Dockerfile', 'TermLume.Api/TermLume.Api.csproj', 'TermLume.Api/appsettings.json',
         'TermLume.Shared/TermLume.Shared.csproj', 'TermLume.Shared/Resources/LoginCallback.html',
         'TermLume.Shared/Resources/LoginCallback.css', 'TermLume.Shared/Resources/LoginCallback.js',
         'vendor/packages/README.md')
EXCLUDED_DIRECTORIES = {'bin', 'obj', '__pycache__', 'node_modules'}
README = '''# TermLume 工作区 API 正式部署包

完整部署步骤见 [正式环境部署文档](docs/production.md)。

- 生产入口：`docker/compose.production.yml`。
- 首次初始化：`tools/prepare_production.py`，需要显式填写 `--issuer`。
- 首次部署在已有 PostgreSQL 容器创建 `termlume` 业务库。升级已有服务时复用原库，不再初始化。
- 服务器私密配置生成到 `/etc/termlume`，不包含在源码包中。

本包包含 API 构建所需的共享核心及固定来源依赖。桌面程序的源码、配置、
安装器和本机测试工具在完整 Git 仓库中维护。
'''


def source_files(root):
    selected = set(FILES)
    # A directory named after a project can still contain a local dump or a scratch config.
    for directory in ('TermLume.Api', 'TermLume.Shared'):
        for path in (root / directory).rglob('*.cs'):
            relative = path.relative_to(root)
            if any(part.startswith('.') or part in EXCLUDED_DIRECTORIES for part in relative.parts):
                continue
            selected.add(relative.as_posix())
    selected.update(path.relative_to(root).as_posix() for path in (root / 'TermLume.Api/Migrations').glob('*.sql'))
    ssh_version = ET.parse(root / 'TermLume.Shared/TermLume.Shared.csproj').find(
        './ItemGroup/PackageReference[@Include="SSH.NET"]')
    version = ssh_version.get('Version', '') if ssh_version is not None else ''
    if not re.fullmatch(r'[0-9]+(?:\.[0-9]+){2,3}', version):
        raise ValueError('Expected a pinned SSH.NET package version')
    selected.add(f'vendor/packages/SSH.NET.{version}.nupkg')
    for name in sorted(selected):
        path = root / name
        if not path.is_file() or path.resolve() != path.absolute():
            raise ValueError('Required production source file is missing or invalid: ' + name)
        yield name


def add_file(archive, name, content):
    info = tarfile.TarInfo(name)
    info.size = len(content)
    info.mode = 0o644
    # BuildKit can reuse an earlier input when path, size and mtime are identical.
    # Stable synthetic dates distinguish same-length edits without exposing local timestamps.
    info.mtime = 946684800 + (int.from_bytes(hashlib.sha256(content).digest()[:4], 'big') >> 3)
    archive.addfile(info, io.BytesIO(content))


def build_bundle(root, destination):
    version = ET.parse(root / 'TermLume.Api/TermLume.Api.csproj').findtext('./PropertyGroup/Version')
    if not version or not re.fullmatch(r'\d+\.\d+\.\d+', version):
        raise ValueError('The API version must have three numeric components')
    files = list(source_files(root))
    destination.mkdir(parents=True, exist_ok=True)
    package = destination / f'TermLume-{version}-api-production.tar.gz'
    with package.open('wb') as output:
        with gzip.GzipFile(fileobj=output, mode='wb', filename='', mtime=0) as compressed:
            with tarfile.open(fileobj=compressed, mode='w', format=tarfile.PAX_FORMAT) as archive:
                add_file(archive, 'README.md', README.encode('utf-8'))
                for name in files:
                    add_file(archive, name, (root / name).read_bytes())
    digest = hashlib.sha256(package.read_bytes()).hexdigest()
    with Path(str(package) + '.sha256').open('w', encoding='utf-8', newline='\n') as manifest:
        manifest.write(digest + '  ' + package.name + '\n')
    return package, digest, len(files) + 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output-dir', type=Path, default=ROOT / 'artifacts')
    args = parser.parse_args()
    try:
        package, digest, count = build_bundle(ROOT, args.output_dir.absolute())
    except (OSError, ValueError, ET.ParseError) as error:
        parser.exit(1, 'Production bundle failed: ' + str(error) + '\n')
    print(f'Production bundle: {package}\nSource files: {count}\nSHA256: {digest}')


if __name__ == '__main__':
    main()
