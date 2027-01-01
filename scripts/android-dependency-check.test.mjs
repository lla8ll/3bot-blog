import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';

test('Android signing is manual and approved; unsigned PR job has no credentials or artifact uploads', () => {
  const workflow = readFileSync('.github/workflows/android-twa.yml','utf8');
  assert.doesNotMatch(workflow.split('permissions:')[0], /^  push:/m);
  assert.match(workflow, /build:\n    if: github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/main' && inputs\.publish_release == true/);
  assert.match(workflow, /bubblewrap update --skipVersionUpgrade[\s\S]*?node scripts\/pin-android-guava.mjs[\s\S]*?bubblewrap build --skipPwaValidation/);
  const preview = readFileSync('.github/workflows/android-unsigned-check.yml','utf8');
  assert.match(preview, /pull_request:/);
  assert.doesNotMatch(preview, /secrets\.|upload-artifact|bubblewrap build|contents: write/);
  assert.match(preview, /bubblewrap update --skipVersionUpgrade[\s\S]*?node scripts\/pin-android-guava.mjs[\s\S]*?:app:assembleRelease/);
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
