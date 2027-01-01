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
  assert.match(workflow, /bubblewrap update --skipVersionUpgrade[\s\S]*?node scripts\/pin-android-guava.mjs[\s\S]*?bubblewrap build --skipPwaValidation/);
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
