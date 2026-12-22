'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { version: baseVersion } = require('../package.json');

// One tag controls Electron metadata, the .NET update comparator and the two release assets.
function macRelease(architecture, requestedTag = '') {
  if (!['arm64', 'x64'].includes(architecture)) throw new Error('Choose arm64 or x64.');
  const tag = requestedTag === '' ? 'v' + baseVersion : requestedTag;
  const parsed = typeof tag === 'string' && /^v((?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2})(?:-(?:beta|rc)\.[1-9]\d{0,8})?$/.exec(tag);
  if (!parsed || parsed[1] !== baseVersion)
    throw new Error(`Expected v${baseVersion}, optionally followed by -beta.N or -rc.N.`);
  for (const project of ['TermLume.Shared', 'TermLume.DesktopBackend']) {
    const xml = fs.readFileSync(path.join(__dirname, '../..', project, project + '.csproj'), 'utf8');
    if (/<Version>([^<]+)<\/Version>/.exec(xml)?.[1] !== baseVersion)
      throw new Error(`Version mismatch between ${project} and desktop/package.json.`);
  }
  const version = tag.slice(1);
  return {
    tag, version, runtime: 'osx-' + architecture,
    files: ['dmg', 'zip'].map(ext => `TermLume-${version}-macOS-${architecture}.${ext}`)
  };
}

module.exports = { macRelease };
