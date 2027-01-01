import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

test('container selects an immutable Alpine 3.25 base and checks patched BusyBox',()=>{
  const docker=readFileSync('Dockerfile','utf8');
  assert.match(docker,/^FROM node:22-alpine3\.25@sha256:[a-f0-9]{64}$/m);
  assert.match(docker,/apk upgrade --no-cache busybox busybox-binsh/);
  assert.match(docker,/apk version -t "\$version" 1\.38\.0-r13/);
});
