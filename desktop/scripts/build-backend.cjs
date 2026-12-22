'use strict';

const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const { macRelease } = require('./mac-release.cjs');

const root = path.resolve(__dirname, '../..');
function publishArguments(runtime, destination, tag) {
  if (!/^(osx|win|linux)-(arm64|x64)$/.test(runtime)) throw new Error('Unsupported runtime');
  const args = ['publish', path.join(root, 'TermLume.DesktopBackend/TermLume.DesktopBackend.csproj'),
    '-c', 'Release', '-r', runtime, '--self-contained', 'true', '-o', destination,
    '-p:PublishSingleFile=true', '-p:EnableCompressionInSingleFile=true'];
  if (tag !== undefined) {
    if (!runtime.startsWith('osx-')) throw new Error('Release tags are only supported for macOS desktop builds.');
    args.push('-p:TermLumeReleaseTag=' + macRelease(runtime.slice(4), tag).tag);
  }
  return args;
}

if (require.main === module) {
  const runtime = process.argv[2] || `${process.platform === 'darwin' ? 'osx' : process.platform === 'win32' ? 'win' : 'linux'}-${process.arch}`;
  if (process.argv.length > 4) throw new Error('Expected only a runtime and optional release tag.');
  const destination = path.join(root, 'desktop/backend', runtime);
  const result = spawnSync('dotnet', publishArguments(runtime, destination, process.argv[3]), { stdio: 'inherit', shell: false });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
  if (runtime.startsWith('osx-')) fs.chmodSync(path.join(destination, 'TermLume.DesktopBackend'), 0o755);
}

module.exports = { publishArguments };
