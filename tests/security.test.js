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

import {
  adminPasswordFingerprint,
  canAttachMedia,
  decideRateLimit,
  discardPendingUpload,
  evaluateCloudinaryAsset,
  evaluateSecretStrength,
  HSTS_HEADER_VALUE,
  isSessionVersionCurrent,
  ownerKeyForPublisher,
  rateLimitKey,
  rateWindowStart,
  shouldTrustProxy
} from '../server.js';

test('media ownership: only the pending owner may attach, with matching type', () => {
  const row = { owner_key: 'user:7', status: 'pending', resource_type: 'image' };
  assert.equal(canAttachMedia(row, 'user:7', 'image'), true);
  assert.equal(canAttachMedia(row, 'user:8', 'image'), false);
  assert.equal(canAttachMedia(row, 'admin', 'image'), false);
  assert.equal(canAttachMedia({ ...row, status: 'attached' }, 'user:7', 'image'), false);
  assert.equal(canAttachMedia(row, 'user:7', 'video'), false);
  assert.equal(canAttachMedia(null, 'user:7', 'image'), false);
  assert.equal(ownerKeyForPublisher({ isAdmin: true }), 'admin');
  assert.equal(ownerKeyForPublisher({ isAdmin: false, authorId: 7 }), 'user:7');
  assert.equal(ownerKeyForPublisher(null), null);
});

test('cloudinary asset evaluation enforces type, format and size cap', () => {
  const cap = 25 * 1024 * 1024;
  assert.deepEqual(
    evaluateCloudinaryAsset({ resource_type: 'image', format: 'jpg', bytes: cap }, 'image'),
    { ok: true, reason: null }
  );
  assert.equal(
    evaluateCloudinaryAsset({ resource_type: 'image', format: 'jpg', bytes: cap + 1 }, 'image').reason,
    'too_large'
  );
  assert.equal(
    evaluateCloudinaryAsset({ resource_type: 'image', format: 'svg', bytes: 10 }, 'image').reason,
    'format'
  );
  assert.equal(
    evaluateCloudinaryAsset({ resource_type: 'video', format: 'mp4', bytes: 10 }, 'image').reason,
    'type'
  );
  assert.equal(evaluateCloudinaryAsset(null, 'image').reason, 'missing');
  assert.equal(
    evaluateCloudinaryAsset({ resource_type: 'video', format: 'webm', bytes: 10 }, 'video').ok,
    true
  );
});

test('session version: legacy tokens count as 0, stale versions are rejected', () => {
  assert.equal(isSessionVersionCurrent(undefined, 0), true);
  assert.equal(isSessionVersionCurrent(undefined, 1), false);
  assert.equal(isSessionVersionCurrent(2, 2), true);
  assert.equal(isSessionVersionCurrent(1, 2), false);
  assert.equal(isSessionVersionCurrent('x', 0), false);
});

test('admin fingerprint changes with the password and hides it', () => {
  const a = adminPasswordFingerprint('first-password', 'test-secret');
  const b = adminPasswordFingerprint('second-password', 'test-secret');
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, b);
  assert.equal(a.includes('first-password'), false);
  assert.equal(adminPasswordFingerprint('', 'test-secret'), null);
});

test('rate limit window alignment, key hashing and decisions', () => {
  const windowMs = 15 * 60 * 1000;
  assert.equal(rateWindowStart(windowMs * 3 + 1234, windowMs), windowMs * 3);
  const key = rateLimitKey('user-login', 'ip:203.0.113.9');
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(key.includes('203.0.113.9'), false);
  assert.notEqual(key, rateLimitKey('recover', 'ip:203.0.113.9'));
  const nowMs = windowMs * 3 + 60 * 1000;
  assert.deepEqual(
    decideRateLimit({ hitCount: 10, limit: 10, windowStart: windowMs * 3, windowMs, nowMs }),
    { allowed: true, retryAfterSec: 0 }
  );
  const blocked = decideRateLimit({ hitCount: 11, limit: 10, windowStart: windowMs * 3, windowMs, nowMs });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSec, 14 * 60);
});

test('browser policies protect HTML, private API responses and writes', async (t) => {
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((resolve) => server.once('listening', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const { readFile } = await import('node:fs/promises');
  const config = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
  const headers = config.headers.find((rule) => rule.source === '/(.*)').headers;
  for (const path of ['/', '/register', '/settings', '/admin', '/privacy.html']) {
    const page = await fetch(origin + path);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /script-src 'self';/);
    assert.equal(page.headers.get('x-frame-options'), 'DENY');
    assert.equal(page.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
    for (const { key, value } of headers) assert.equal(page.headers.get(key), value);
    const html = await page.text();
    assert.match(html, /src="\/initial-theme.js"/);
    assert.doesNotMatch(html, /<script>/i);
  }
  const url = origin + '/api/auth/logout';
  const response = await fetch(url, { method: 'POST' });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  const blocked = await fetch(url, { method: 'POST', headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.headers.has('set-cookie'), false);
  const invalid = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
  assert.equal(invalid.status, 400);
});

test('cleanup rechecks ownership and references under lock and preserves failed uploads', async () => {
  for (const [pending, refs, success] of [[false, 0, true], [true, 1, true], [true, 0, false], [true, 0, true]]) {
    let locked = false, destroyed = false, removed = false, released = false;
    const connection = {
      async beginTransaction() {},
      async execute(sql) {
        if (sql.includes('FOR UPDATE')) {
          locked = true;
          return [pending ? [{}] : []];
        }
        assert.ok(locked);
        if (sql.includes('COUNT(*)')) return [[{ refs }]];
        assert.match(sql, /DELETE FROM media_uploads/);
        removed = true;
      },
      async commit() { locked = false; },
      release() { released = true; }
    };
    await discardPendingUpload({ getConnection: async () => connection }, 'test', 'image', async () => {
      assert.ok(locked);
      destroyed = true;
      return success;
    });
    assert.equal(destroyed, pending && refs === 0);
    assert.equal(removed, destroyed && success);
    assert.ok(released && !locked);
  }
});

test('worker upgrades retain unrelated caches and leave API requests to the network', async () => {
  const { readFile } = await import('node:fs/promises');
  const { runInNewContext } = await import('node:vm');
  const handlers = {};
  const removed = [];
  const assets = [];
  runInNewContext(await readFile(new URL('../public/sw.js', import.meta.url), 'utf8'), {
    URL, self: { addEventListener: (key, fn) => { handlers[key] = fn; }, location: { origin: 'https://example.test' },
      skipWaiting() {}, clients: { claim() {} } },
    caches: { keys: async () => ['3bot-blog-v1', 'unrelated'], delete: async (key) => removed.push(key),
      open: async () => ({ addAll: async (files) => assets.push(...files) }) }
  });
  let task;
  const event = { waitUntil: (promise) => { task = promise; } };
  handlers.install(event);
  await task;
  assert.ok(assets.includes('/initial-theme.js'));
  handlers.activate(event);
  await task;
  assert.deepEqual(removed, ['3bot-blog-v1']);
  handlers.fetch({ request: { method: 'GET', url: 'https://example.test/api/auth/me' }, respondWith: assert.fail });
});

test('secret strength: weak secrets fail closed only in production', () => {
  const strong = { SESSION_SECRET: 's'.repeat(32), ADMIN_PASSWORD: 'a'.repeat(12) };
  const weak = { SESSION_SECRET: 'short', ADMIN_PASSWORD: 'short' };

  const prodStrong = evaluateSecretStrength({ ...strong, NODE_ENV: 'production' });
  assert.equal(prodStrong.blocked, false);
  assert.deepEqual(prodStrong.weak, []);

  const prodWeak = evaluateSecretStrength({ ...weak, VERCEL: '1' });
  assert.equal(prodWeak.production, true);
  assert.equal(prodWeak.blocked, true);
  assert.equal(prodWeak.sessionBlocked, true);
  assert.equal(prodWeak.adminBlocked, true);
  assert.deepEqual(prodWeak.weak, ['SESSION_SECRET', 'ADMIN_PASSWORD']);

  // A weak admin password alone blocks only the admin, not user sessions.
  const prodWeakAdmin = evaluateSecretStrength({ SESSION_SECRET: strong.SESSION_SECRET, ADMIN_PASSWORD: 'short', NODE_ENV: 'production' });
  assert.equal(prodWeakAdmin.sessionBlocked, false);
  assert.equal(prodWeakAdmin.adminBlocked, true);

  // Development only warns: nothing is blocked.
  const devWeak = evaluateSecretStrength({ ...weak });
  assert.equal(devWeak.production, false);
  assert.equal(devWeak.blocked, false);
  assert.equal(devWeak.sessionBlocked, false);
  assert.deepEqual(devWeak.weak, ['SESSION_SECRET', 'ADMIN_PASSWORD']);

  // Missing secrets stay "feature disabled", never a strength failure.
  const prodMissing = evaluateSecretStrength({ NODE_ENV: 'production' });
  assert.equal(prodMissing.blocked, false);
  assert.equal(prodMissing.sessionSecret.present, false);
  assert.deepEqual(prodMissing.weak, []);
});

test('trust proxy only behind Vercel or an explicit opt-in', () => {
  assert.equal(shouldTrustProxy({}), false);
  assert.equal(shouldTrustProxy({ TRUST_PROXY: '0' }), false);
  assert.equal(shouldTrustProxy({ TRUST_PROXY: '1' }), true);
  assert.equal(shouldTrustProxy({ VERCEL: '1' }), true);
});

test('HSTS is declared identically by the server and vercel.json', async () => {
  assert.equal(HSTS_HEADER_VALUE, 'max-age=31536000; includeSubDomains');
  const { readFile } = await import('node:fs/promises');
  const config = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
  const headers = config.headers.find((rule) => rule.source === '/(.*)').headers;
  const hsts = headers.find((header) => header.key === 'Strict-Transport-Security');
  assert.equal(hsts?.value, HSTS_HEADER_VALUE);
});
