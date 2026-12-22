'use strict';

const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { macRelease } = require('./mac-release.cjs');

function builderConfig(release, staging) {
  return {
    directories: { output: staging },
    // electron-builder merges this into the packaged app only. Keep package.json and the lockfile unchanged.
    extraMetadata: { version: release.version },
    async afterPack({ appOutDir, packager }) {
      const plist = path.join(appOutDir, 'TermLume.app/Contents/Info.plist');
      const bundledVersion = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', plist],
        { encoding: 'utf8' }).trim();
      if (packager.appInfo.version !== release.version || bundledVersion !== release.version)
        throw new Error('The macOS application version does not match the release tag.');
    }
  };
}

function copyInstallers(release, staging, artifacts) {
  const installers = fs.readdirSync(staging).filter(name => /\.(dmg|zip)$/.test(name));
  if (installers.length !== 2 || !release.files.every(name => installers.includes(name) && fs.statSync(path.join(staging, name)).size > 0))
    throw new Error(`Expected ${release.files.join(' and ')}. Inspect ${staging}`);
  fs.mkdirSync(artifacts, { recursive: true });
  for (const name of installers) {
    const destination = path.join(artifacts, name);
    fs.copyFileSync(path.join(staging, name), destination);
    const hash = crypto.createHash('sha256').update(fs.readFileSync(destination)).digest('hex');
    fs.writeFileSync(destination + '.sha256', `${hash}  ${name}\n`);
    console.log(`${hash}  ${destination}`);
  }
}

async function main() {
  if (process.platform !== 'darwin') throw new Error('Build macOS applications on a Mac or with the macOS GitHub Actions workflow.');
  const architecture = process.argv[2];
  if (process.argv.length > 4) throw new Error('Expected only an architecture and optional release tag.');
  const release = macRelease(architecture, process.argv[3]);
  const desktop = path.resolve(__dirname, '..');
  process.chdir(desktop);
  const result = spawnSync(process.execPath, [path.join(__dirname, 'build-backend.cjs'), release.runtime, release.tag], { stdio: 'inherit', shell: false });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Backend publish failed.');
  const { build, Platform, Arch } = require('electron-builder');
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'TermLume-mac-build-'));
  const artifacts = path.resolve(desktop, '../artifacts');
  await build({ targets: Platform.MAC.createTarget(['dmg', 'zip'], Arch[architecture]), config: builderConfig(release, staging), publish: 'never' });
  copyInstallers(release, staging, artifacts);
  console.log(`Intermediate build files remain outside the repository: ${staging}`);
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });

module.exports = { builderConfig, copyInstallers };
