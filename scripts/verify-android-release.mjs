import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

function requireCheck(condition, message) {
  if (!condition) throw new Error(message);
}

function fingerprint(value) {
  if (typeof value !== 'string') return null;
  const hex = value.replaceAll(':', '').toLowerCase();
  return /^[0-9a-f]{64}$/.test(hex) ? hex : null;
}

export function releaseMetadata(manifest, assetlinks) {
  const { packageId, appVersionName, appVersionCode } = manifest;
  requireCheck(typeof packageId === 'string' && /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/.test(packageId), 'Invalid TWA package ID');
  requireCheck(typeof appVersionName === 'string' && /^\d+\.\d+\.\d+$/.test(appVersionName), 'Android release needs a numeric semantic version');
  requireCheck(Number.isSafeInteger(appVersionCode) && appVersionCode > 0, 'Invalid TWA version code');
  requireCheck(Array.isArray(assetlinks), 'Invalid assetlinks');
  const pins = assetlinks.filter((entry) => entry?.relation?.includes('delegate_permission/common.handle_all_urls')
    && entry?.target?.namespace === 'android_app' && entry.target.package_name === packageId)
    .flatMap((entry) => entry.target.sha256_cert_fingerprints || []).map(fingerprint).filter(Boolean);
  requireCheck(pins.length > 0, 'No assetlinks certificate for the TWA package');
  return { packageId, appVersionName, appVersionCode, pins, tag: `v${appVersionName}` };
}

export function verifyReleaseIdentity(metadata, { apkBadging, apkSigner, aabPackage, aabVersionCode, aabCertificate, aabSignature }) {
  const apk = String(apkBadging).match(/^package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'/m);
  requireCheck(apk && apk[1] === metadata.packageId && Number(apk[2]) === metadata.appVersionCode
    && apk[3] === metadata.appVersionName, 'APK package or version does not match TWA manifest');
  requireCheck(String(aabPackage).trim() === metadata.packageId && String(aabVersionCode).trim() === String(metadata.appVersionCode), 'AAB package or version code does not match TWA manifest');
  const apkPins = [...String(apkSigner).matchAll(/^Signer #\d+ certificate SHA-256 digest:\s*([a-fA-F0-9:]+)\s*$/gm)]
    .map((match) => fingerprint(match[1]));
  const aabPins = [...String(aabCertificate).matchAll(/^\s*SHA256:\s*([a-fA-F0-9:]+)\s*$/gm)]
    .map((match) => fingerprint(match[1]));
  requireCheck(apkPins.length === 1 && apkPins[0] && metadata.pins.includes(apkPins[0]), 'APK certificate does not match assetlinks');
  requireCheck(/\bjar verified\./i.test(String(aabSignature)), 'AAB signature could not be verified');
  requireCheck(!/unsigned entries/i.test(String(aabSignature)), 'AAB contains unsigned entries');
  requireCheck(aabPins.length === 1 && aabPins[0] === apkPins[0], 'AAB certificate does not match the verified APK');
  return metadata;
}

export async function assertNewReleaseTag({ repository, tag, token, fetchImpl = fetch }) {
  requireCheck(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository || ''), 'Invalid GitHub repository');
  requireCheck(/^v\d+\.\d+\.\d+$/.test(tag || ''), 'Invalid release tag');
  requireCheck(typeof token === 'string' && token.length > 0, 'Missing GitHub release token');
  for (const path of [`git/ref/tags/${tag}`, `releases/tags/${tag}`]) {
    const response = await fetchImpl(`https://api.github.com/repos/${repository}/${path}`, {
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' }
    });
    if (response.status === 200) throw new Error(`Android release/tag ${tag} already exists; refusing to overwrite its files`);
    requireCheck(response.status === 404, `Unable to confirm release/tag absence (HTTP ${response.status})`);
  }
  return tag;
}

function run(binary, args) {
  return execFileSync(binary, args, { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', LANG: 'C' }, stdio: ['ignore', 'pipe', 'inherit'] });
}

async function main() {
  const metadata = releaseMetadata(JSON.parse(readFileSync('twa-manifest.json', 'utf8')),
    JSON.parse(readFileSync('public/.well-known/assetlinks.json', 'utf8')));
  if (process.argv[2] === '--check-new-tag') {
    console.log(await assertNewReleaseTag({ repository: process.env.GITHUB_REPOSITORY, tag: metadata.tag, token: process.env.GH_TOKEN }));
    return;
  }
  requireCheck(process.env.ANDROID_BUILD_TOOLS && process.env.BUNDLETOOL_JAR, 'Missing Android verification tools');
  const sdk = process.env.ANDROID_BUILD_TOOLS;
  const apk = 'app-release-signed.apk';
  const aab = 'app-release-bundle.aab';
  const bundleValue = (xpath) => run('java', ['-jar', process.env.BUNDLETOOL_JAR, 'dump', 'manifest', `--bundle=${aab}`, `--xpath=${xpath}`]);
  verifyReleaseIdentity(metadata, {
    apkBadging: run(join(sdk, 'aapt'), ['dump', 'badging', apk]),
    apkSigner: run(join(sdk, 'apksigner'), ['verify', '--print-certs', apk]),
    aabPackage: bundleValue('/manifest/@package'),
    aabVersionCode: bundleValue('/manifest/@android:versionCode'),
    aabCertificate: run('keytool', ['-printcert', '-jarfile', aab]),
    aabSignature: run('jarsigner', ['-verify', aab])
  });
  console.log(`Verified Android identity for ${metadata.packageId} (${metadata.tag}) against assetlinks`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
