import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';

test('Android signing is manual and approved; unsigned PR job has no credentials or artifact uploads', () => {
  const workflow = readFileSync('.github/workflows/android-twa.yml','utf8');
  assert.doesNotMatch(workflow.split('permissions:')[0], /^  push:/m);
  assert.match(workflow, /build:\n    if: github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/main' && inputs\.publish_release == true/);
  assert.match(workflow, /guarded-bubblewrap\.cjs update --skipVersionUpgrade[\s\S]*?node scripts\/pin-android-guava.mjs[\s\S]*?:app:assembleRelease :app:bundleRelease/);
  const preview = readFileSync('.github/workflows/android-unsigned-check.yml','utf8');
  assert.match(preview, /pull_request:/);
  assert.doesNotMatch(preview, /secrets\.|upload-artifact|bubblewrap build|contents: write/);
  assert.match(preview, /guarded-bubblewrap\.cjs update --skipVersionUpgrade[\s\S]*?node scripts\/pin-android-guava.mjs[\s\S]*?:app:assembleRelease/);
  assert.doesNotMatch(preview, /npm install -g @bubblewrap\/cli|^\s+bubblewrap update/m);
  assert.match(preview, /npm ci --prefix scripts\/bubblewrap-tooling --ignore-scripts --no-audit --no-fund[\s\S]*?guarded-bubblewrap\.cjs --self-test[\s\S]*?guarded-bubblewrap\.cjs update/);
  assert.match(preview, /if "\$tools\/apksigner" verify "\$apk"/);
  assert.match(preview, /scripts\/bubblewrap-tooling\/\*\*/);
});
test('Guava patch is exact, idempotent, and fails on an unknown module', () => {
  const work = mkdtempSync(join(tmpdir(),'guava-preview-test-'));
  const script = fileURLToPath(new URL('./pin-android-guava.mjs',import.meta.url));
  try {
    mkdirSync(join(work,'app'));
    const file=join(work,'app/build.gradle');
    writeFileSync(file,"plugins { id 'com.android.application' }\n");
    execFileSync(process.execPath,[script],{cwd:work});
    execFileSync(process.execPath,[script],{cwd:work});
    assert.equal(readFileSync(file,'utf8').match(/com.google.guava:guava:33.7.2-android/g).length,1);
    writeFileSync(file,'unknown');
    assert.throws(()=>execFileSync(process.execPath,[script],{cwd:work,stdio:'pipe'}));
  } finally { rmSync(work,{recursive:true,force:true}); }
});

test('Credential-free CI tooling is locked to the reviewed digest and overrides', () => {
  const lock=readFileSync('scripts/bubblewrap-tooling/package-lock.json');
  const hash=createHash('sha256').update(lock).digest('hex');
  assert.equal(hash,'b7e2aac36035ff109cf3dd312e206d5b8dc2e0978566dbee18efb1aa86e87b01');
  assert.ok(readFileSync('.github/workflows/android-unsigned-check.yml','utf8').includes(hash+'  scripts/bubblewrap-tooling/package-lock.json'));
  const pkg=JSON.parse(readFileSync('scripts/bubblewrap-tooling/package.json','utf8'));
  assert.equal(pkg.dependencies['@bubblewrap/cli'],'1.28.1');
  assert.deepEqual(pkg.overrides,{glob:'15.0.21',minimatch:'11.0.33',tar:'8.2.4'});
  const guard=readFileSync('scripts/bubblewrap-tooling/guarded-bubblewrap.cjs','utf8');
  assert.match(guard,/\["unzipFile", "untar"\]/);
  assert.match(guard,/\["JdkInstaller", "AndroidSdkToolsInstaller"\]/);
});

test('Official Android build, signing and publication are split across approval-gated jobs', () => {
  const w=readFileSync('.github/workflows/android-twa.yml','utf8');
  const build=w.slice(w.indexOf('  build:\n'),w.indexOf('  sign:\n'));
  const end=w.search(/^  publish(?:-1-0-4)?:/m);
  const sign=w.slice(w.indexOf('  sign:\n'),end);
  const publish=w.slice(end);
  assert.match(build,/guarded-bubblewrap\.cjs --self-test/);
  assert.match(build,/:app:assembleRelease :app:bundleRelease/);
  assert.doesNotMatch(build,/secrets\.|contents:\s*write|keytool -genkeypair|apksigner" sign|jarsigner -keystore/);
  assert.match(sign,/needs: build/);
  assert.match(sign,/github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/main' && inputs\.publish_release == true/);
  assert.match(sign,/sha256sum preview\.apk preview\.aab \| cmp SHA256SUMS -/);
  assert.match(sign,/Verify unsigned input identity and live association before key access/);
  assert.ok(sign.indexOf('approved-pin.txt') < sign.indexOf('secrets.'));
  assert.match(sign,/rm -rf "\$key_dir"/);
  assert.match(sign,/scripts\/sign-android-artifacts\.sh/);
  assert.doesNotMatch(sign,/npm (ci|install|run)|bubblewrap (update|build)|gradle --|contents:\s*write/);
  assert.match(publish,/needs: sign/);
  assert.match(publish,/contents: write/);
  assert.match(publish,/gh release create/);
  const preview=readFileSync('.github/workflows/android-unsigned-check.yml','utf8');
  assert.match(preview,/Synthetic signing contract \(fixture key only; no distribution\)/);
  assert.match(preview,/Wrong signer accepted/);
  assert.doesNotMatch(preview,/secrets\.|upload-artifact/);
});
