import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Extract the Arabic release notes for one version from CHANGELOG.md.
// Fail closed: a missing or empty section, or a malformed version, is an
// error so a release is never published with empty or wrong notes.
export function releaseNotes(changelog, version) {
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`Invalid release version: ${version}`);
  }
  const lines = String(changelog).split('\n');
  const heading = new RegExp(`^## ${version.replaceAll('.', '\\.')}([\\s—-]|$)`);
  const start = lines.findIndex((line) => heading.test(line));
  if (start === -1) throw new Error(`CHANGELOG.md has no section for ${version}`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^## /.test(line));
  const body = (end === -1 ? rest : rest.slice(0, end)).join('\n').trim();
  if (!body) throw new Error(`CHANGELOG.md section for ${version} is empty`);
  return `${body}\n`;
}

function main() {
  const version = process.argv[2]
    ?? JSON.parse(readFileSync('twa-manifest.json', 'utf8')).appVersionName;
  process.stdout.write(releaseNotes(readFileSync('CHANGELOG.md', 'utf8'), version));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
