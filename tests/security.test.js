import test from 'node:test';
import assert from 'node:assert/strict';
import { fileTypeFromBuffer } from 'file-type';
import app from '../api/index.js';

test('serverless handler loads without production credentials', () => {
  assert.equal(typeof app, 'function');
});

test('file detector distinguishes a GIF header from plain text', async () => {
  const header = Buffer.from('47494638396101000100000000', 'hex');
  assert.equal((await fileTypeFromBuffer(header)).mime, 'image/gif');
  assert.equal(await fileTypeFromBuffer(Buffer.from('hello')), undefined);
});
