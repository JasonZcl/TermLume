'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const metadata = require('../package.json');
const { macRelease } = require('../scripts/mac-release.cjs');
const { publishArguments } = require('../scripts/build-backend.cjs');
const { builderConfig, copyInstallers } = require('../scripts/package-mac.cjs');

test('stable, beta and RC tags match Electron, shared backend metadata and both macOS artifacts', () => {
  const base = metadata.version;
  for (const arch of ['arm64', 'x64']) {
    for (const suffix of ['', '-beta.1', '-rc.123456789']) {
      const version = base + suffix;
      const release = macRelease(arch, 'v' + version);
      const config = builderConfig(release, 'staging');
      assert.equal(config.extraMetadata.version, version);
      assert.equal(release.runtime, 'osx-' + arch);
      assert.ok(publishArguments(release.runtime, 'backend', release.tag).includes('-p:TermLumeReleaseTag=v' + version));
      assert.deepEqual(release.files, ['dmg', 'zip'].map(ext => metadata.build.artifactName
        .replace('${version}', version).replace('${arch}', arch).replace('${ext}', ext)));
      assert.equal(metadata.version, base);
    }
    assert.deepEqual(macRelease(arch), macRelease(arch, 'v' + base));
  }
  assert.ok(!publishArguments('win-x64', 'backend').some(value => value.includes('ReleaseTag')));
});

test('macOS build rejects mismatched versions, malformed release names and unsafe argument syntax', () => {
  const base = metadata.version;
  for (const tag of [base, 'v' + base + '.0', 'v0' + base, 'v' + base + '0', 'v' + base + '-rc.0', 'v' + base + '-beta.01',
    'v' + base + '-alpha.1', 'v' + base + '-rc.1234567890', 'v' + base + '\n', 'v' + base + ';Other=1', 'v' + base + '/name']) {
    assert.throws(() => macRelease('arm64', tag));
    assert.throws(() => publishArguments('osx-arm64', 'backend', tag));
  }
  assert.throws(() => macRelease('arm'));
  assert.throws(() => publishArguments('win-x64', 'backend', 'v' + base));
});

test('staged release must include matching DMG and ZIP before either is copied and hashed', t => {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'TermLume-mac-release-test-'));
  t.after(() => fs.rmSync(staging, { recursive: true, force: true }));
  const artifacts = path.join(staging, 'artifacts');
  const release = macRelease('arm64', 'v' + metadata.version + '-rc.2');
  fs.writeFileSync(path.join(staging, release.files[0]), 'dmg fixture');
  fs.writeFileSync(path.join(staging, 'wrong.zip'), 'zip fixture');
  assert.throws(() => copyInstallers(release, staging, artifacts));
  assert.equal(fs.existsSync(artifacts), false);
  fs.renameSync(path.join(staging, 'wrong.zip'), path.join(staging, release.files[1]));
  copyInstallers(release, staging, artifacts);
  for (const name of release.files) {
    const bytes = fs.readFileSync(path.join(staging, name));
    assert.deepEqual(fs.readFileSync(path.join(artifacts, name)), bytes);
    const digest = crypto.createHash('sha256').update(bytes).digest('hex');
    assert.equal(fs.readFileSync(path.join(artifacts, name + '.sha256'), 'utf8'), digest + '  ' + name + '\n');
  }
});
