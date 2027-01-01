import test from 'node:test';
import assert from 'node:assert/strict';
import app from '../api/index.js';

test('serverless handler loads without production credentials', () => {
  assert.equal(typeof app, 'function');
});

import {
  adminPasswordFingerprint,
  canAttachMedia,
  decideRateLimit,
  discardPendingUpload,
  evaluateSecretStrength,
  HSTS_HEADER_VALUE,
  isSessionVersionCurrent,
  ownerKeyForPublisher,
  rateLimitKey,
  rateWindowStart,
  shouldTrustProxy,
  decodeBase32,
  evaluateTotpConfig,
  evaluateTurnstileConfig,
  signVoterId,
  totpCode,
  ACCOUNT_DELETE_CONFIRMATION,
  buildAccountExport,
  buildAuditEntry,
  isAccountDeleteConfirmed,
  isBannedUserRow,
  isReservedDisplayName,
  normalizeDisplayName,
  reporterKeyFor,
  validateReportReason,
  verifyTotp,
  verifyVoterCookie,
  baseSitemapEntries,
  buildRobotsTxt,
  buildSitemapXml,
  wantsHtmlNotFound,
  decodePostCursor,
  encodePostCursor,
  excerptContent,
  parsePageLimit,
  shortAltText,
  evaluateR2Head,
  isOwnedR2Asset,
  isR2Configured,
  mediaProvider,
  r2ObjectKey,
  r2PresignedPutUrl,
  r2PresignedGetUrl,
  r2PublicUrl,
  r2StoredUrl,
  r2KeyFromStoredUrl,
  mediaAssetRef,
  mediaGatewayUrl,
  mediaDisplayGatewayUrl,
  mediaPosterGatewayUrl,
  avatarGatewayUrls,
  absoluteMediaUrl,
  isGatewayMediaUrl,
  decideMediaAccess,
  r2SignedRequest,
  postPath,
  isPostVisibleTo,
  isReplyPost,
  isPostChainVisibleTo,
  validatePostCreation,
  postPageMeta,
  injectPostMeta,
  MAX_CONTENT_LENGTH,
  JSON_BODY_LIMIT,
  canViewAuthorContent,
  followStatusForTarget,
  followStateFor,
  canRepostOrQuote,
  validateQuoteContent,
  validateReplyPolicy,
  canReplyUnderPolicy,
  replyPolicyLabel,
  isContentHiddenByRelation,
  validateBookmarkFolderName,
  normalizeHashtag,
  extractHashtags,
  extractMentions,
  shouldNotify,
  notificationTargetPath,
  notificationText,
  parseSearchQuery,
  escapeLikePattern,
  NOTIFICATION_TYPES,
  MAX_HASHTAGS_PER_POST,
  MAX_DIRECT_MESSAGE_LENGTH,
  validateCommunitySlug,
  validateCommunityInput,
  directMessageBlockReason,
  validateDirectMessage,
  canViewCommunity,
  canModerateCommunityMember,
  communityRoleLabel,
  MAX_POST_MEDIA,
  MAX_MEDIA_BYTES,
  normalizePostMediaInput,
  moveMediaItem,
  buildImageFilter,
  clampCropRect,
  cropRectForRatio,
  rotatedDimensions,
  IMAGE_FILTER_PRESETS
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
    assert.match(page.headers.get('content-security-policy'), /script-src 'self' https:\/\/challenges\.cloudflare\.com;/);
    assert.match(page.headers.get('content-security-policy'), /frame-src https:\/\/challenges\.cloudflare\.com;/);
    assert.equal(page.headers.get('x-frame-options'), 'DENY');
    assert.equal(page.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
    for (const { key, value } of headers) assert.equal(page.headers.get(key), value);
    const html = await page.text();
    assert.match(html, /src="\/initial-theme.js"/);
    assert.doesNotMatch(html, /<script>/i);
  }
  const url = origin + '/api/auth/logout';
  const response = await fetch(url, { method: 'POST', headers: { Origin: origin } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  const blocked = await fetch(url, { method: 'POST', headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.headers.has('set-cookie'), false);
  const invalid = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: '{' });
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

test('brand icon static assets install and remain available offline without caching API requests', async () => {
  const { readFile } = await import('node:fs/promises');
  const { runInNewContext } = await import('node:vm');
  const handlers = {};
  const cached = new Map();
  runInNewContext(await readFile(new URL('../public/sw.js', import.meta.url), 'utf8'), {
    URL, self: { addEventListener: (key, fn) => { handlers[key] = fn; }, location: { origin: 'https://example.test' },
      skipWaiting() {} },
    fetch: async () => { throw new Error('offline'); },
    caches: { open: async () => ({
      addAll: async (files) => files.forEach(path => cached.set(path, { path })),
      match: async (request) => cached.get(new URL(request.url).pathname)
    }) }
  });
  let task;
  handlers.install({ waitUntil: promise => { task = promise; } });
  await task;
  for (const path of ['/icons/icon-16.png', '/icons/icon-32.png', '/icons/icon-96.png', '/icons/icon-maskable-512.png']) {
    handlers.fetch({ request: { method: 'GET', url: 'https://example.test' + path }, respondWith: promise => { task = promise; } });
    assert.deepEqual(await task, { path });
  }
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

test('voter cookie: only server-signed ids verify, tampering is rejected', () => {
  const secret = 'test-voter-secret-0123456789abcdef';
  const id = '123e4567-e89b-42d3-a456-426614174000';
  const cookie = signVoterId(id, secret);
  assert.equal(verifyVoterCookie(cookie, secret), id);
  // Forged free-form id (the old client voterId attack) and tampered values.
  assert.equal(verifyVoterCookie(id, secret), null);
  assert.equal(verifyVoterCookie(`${id}.forged`, secret), null);
  assert.equal(verifyVoterCookie(signVoterId(id, 'another-secret'), secret), null);
  assert.equal(verifyVoterCookie(cookie.replace(id, '123e4567-e89b-42d3-a456-426614174001'), secret), null);
  assert.equal(verifyVoterCookie('', secret), null);
  assert.equal(verifyVoterCookie(undefined, secret), null);
});

test('vote rate-limit decision: generous ceilings, retry-after when exceeded', () => {
  const windowMs = 15 * 60 * 1000;
  const windowStart = rateWindowStart(1_700_000_000_000, windowMs);
  assert.equal(decideRateLimit({ hitCount: 60, limit: 60, windowStart, windowMs, nowMs: windowStart + 1000 }).allowed, true);
  const over = decideRateLimit({ hitCount: 61, limit: 60, windowStart, windowMs, nowMs: windowStart + 1000 });
  assert.equal(over.allowed, false);
  assert.ok(over.retryAfterSec > 0);
  assert.notEqual(rateLimitKey('poll-vote', 'ip:1.2.3.4'), rateLimitKey('poll-vote-post', 'ip:1.2.3.4:post:9'));
});

test('TOTP matches RFC vectors and accepts only the neighbouring window', () => {
  const secretBytes = Buffer.from('12345678901234567890', 'ascii');
  // RFC 4226 Appendix D.
  assert.equal(totpCode(secretBytes, 0), '755224');
  assert.equal(totpCode(secretBytes, 1), '287082');
  assert.equal(totpCode(secretBytes, 2), '359152');
  const base32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.deepEqual(decodeBase32(base32), secretBytes);
  // RFC 6238: T=59s is counter 1.
  assert.equal(verifyTotp(base32, '287082', 59000), 1);
  assert.equal(verifyTotp(base32, '755224', 59000), 0);
  assert.equal(verifyTotp(base32, '359152', 59000), 2);
  assert.equal(verifyTotp(base32, '000000', 59000), null);
  assert.equal(verifyTotp(base32, '28708', 59000), null);
  assert.equal(verifyTotp('not!base32', '287082', 59000), null);
});

test('optional anti-abuse config: absent is off, half-set fails closed in production', () => {
  assert.deepEqual(evaluateTurnstileConfig({}), { enabled: false, misconfigured: false, siteKey: null, blocked: false });
  const full = evaluateTurnstileConfig({ TURNSTILE_SITE_KEY: 'site', TURNSTILE_SECRET_KEY: 'secret' });
  assert.equal(full.enabled, true);
  assert.equal(full.siteKey, 'site');
  const halfDev = evaluateTurnstileConfig({ TURNSTILE_SITE_KEY: 'site' });
  assert.equal(halfDev.misconfigured, true);
  assert.equal(halfDev.blocked, false);
  assert.equal(halfDev.siteKey, null);
  assert.equal(evaluateTurnstileConfig({ TURNSTILE_SECRET_KEY: 'secret', VERCEL: '1' }).blocked, true);

  assert.deepEqual(evaluateTotpConfig({}), { enabled: false, invalid: false, blocked: false });
  assert.equal(evaluateTotpConfig({ ADMIN_TOTP_SECRET: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' }).enabled, true);
  const badDev = evaluateTotpConfig({ ADMIN_TOTP_SECRET: 'short' });
  assert.equal(badDev.invalid, true);
  assert.equal(badDev.blocked, false);
  assert.equal(evaluateTotpConfig({ ADMIN_TOTP_SECRET: '!!!', NODE_ENV: 'production' }).blocked, true);
});


test('reserved display names: impersonation lookalikes are rejected, ordinary names pass', () => {
  for (const name of [
    '3bot', '3Bot', 'مدونة 3bot', 'مدونة3bot!', 'مَدُونَة 3bot', 'مدونةـ3bot',
    'الإدارة', 'ادارة', 'Admin', 'administrator', 'المشرف', 'صاحب المدونة',
    'فريق 3bot', 'الحساب الرسمي', 'أهلًا بكم في مدونة 3bot'
  ]) {
    assert.equal(isReservedDisplayName(name), true, name);
  }
  for (const name of ['عبدالله', 'سارة محمد', 'محب الكتب', 'مدونتي الخاصة', 'أبو فهد', 'bot lover']) {
    assert.equal(isReservedDisplayName(name), false, name);
  }
  assert.equal(normalizeDisplayName('مَدُونَةـ 3bot!'), 'مدونه3bot');
  assert.equal(normalizeDisplayName(''), '');
});

test('ban state, report identity and reason validation', () => {
  assert.equal(isBannedUserRow({ isBanned: 1 }), true);
  assert.equal(isBannedUserRow({ is_banned: 1 }), true);
  assert.equal(isBannedUserRow({ isBanned: 0 }), false);
  assert.equal(isBannedUserRow(null), false);
  const byUser = reporterKeyFor({ userId: '7', voterId: 'v-1' });
  assert.match(byUser, /^[0-9a-f]{64}$/);
  assert.equal(byUser, reporterKeyFor({ userId: '7' }));
  assert.notEqual(byUser, reporterKeyFor({ voterId: 'v-1' }));
  assert.equal(reporterKeyFor({}), null);
  assert.equal(validateReportReason('  محتوى   مخالف '), 'محتوى مخالف');
  assert.equal(validateReportReason(''), null);
  assert.equal(validateReportReason('x'.repeat(501)), null);
  assert.equal(validateReportReason('x'.repeat(500)).length, 500);
});

test('audit entries clip reasons and never carry secrets or bodies', () => {
  const entry = buildAuditEntry({
    actor: 'admin', action: 'user.ban', targetType: 'user', targetId: 42,
    reason: 'r'.repeat(400)
  });
  assert.equal(entry.actor, 'admin');
  assert.equal(entry.targetId, '42');
  assert.equal(entry.reason.length, 300);
  assert.deepEqual(Object.keys(entry).sort(), ['action', 'actor', 'reason', 'targetId', 'targetType']);
  assert.equal(buildAuditEntry({ action: 'post.hide' }).actor, 'admin');
});

test('account export shape excludes hashes and includes posts and votes', () => {
  const payload = buildAccountExport({
    user: {
      id: 7, username: 'sara', display_name: 'سارة', bio: 'نبذة',
      avatar_url: null, created_at: new Date('2026-12-01T00:00:00Z'),
      password_hash: 'scrypt$secret', recovery_code_hash: 'scrypt$secret2'
    },
    posts: [{
      id: 9, post_type: 'poll', content: 'سؤال؟', media_url: null, is_hidden: 1,
      created_at: new Date('2026-12-02T00:00:00Z'),
      options: [{ id: 3, label: 'نعم', votes: 2 }]
    }],
    votes: [{ post_id: 11, option_id: 5, created_at: new Date('2026-12-03T00:00:00Z') }],
    exportedAt: new Date('2026-12-21T00:00:00Z')
  });
  assert.equal(payload.account.username, 'sara');
  assert.equal(payload.posts[0].isHidden, true);
  assert.equal(payload.posts[0].options[0].votes, 2);
  assert.equal(payload.votesCast[0].postId, '11');
  const serialized = JSON.stringify(payload);
  assert.equal(serialized.includes('scrypt'), false);
  assert.equal(isAccountDeleteConfirmed(ACCOUNT_DELETE_CONFIRMATION), true);
  assert.equal(isAccountDeleteConfirmed(' حذف حسابي '), true);
  assert.equal(isAccountDeleteConfirmed('حذف'), false);
  assert.equal(isAccountDeleteConfirmed(''), false);
});

test('public pages link the privacy policy and settings expose export/delete', async (t) => {
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((resolve) => server.once('listening', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  for (const path of ['/', '/login', '/register', '/recover', '/settings', '/privacy.html']) {
    const page = await fetch(origin + path);
    assert.equal(page.status, 200, path);
    const html = await page.text();
    assert.match(html, /href="\/privacy\.html"/, path);
  }
  const settings = await (await fetch(origin + '/settings')).text();
  assert.match(settings, /id="exportData"/);
  assert.match(settings, /id="deleteAccountForm"/);
  const privacy = await (await fetch(origin + '/privacy.html')).text();
  for (const processor of ['Vercel', 'TiDB', 'Cloudflare R2', 'Google Fonts', 'Turnstile']) {
    assert.match(privacy, new RegExp(processor), processor);
  }
  assert.doesNotMatch(privacy, /Cloudinary/);
  assert.match(privacy, /25 ديسمبر 2026/);
});

test('404 selection: HTML for browser paths, JSON for api and JSON callers', () => {
  assert.equal(wantsHtmlNotFound('/no-such-page', 'text/html,application/xhtml+xml'), true);
  assert.equal(wantsHtmlNotFound('/api/nope', 'text/html'), false);
  assert.equal(wantsHtmlNotFound('/no-such-page', 'application/json'), false);
  assert.equal(wantsHtmlNotFound('/no-such-page', ''), false);
  assert.equal(wantsHtmlNotFound('/no-such-page', undefined), false);
});

test('robots and sitemap builders produce the public map', () => {
  const robots = buildRobotsTxt();
  assert.match(robots, /Allow: \//);
  assert.match(robots, /Disallow: \/admin/);
  assert.match(robots, /Disallow: \/api\//);
  assert.match(robots, /Disallow: \/settings/);
  assert.match(robots, /Sitemap: https:\/\/blog\.3bot\.dev\/sitemap\.xml/);
  const xml = buildSitemapXml([
    ...baseSitemapEntries(),
    { path: '/u/sara#post-9', lastmod: '2026-12-21' },
    { path: '/u/a&b' }
  ]);
  assert.match(xml, /<loc>https:\/\/blog\.3bot\.dev\/<\/loc>/);
  assert.match(xml, /privacy\.html/);
  assert.match(xml, /\/u\/sara#post-9/);
  assert.match(xml, /<lastmod>2026-12-21<\/lastmod>/);
  assert.match(xml, /a&amp;b/);
});

test('public polish routes and share tags serve without a database', async (t) => {
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((resolve) => server.once('listening', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;

  const robots = await fetch(origin + '/robots.txt');
  assert.equal(robots.status, 200);
  assert.match(await robots.text(), /Sitemap:/);

  const sitemap = await fetch(origin + '/sitemap.xml');
  assert.equal(sitemap.status, 200);
  const xml = await sitemap.text();
  assert.match(xml, /<urlset/);
  assert.match(xml, /privacy\.html/);

  const favicon = await fetch(origin + '/favicon.ico');
  assert.equal(favicon.status, 200);
  assert.ok((await favicon.arrayBuffer()).byteLength > 0);

  const missingHtml = await fetch(origin + '/no-such-page', { headers: { Accept: 'text/html' } });
  assert.equal(missingHtml.status, 404);
  assert.match(await missingHtml.text(), /الصفحة غير موجودة/);

  const missingJson = await fetch(origin + '/no-such-page', { headers: { Accept: 'application/json' } });
  assert.equal(missingJson.status, 404);
  assert.deepEqual(await missingJson.json(), { error: 'الصفحة غير موجودة.' });

  for (const path of ['/', '/login', '/privacy.html']) {
    const html = await (await fetch(origin + path)).text();
    assert.match(html, /property="og:title"/, path);
    assert.match(html, /name="twitter:card"/, path);
    assert.match(html, /href="\/favicon\.ico"/, path);
    assert.match(html, /name="theme-color"/, path);
  }
  const home = await (await fetch(origin + '/')).text();
  assert.match(home, /rel="canonical" href="https:\/\/blog\.3bot\.dev\/"/);
  assert.doesNotMatch(home, /غير محدود/);
});

test('post cursor round-trips and rejects malformed values', () => {
  const cursor = encodePostCursor(new Date('2026-12-21T08:00:00.000Z'), '42');
  assert.deepEqual(decodePostCursor(cursor), { createdAtMs: Date.parse('2026-12-21T08:00:00.000Z'), id: '42', kind: 'post' });
  const repostCursor = encodePostCursor(new Date('2026-12-21T08:00:00.000Z'), '7', 'repost');
  assert.deepEqual(decodePostCursor(repostCursor), { createdAtMs: Date.parse('2026-12-21T08:00:00.000Z'), id: '7', kind: 'repost' });
  assert.equal(encodePostCursor('not-a-date', '42'), null);
  assert.equal(encodePostCursor(new Date(), 'x'), null);
  for (const bad of ['', null, '!!!', Buffer.from('{"c":"x","i":"1"}').toString('base64url'),
    Buffer.from('{"c":1,"i":"1 OR 1=1"}').toString('base64url'), 'a'.repeat(300)]) {
    assert.equal(decodePostCursor(bad), null);
  }
});

test('page limit defaults, clamps and rejects invalid values', () => {
  assert.equal(parsePageLimit(undefined, 60, 100), 60);
  assert.equal(parsePageLimit('', 60, 100), 60);
  assert.equal(parsePageLimit('20', 60, 100), 20);
  assert.equal(parsePageLimit('500', 60, 100), 100);
  assert.equal(parsePageLimit('0', 60, 100), null);
  assert.equal(parsePageLimit('-3', 60, 100), null);
  assert.equal(parsePageLimit('1.5', 60, 100), null);
  assert.equal(parsePageLimit('abc', 60, 100), null);
});

test('excerpt truncates long content by code points only', () => {
  assert.deepEqual(excerptContent('قصير'), { text: 'قصير', truncated: false });
  const long = excerptContent('أ'.repeat(1500));
  assert.equal(long.truncated, true);
  assert.equal([...long.text].length, 1000);
  assert.equal(excerptContent(null).text, '');
});

test('legacy cloudinary references stay hidden behind the gateway and resolve to no R2 key', () => {
  const legacy = 'https://res.cloudinary.com/demo/image/upload/v123/3bot-blog/posts/abc.jpg';
  const legacyClip = 'https://res.cloudinary.com/demo/video/upload/v9/3bot-blog/posts/clip.mp4';
  // Serializers never emit the storage link: only an opaque gateway ref.
  for (const stored of [legacy, legacyClip]) {
    assert.equal(isGatewayMediaUrl(stored), true);
    const gateway = mediaGatewayUrl(stored);
    assert.match(gateway, /^\/media\/[0-9a-f]{64}\?v=orig$/);
    assert.ok(!gateway.includes('cloudinary') && !gateway.includes('3bot-blog/posts'));
    assert.ok(!absoluteMediaUrl(stored).includes('cloudinary'));
    // No R2 key behind it, so the gateway answers 404 without proxying.
    assert.equal(r2KeyFromStoredUrl(stored), null);
  }
  // No transformed derivatives exist any more; clients use the original.
  assert.equal(mediaDisplayGatewayUrl(legacy, 'image'), null);
  assert.equal(mediaPosterGatewayUrl(legacyClip), null);
  const avatar = avatarGatewayUrls(legacy);
  assert.match(avatar.avatarUrl, /^\/media\/[0-9a-f]{64}\?v=orig$/);
  assert.equal(avatar.avatarDisplayUrl, null);
});

test('cloudinary is fully removed from code, dependencies and CSP', async () => {
  const { readFile } = await import('node:fs/promises');
  const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');
  const [server, appJs, settingsJs, pkg, lock, vercel, envExample] = await Promise.all([
    read('../server.js'), read('../public/app.js'), read('../public/settings.js'),
    read('../package.json'), read('../package-lock.json'), read('../vercel.json'),
    read('../.env.example')
  ]);
  for (const source of [server, appJs, settingsJs, pkg, lock, vercel, envExample]) {
    assert.doesNotMatch(source, /CLOUDINARY_|api\.cloudinary\.com|uploadMediaToCloudinary|from 'cloudinary'|"cloudinary":/);
  }
  assert.doesNotMatch(vercel, /cloudinary/);
  assert.doesNotMatch(appJs + settingsJs, /cloudinary/i);
  assert.equal(JSON.parse(pkg).version, '2.17.1');
});

test('short alt text collapses whitespace and caps length', () => {
  assert.equal(shortAltText('  مرحبا\nبالعالم  '), 'مرحبا بالعالم');
  assert.equal(shortAltText(''), 'صورة منشورة');
  assert.ok([...shortAltText('أ'.repeat(300))].length <= 120);
});


const R2_TEST_ENV = {
  R2_ACCOUNT_ID: 'testaccount',
  R2_ACCESS_KEY_ID: 'TESTACCESSKEY',
  R2_SECRET_ACCESS_KEY: 'test-secret-not-real',
  R2_BUCKET: '3bot-blog-media',
  R2_PUBLIC_URL: 'https://pub-test.r2.dev'
};

test('R2 is the only media provider: four credential vars, public URL optional, no fallback', () => {
  assert.equal(isR2Configured(R2_TEST_ENV), true);
  const { R2_PUBLIC_URL, ...withoutPublic } = R2_TEST_ENV;
  assert.equal(isR2Configured(withoutPublic), true, 'gateway display needs no public-read domain');
  assert.equal(mediaProvider(withoutPublic), 'r2');
  assert.equal(mediaProvider(R2_TEST_ENV), 'r2');
  const partial = { ...R2_TEST_ENV, R2_BUCKET: '' };
  assert.equal(isR2Configured(partial), false);
  assert.equal(mediaProvider(partial), null, 'partial R2 config means uploads are unavailable');
  assert.equal(mediaProvider({ CLOUDINARY_CLOUD_NAME: 'c', CLOUDINARY_API_KEY: 'k', CLOUDINARY_API_SECRET: 's' }), null, 'legacy provider env vars no longer enable uploads');
  assert.equal(mediaProvider({}), null);
});

test('R2 object keys carry the owner prefix and a type-matched extension', () => {
  const uuid = '123e4567-e89b-12d3-a456-426614174000';
  assert.equal(r2ObjectKey('user:7', 'image', 'image/png', uuid), `posts/user-7/${uuid}.png`);
  assert.equal(r2ObjectKey('admin', 'video', 'video/mp4', uuid), `posts/admin/${uuid}.mp4`);
  assert.equal(r2ObjectKey('user:7', 'image', 'video/mp4', uuid), null);
  assert.equal(r2ObjectKey('user:7', 'image', 'image/svg+xml', uuid), null);
  assert.equal(r2PublicUrl(`posts/user-7/${uuid}.png`, R2_TEST_ENV),
    `https://pub-test.r2.dev/posts/user-7/${uuid}.png`);
  assert.equal(isOwnedR2Asset(`https://pub-test.r2.dev/posts/user-7/${uuid}.png`, `r2:posts/user-7/${uuid}.png`, 'image', R2_TEST_ENV), true);
  assert.equal(isOwnedR2Asset('https://evil.example/x.png', `r2:posts/user-7/${uuid}.png`, 'image', R2_TEST_ENV), false);
  assert.equal(isOwnedR2Asset(`https://pub-test.r2.dev/posts/user-7/${uuid}.png`, `r2:posts/user-7/${uuid}.png`, 'video', R2_TEST_ENV), false);
  // New uploads store the canonical r2:// form, never a public link.
  assert.equal(r2StoredUrl(`posts/user-7/${uuid}.png`), `r2://posts/user-7/${uuid}.png`);
  assert.equal(isOwnedR2Asset(`r2://posts/user-7/${uuid}.png`, `r2:posts/user-7/${uuid}.png`, 'image', R2_TEST_ENV), true);
  assert.equal(r2KeyFromStoredUrl(`r2://posts/user-7/${uuid}.png`, R2_TEST_ENV), `posts/user-7/${uuid}.png`);
  assert.equal(r2KeyFromStoredUrl(`https://pub-test.r2.dev/posts/user-7/${uuid}.png`, R2_TEST_ENV), `posts/user-7/${uuid}.png`);
  assert.equal(r2KeyFromStoredUrl('https://evil.example/posts/user-7/x.png', R2_TEST_ENV), null);
  assert.equal(r2KeyFromStoredUrl('https://pub-test.r2.dev/other/x.png', R2_TEST_ENV), null);
});

test('R2 SigV4 presigned PUT and signed HEAD are deterministic and scoped', () => {
  const now = new Date('2026-12-21T00:00:00Z');
  const key = 'posts/user-7/123e4567-e89b-12d3-a456-426614174000.png';
  const url = r2PresignedPutUrl({ key, contentType: 'image/png', now, env: R2_TEST_ENV });
  assert.ok(url.startsWith(`https://testaccount.r2.cloudflarestorage.com/3bot-blog-media/${key}?`));
  assert.match(url, /X-Amz-Algorithm=AWS4-HMAC-SHA256/);
  assert.match(url, /X-Amz-Expires=600/);
  assert.match(url, /X-Amz-SignedHeaders=host(&|$)/);
  assert.doesNotMatch(url, /content-type/);
  assert.match(url, /X-Amz-Signature=[0-9a-f]{64}$/);
  assert.equal(url, r2PresignedPutUrl({ key, contentType: 'image/png', now, env: R2_TEST_ENV }));
  // Content-Type is not signed (host only), so it does not change the URL;
  // the stored type is enforced by the signed HEAD check before attaching.
  assert.equal(url, r2PresignedPutUrl({ key, contentType: 'image/jpeg', now, env: R2_TEST_ENV }));
  const head = r2SignedRequest({ method: 'HEAD', key, now, env: R2_TEST_ENV });
  assert.equal(head.url, `https://testaccount.r2.cloudflarestorage.com/3bot-blog-media/${key}`);
  assert.match(head.headers.Authorization, /^AWS4-HMAC-SHA256 Credential=TESTACCESSKEY\/20261221\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
  assert.equal(r2PresignedPutUrl({ key, contentType: 'image/png', now, env: {} }), null);
  const get = r2PresignedGetUrl({ key, now, env: R2_TEST_ENV });
  assert.ok(get.startsWith(`https://testaccount.r2.cloudflarestorage.com/3bot-blog-media/${key}?`));
  assert.match(get, /X-Amz-Expires=120/);
  assert.match(get, /X-Amz-Signature=[0-9a-f]{64}$/);
  assert.notEqual(get, url, 'GET signature differs from PUT');
  assert.equal(r2PresignedGetUrl({ key, now, env: {} }), null);
});

test('media gateway urls hide storage links and keep foreign urls untouched', () => {
  const r2 = 'https://pub-test.r2.dev/posts/user-7/123e4567-e89b-12d3-a456-426614174000.png';
  const gateway = mediaGatewayUrl(r2, 'orig', R2_TEST_ENV);
  assert.match(gateway, /^\/media\/[0-9a-f]{64}\?v=orig$/);
  assert.ok(!gateway.includes('r2.dev') && !gateway.includes('posts/'));
  assert.equal(mediaAssetRef(r2).length, 64);
  assert.equal(mediaGatewayUrl(`r2://posts/user-7/123e4567-e89b-12d3-a456-426614174000.png`), mediaGatewayUrl(`r2://posts/user-7/123e4567-e89b-12d3-a456-426614174000.png`, 'orig'));
  assert.equal(mediaDisplayGatewayUrl(r2, 'image'), null, 'R2 has no display derivative');
  assert.equal(mediaPosterGatewayUrl(r2), null);
  assert.equal(mediaGatewayUrl('https://cdn.test/x.jpg'), 'https://cdn.test/x.jpg');
  assert.equal(mediaGatewayUrl(null), null);
  assert.match(mediaGatewayUrl(r2, 'bogus', R2_TEST_ENV), /\?v=orig$/);
});

test('media access decision: public opens, protected/private/DM need permission', () => {
  const chain = (over = {}) => [{ isHidden: 0, authorBanned: 0, authorProtected: 0, ...over }];
  const postRef = (viewerChain, publicChain) => ({ kind: 'post', chain: viewerChain, publicChain });
  const anon = { userId: null, isAdmin: false };
  // Public post: anonymous holder opens, cacheable.
  assert.deepEqual(
    (({ allowed, isPublic }) => ({ allowed, isPublic }))(decideMediaAccess([postRef(chain(), chain())], anon)),
    { allowed: true, isPublic: true });
  // Protected author: stranger and anonymous denied; approved follower and owner allowed, never public.
  const protectedPublic = chain({ authorProtected: 1 });
  assert.equal(decideMediaAccess([postRef(protectedPublic, protectedPublic)], anon).allowed, false);
  assert.equal(decideMediaAccess([postRef(protectedPublic, protectedPublic)], { userId: '9' }).allowed, false);
  const follower = decideMediaAccess(
    [postRef(chain({ authorProtected: 1, isApprovedFollower: true }), protectedPublic)], { userId: '9' });
  assert.equal(follower.allowed, true);
  assert.equal(follower.isPublic, false);
  assert.equal(decideMediaAccess(
    [postRef(chain({ authorProtected: 1, isOwner: true }), protectedPublic)], { userId: '7' }).allowed, true);
  // Private community: non-member denied even as approved follower; member allowed.
  const privateRow = { communityId: 5, communityVisibility: 'private', communityHidden: 0 };
  assert.equal(decideMediaAccess(
    [postRef(chain({ ...privateRow, isApprovedFollower: true }), chain(privateRow))], { userId: '9' }).allowed, false);
  assert.equal(decideMediaAccess(
    [postRef(chain({ ...privateRow, viewerIsCommunityMember: 1 }), chain(privateRow))], { userId: '9' }).allowed, true);
  // Hidden post: owner/admin only.
  assert.equal(decideMediaAccess([postRef(chain({ isHidden: 1 }), chain({ isHidden: 1 }))], anon).allowed, false);
  assert.equal(decideMediaAccess([postRef(chain({ isHidden: 1 }), chain({ isHidden: 1 }))], { isAdmin: true }).allowed, true);
  // DM: participants only; admin session alone and strangers denied.
  const dm = { kind: 'dm', senderId: 7, recipientId: 8 };
  assert.equal(decideMediaAccess([dm], { userId: '7' }).allowed, true);
  assert.equal(decideMediaAccess([dm], { userId: '8' }).allowed, true);
  assert.equal(decideMediaAccess([dm], { userId: '9' }).allowed, false);
  assert.equal(decideMediaAccess([dm], anon).allowed, false);
  assert.equal(decideMediaAccess([dm], { userId: null, isAdmin: true }).allowed, false);
  assert.equal(decideMediaAccess([dm], { userId: '7' }).isPublic, false);
  // Avatar identity stays public unless banned; admin may still open.
  assert.deepEqual(
    (({ allowed, isPublic }) => ({ allowed, isPublic }))(decideMediaAccess([{ kind: 'avatar', ownerBanned: false }], anon)),
    { allowed: true, isPublic: true });
  assert.equal(decideMediaAccess([{ kind: 'avatar', ownerBanned: true }], anon).allowed, false);
  assert.equal(decideMediaAccess([{ kind: 'avatar', ownerBanned: true }], { isAdmin: true }).allowed, true);
  // Same asset referenced publicly and in a DM: the public reference governs.
  const shared = decideMediaAccess([dm, postRef(chain(), chain())], anon);
  assert.equal(shared.allowed, true);
  assert.equal(shared.isPublic, true);
  assert.equal(decideMediaAccess([], anon).allowed, false);
  assert.equal(decideMediaAccess([postRef(null, null)], { userId: '7' }).allowed, false);
});

test('R2 HEAD evaluation enforces type and the 25MB cap', () => {
  assert.deepEqual(evaluateR2Head({ contentLength: '1024', contentType: 'image/png' }, 'image'), { ok: true, reason: null });
  assert.equal(evaluateR2Head({ contentLength: String(26 * 1024 * 1024), contentType: 'image/png' }, 'image').reason, 'too_large');
  assert.equal(evaluateR2Head({ contentLength: '10', contentType: 'text/html' }, 'image').reason, 'format');
  assert.equal(evaluateR2Head({ contentLength: '10', contentType: 'video/mp4' }, 'image').reason, 'format');
  assert.equal(evaluateR2Head({}, 'image').reason, 'missing');
});


test('single post page: path, visibility and meta injection', () => {
  assert.equal(postPath(42), '/p/42');
  assert.equal(postPath('42'), '/p/42');
  assert.equal(postPath('abc'), null);
  assert.equal(postPath(''), null);
  assert.equal(isPostVisibleTo({ isHidden: 0, authorBanned: 0 }), true);
  assert.equal(isPostVisibleTo({ isHidden: 1, authorBanned: 0 }), false);
  assert.equal(isPostVisibleTo({ isHidden: 1, authorBanned: 0 }, { isOwner: true }), true);
  assert.equal(isPostVisibleTo({ isHidden: 0, authorBanned: 1 }), false);
  assert.equal(isPostVisibleTo({ isHidden: 0, authorBanned: 1 }, { isAdmin: true }), true);
  assert.equal(isPostVisibleTo(null), false);

  const meta = postPageMeta({
    id: '7', type: 'image', content: 'صورة <script>alert(1)</script> جميلة',
    mediaUrl: 'https://pub-x.r2.dev/posts/user-1/a.jpg',
    author: { displayName: 'عبدالله', username: 'dyoth' }
  });
  assert.equal(meta.url, 'https://blog.3bot.dev/p/7');
  assert.match(meta.image, /^https:\/\/blog\.3bot\.dev\/media\/[0-9a-f]{64}\?v=orig$/, 'OG image goes through the gateway, not the storage link');
  assert.match(meta.title, /مدونة/);

  const html = '<title>old</title><meta name="description" content="d" />'
    + '<link rel="canonical" href="https://3bot-blog.vercel.app/" />'
    + '<meta property="og:type" content="website" /><meta property="og:title" content="t" />'
    + '<meta property="og:description" content="d" /><meta property="og:url" content="u" />'
    + '<meta property="og:image" content="i" /><meta name="twitter:card" content="summary" />'
    + '<meta name="twitter:title" content="t" /><meta name="twitter:description" content="d" />'
    + '<meta name="twitter:image" content="i" />';
  const injected = injectPostMeta(html, meta);
  assert.match(injected, /\/p\/7/);
  assert.match(injected, /summary_large_image/);
  assert.doesNotMatch(injected, /<script>alert/);
  assert.match(injected, /&lt;script&gt;/);
});

test('replies: validation, chain visibility and export split', () => {
  // Replies accept text/image/video, never a poll; text replies need text.
  assert.equal(validatePostCreation('text', 'رد', { isReply: true }), null);
  assert.equal(validatePostCreation('image', '', { isReply: true }), null);
  assert.equal(validatePostCreation('video', 'وصف', { isReply: true }), null);
  assert.match(validatePostCreation('poll', 'سؤال؟', { isReply: true }), /نص أو صورة أو فيديو/);
  assert.match(validatePostCreation('text', '  ', { isReply: true }), /نص الرد/);
  assert.equal(validatePostCreation('poll', 'سؤال؟'), null);
  assert.match(validatePostCreation('bogus', 'x'), /غير صالح/);
  assert.match(validatePostCreation('text', 'x'.repeat(1000001), { isReply: true }), /أطول/);

  assert.equal(isReplyPost({ parentPostId: '5' }), true);
  assert.equal(isReplyPost({ parent_post_id: 5 }), true);
  assert.equal(isReplyPost({ parentPostId: null }), false);
  assert.equal(isReplyPost(null), false);

  const visible = { isHidden: 0, authorBanned: 0 };
  assert.equal(isPostChainVisibleTo([visible, visible]), true);
  // A hidden or banned ancestor hides the whole branch below it.
  assert.equal(isPostChainVisibleTo([visible, { isHidden: 1, authorBanned: 0 }]), false);
  assert.equal(isPostChainVisibleTo([visible, { isHidden: 0, authorBanned: 1 }]), false);
  assert.equal(isPostChainVisibleTo([visible, { isHidden: 1, authorBanned: 0, isOwner: true }]), true);
  assert.equal(isPostChainVisibleTo([visible, { isHidden: 1, authorBanned: 0 }], { isAdmin: true }), true);
  assert.equal(isPostChainVisibleTo([]), false);

  const payload = buildAccountExport({
    user: { id: 7, username: 'sara', display_name: 'سارة', created_at: new Date('2026-12-01T00:00:00Z') },
    posts: [
      { id: 9, parentPostId: null, type: 'text', content: 'منشور', createdAt: new Date('2026-12-02T00:00:00Z') },
      { id: 10, parentPostId: '9', type: 'image', content: 'رد بصورة', mediaUrl: 'https://x/y.jpg', createdAt: new Date('2026-12-03T00:00:00Z') }
    ],
    exportedAt: new Date('2026-12-22T00:00:00Z')
  });
  assert.equal(payload.posts.length, 1);
  assert.equal(payload.posts[0].parentPostId, null);
  assert.equal(payload.replies.length, 1);
  assert.equal(payload.replies[0].id, '10');
  assert.equal(payload.replies[0].parentPostId, '9');
});


test('social: protected visibility, follow states and repost/quote bans', () => {
  // Public content is visible to everyone; protected content only to the
  // owner, the admin, and approved followers.
  assert.equal(canViewAuthorContent({ isProtected: false }), true);
  assert.equal(canViewAuthorContent({ isProtected: true }), false);
  assert.equal(canViewAuthorContent({ isProtected: true, isOwner: true }), true);
  assert.equal(canViewAuthorContent({ isProtected: true, isAdmin: true }), true);
  assert.equal(canViewAuthorContent({ isProtected: true, isApprovedFollower: true }), true);

  const protectedPost = { isHidden: 0, authorBanned: 0, authorProtected: 1 };
  assert.equal(isPostVisibleTo(protectedPost), false);
  assert.equal(isPostVisibleTo(protectedPost, { isApprovedFollower: true }), true);
  assert.equal(isPostVisibleTo(protectedPost, { isOwner: true }), true);
  assert.equal(isPostVisibleTo(protectedPost, { isAdmin: true }), true);
  // A protected ancestor hides the reply branch below it.
  const visible = { isHidden: 0, authorBanned: 0, authorProtected: 0 };
  assert.equal(isPostChainVisibleTo([visible, protectedPost]), false);
  assert.equal(isPostChainVisibleTo([visible, { ...protectedPost, isApprovedFollower: true }]), true);
  assert.equal(isPostChainVisibleTo([{ ...protectedPost, isApprovedFollower: true }, visible]), true);

  // Following a protected account is a pending request, never instant.
  assert.equal(followStatusForTarget(true), 'pending');
  assert.equal(followStatusForTarget(false), 'approved');
  assert.equal(followStateFor({ isSelf: true, status: 'approved' }), 'self');
  assert.equal(followStateFor({ status: 'approved' }), 'following');
  assert.equal(followStateFor({ status: 'pending' }), 'pending');
  assert.equal(followStateFor({}), 'none');

  // Protected posts can never be reposted/quoted, by anyone; replies,
  // hidden and banned posts cannot either.
  assert.equal(canRepostOrQuote(visible), true);
  assert.equal(canRepostOrQuote(protectedPost), false);
  assert.equal(canRepostOrQuote({ ...visible, parentPostId: '5' }), false);
  assert.equal(canRepostOrQuote({ ...visible, isHidden: 1 }), false);
  assert.equal(canRepostOrQuote({ ...visible, authorBanned: 1 }), false);
  assert.equal(canRepostOrQuote(null), false);

  assert.match(validateQuoteContent(''), /تعليقك/);
  assert.match(validateQuoteContent('   '), /تعليقك/);
  assert.equal(validateQuoteContent('تعليق'), null);
  assert.match(validateQuoteContent('x'.repeat(1000001)), /أطول/);
});

test('content limit is one million characters with a capped JSON body', () => {
  assert.equal(MAX_CONTENT_LENGTH, 1000000);
  assert.equal(JSON_BODY_LIMIT, '8mb');
  assert.equal(validatePostCreation('text', 'أ'.repeat(1000000)), null);
  assert.match(validatePostCreation('text', 'أ'.repeat(1000001)), /أطول/);
  assert.equal(validatePostCreation('text', 'أ'.repeat(1000000), { isReply: true }), null);
});

test('social export includes likes, reposts, follows and protection flag', () => {
  const payload = buildAccountExport({
    user: { id: 7, username: 'sara', display_name: 'سارة', is_protected: 1, created_at: new Date('2026-12-01T00:00:00Z') },
    posts: [{ id: 9, parentPostId: null, quotedPostId: '4', type: 'text', content: 'اقتباس', createdAt: new Date('2026-12-02T00:00:00Z') }],
    social: {
      likes: [{ post_id: 3, created_at: new Date('2026-12-03T00:00:00Z') }],
      reposts: [{ post_id: 5, created_at: new Date('2026-12-04T00:00:00Z') }],
      following: [{ username: 'omar', status: 'pending', created_at: new Date('2026-12-05T00:00:00Z') }],
      followers: [{ username: 'nora', status: 'approved', created_at: new Date('2026-12-06T00:00:00Z') }]
    },
    exportedAt: new Date('2026-12-22T00:00:00Z')
  });
  assert.equal(payload.account.isProtected, true);
  assert.equal(payload.posts[0].quotedPostId, '4');
  assert.equal(payload.likes[0].postId, '3');
  assert.equal(payload.reposts[0].postId, '5');
  assert.deepEqual(payload.following[0].status, 'pending');
  assert.equal(payload.followers[0].username, 'nora');
});


test('mute/block: relation hiding applies to viewer only, admin sees all', () => {
  const post = { isHidden: 0, authorBanned: 0, authorProtected: 0 };
  assert.equal(isPostVisibleTo(post, { isMuted: true }), false);
  assert.equal(isPostVisibleTo(post, { isBlockedEither: true }), false);
  assert.equal(isPostVisibleTo(post, { isMuted: true, isAdmin: true }), true);
  assert.equal(isPostVisibleTo(post, { isBlockedEither: true, isAdmin: true }), true);
  assert.equal(isPostVisibleTo(post, { isMuted: true, isOwner: true }), true);
  assert.equal(isContentHiddenByRelation({ isMuted: true }), true);
  assert.equal(isContentHiddenByRelation({ isBlockedEither: true, isAdmin: true }), false);
  assert.equal(isContentHiddenByRelation({}), false);
  // A muted/blocked ancestor hides the branch; ignoreMute (bookmarks and
  // deliberate interactions) keeps mute from hiding but block still does.
  const mutedAncestor = { ...post, authorMutedByViewer: 1 };
  const blockedAncestor = { ...post, authorBlockedEither: 1 };
  assert.equal(isPostChainVisibleTo([post, mutedAncestor]), false);
  assert.equal(isPostChainVisibleTo([post, mutedAncestor], { ignoreMute: true }), true);
  assert.equal(isPostChainVisibleTo([post, blockedAncestor], { ignoreMute: true }), false);
  assert.equal(isPostChainVisibleTo([post, blockedAncestor], { isAdmin: true }), true);
});

test('reply control: policy validation and who may reply', () => {
  assert.equal(validateReplyPolicy(undefined), 'everyone');
  assert.equal(validateReplyPolicy(''), 'everyone');
  assert.equal(validateReplyPolicy('following'), 'following');
  assert.equal(validateReplyPolicy('followers'), 'followers');
  assert.equal(validateReplyPolicy('none'), 'none');
  assert.equal(validateReplyPolicy('friends'), null);
  assert.equal(replyPolicyLabel('following'), 'من أتابعهم');
  assert.equal(replyPolicyLabel('bogus'), 'الكل');

  assert.equal(canReplyUnderPolicy('everyone', {}), true);
  assert.equal(canReplyUnderPolicy('none', {}), false);
  assert.equal(canReplyUnderPolicy('none', { isOwner: true }), true);
  assert.equal(canReplyUnderPolicy('none', { isAdmin: true }), true);
  // 'following' = people the author follows; 'followers' = approved
  // followers of the author. The two directions are not interchangeable.
  assert.equal(canReplyUnderPolicy('following', { authorFollowsReplier: true }), true);
  assert.equal(canReplyUnderPolicy('following', { replierFollowsAuthor: true }), false);
  assert.equal(canReplyUnderPolicy('followers', { replierFollowsAuthor: true }), true);
  assert.equal(canReplyUnderPolicy('followers', { authorFollowsReplier: true }), false);
});

test('bookmarks: folder names and export shape', () => {
  assert.equal(validateBookmarkFolderName('  قراءة   لاحقًا '), 'قراءة لاحقًا');
  assert.equal(validateBookmarkFolderName(''), null);
  assert.equal(validateBookmarkFolderName('   '), null);
  assert.equal(validateBookmarkFolderName('x'.repeat(61)), null);
  assert.equal(validateBookmarkFolderName('x'.repeat(60)), 'x'.repeat(60));

  const payload = buildAccountExport({
    user: { id: 7, username: 'sara', display_name: 'سارة', created_at: new Date('2026-12-01T00:00:00Z') },
    posts: [{ id: 9, type: 'text', content: 'منشور', replyPolicy: 'followers', createdAt: new Date('2026-12-02T00:00:00Z') }],
    social: {
      muted: [{ username: 'omar', created_at: new Date('2026-12-03T00:00:00Z') }],
      blocked: [{ username: 'nora', created_at: new Date('2026-12-04T00:00:00Z') }],
      bookmarkFolders: [{ id: 2, name: 'قراءة', created_at: new Date('2026-12-05T00:00:00Z') }],
      bookmarks: [
        { post_id: 11, folder_id: 2, created_at: new Date('2026-12-06T00:00:00Z') },
        { post_id: 12, folder_id: null, created_at: new Date('2026-12-07T00:00:00Z') }
      ]
    },
    exportedAt: new Date('2026-12-22T00:00:00Z')
  });
  assert.equal(payload.posts[0].replyPolicy, 'followers');
  assert.equal(payload.muted[0].username, 'omar');
  assert.equal(payload.blocked[0].username, 'nora');
  assert.deepEqual(payload.bookmarkFolders[0], { id: '2', name: 'قراءة', createdAt: '2026-12-05T00:00:00.000Z' });
  assert.equal(payload.bookmarks[0].folderId, '2');
  assert.equal(payload.bookmarks[1].folderId, null);
});

test('hashtags: Arabic/Latin extraction, normalization, dedupe, cap', () => {
  assert.equal(normalizeHashtag('#Tech'), 'tech');
  assert.equal(normalizeHashtag('الإسلام'), 'الاسلام');
  assert.equal(normalizeHashtag('الاِسْلَام'), 'الاسلام');
  assert.equal(normalizeHashtag('café'), 'cafe');
  assert.equal(normalizeHashtag('#123'), null);
  assert.equal(normalizeHashtag('#___'), null);
  assert.equal(normalizeHashtag(''), null);
  assert.equal(normalizeHashtag('x'.repeat(51)), null);
  assert.equal(normalizeHashtag('وسم_2026'), 'وسم_2026');

  assert.deepEqual(
    extractHashtags('أحب #تقنية و #Tech و #تقنية مجددًا و #الاِسلام'),
    ['تقنية', 'tech', 'الاسلام']
  );
  // Glued to a word, doubled, or inside a URL fragment: not tags.
  assert.deepEqual(extractHashtags('a#b ##x https://example.com/#frag'), []);
  assert.deepEqual(extractHashtags('#123 #_ #وسم!'), ['وسم']);
  assert.deepEqual(extractHashtags('بلا وسوم'), []);
  assert.deepEqual(extractHashtags(null), []);
  const many = Array.from({ length: 15 }, (_, i) => `#tag${i}`).join(' ');
  assert.equal(extractHashtags(many).length, MAX_HASHTAGS_PER_POST);
});

test('mentions: extraction, boundaries, no truncation into another user', () => {
  assert.deepEqual(extractMentions('مرحبًا @Sara و @omar_1 و @sara'), ['sara', 'omar_1']);
  assert.deepEqual(extractMentions('mail@example.com و a@b'), []);
  assert.deepEqual(extractMentions('@ab قصير'), []);
  assert.deepEqual(extractMentions(`@${'a'.repeat(31)} طويل`), []);
  assert.deepEqual(extractMentions('@@sara'), []);
  assert.deepEqual(extractMentions(null), []);
  const many = Array.from({ length: 12 }, (_, i) => `@user${i}`).join(' ');
  assert.equal(extractMentions(many).length, 10);
});

test('notifications: who is notified, targets, labels, future DM type', () => {
  assert.equal(shouldNotify({ recipientId: 2, actorId: 1 }), true);
  assert.equal(shouldNotify({ recipientId: 1, actorId: 1 }), false);
  assert.equal(shouldNotify({ recipientId: 2, actorId: 1, recipientMutedActor: true }), false);
  assert.equal(shouldNotify({ recipientId: 2, actorId: 1, blockedEither: true }), false);
  assert.equal(shouldNotify({ recipientId: 2, actorId: 1, recipientBanned: true }), false);
  assert.equal(shouldNotify({ recipientId: 2, actorId: 1, actorBanned: true }), false);
  assert.equal(shouldNotify({ recipientId: 2, actorId: null }), true);
  assert.equal(shouldNotify({ recipientId: null, actorId: 1 }), false);
  assert.ok(NOTIFICATION_TYPES.includes('direct_message'));

  assert.equal(notificationTargetPath({ type: 'like', postId: '42' }), '/p/42');
  assert.equal(notificationTargetPath({ type: 'mention', postId: '7' }), '/p/7');
  assert.equal(notificationTargetPath({ type: 'follow', actorUsername: 'sara' }), '/u/sara');
  assert.equal(notificationTargetPath({ type: 'follow_request', actorUsername: 'sara' }), '/settings');
  assert.equal(notificationTargetPath({ type: 'direct_message' }), '/messages');
  assert.match(notificationText('reply', 'سارة'), /سارة/);
  assert.match(notificationText('mention', null), /مدونة/);
});

test('search query parsing and LIKE escaping', () => {
  assert.deepEqual(parseSearchQuery('#تقنية'), { kind: 'hashtag', query: '#تقنية', tag: 'تقنية' });
  assert.deepEqual(parseSearchQuery('  #Tech  '), { kind: 'hashtag', query: '#Tech', tag: 'tech' });
  assert.deepEqual(parseSearchQuery('كلمة بحث'), { kind: 'text', query: 'كلمة بحث', tag: null });
  assert.equal(parseSearchQuery(''), null);
  assert.equal(parseSearchQuery('x'), null);
  assert.equal(parseSearchQuery('#123'), null);
  assert.equal(parseSearchQuery('x'.repeat(101)), null);
  assert.equal(escapeLikePattern('100%_\\'), '100\\%\\_\\\\');
});

test('export includes hashtags and notifications without content leak', () => {
  const payload = buildAccountExport({
    user: { id: 7, username: 'sara', display_name: 'سارة', created_at: new Date('2026-12-01T00:00:00Z') },
    posts: [{
      id: 9, type: 'text', content: 'منشور #تقنية', hashtags: ['تقنية'],
      createdAt: new Date('2026-12-02T00:00:00Z')
    }],
    social: {
      notifications: [{
        id: 3, type: 'mention', actorUsername: 'omar', postId: 9,
        readAt: null, createdAt: new Date('2026-12-03T00:00:00Z')
      }]
    },
    exportedAt: new Date('2026-12-22T00:00:00Z')
  });
  assert.deepEqual(payload.posts[0].hashtags, ['تقنية']);
  assert.deepEqual(payload.notifications[0], {
    id: '3', type: 'mention', actorUsername: 'omar', postId: '9',
    readAt: null, createdAt: '2026-12-03T00:00:00.000Z'
  });
  assert.match(buildRobotsTxt(), /Disallow: \/notifications/);
  assert.match(buildRobotsTxt(), /Disallow: \/search/);
});

test('direct messages: gate reasons, length, media, notification target', () => {
  assert.equal(directMessageBlockReason({}), null);
  assert.equal(directMessageBlockReason({ isSelf: true }), 'self');
  assert.equal(directMessageBlockReason({ senderBanned: true }), 'sender_banned');
  assert.equal(directMessageBlockReason({ recipientBanned: true }), 'recipient_banned');
  assert.equal(directMessageBlockReason({ blockedBySender: true }), 'blocked_by_sender');
  assert.equal(directMessageBlockReason({ blockedByRecipient: true }), 'blocked_by_recipient');
  assert.equal(directMessageBlockReason({ recipientProtected: true }), 'protected');
  assert.equal(directMessageBlockReason({
    recipientProtected: true, senderApprovedFollower: true
  }), null);
  assert.equal(directMessageBlockReason({
    recipientProtected: true, recipientFollowsSender: true
  }), null);
  assert.equal(validateDirectMessage('مرحبًا'), null);
  assert.equal(validateDirectMessage('', 'image'), null);
  assert.match(validateDirectMessage(''), /اكتب رسالة/);
  assert.match(validateDirectMessage('x'.repeat(MAX_DIRECT_MESSAGE_LENGTH + 1)), /أطول/);
  assert.match(validateDirectMessage('نص', 'audio'), /غير صالح/);
  assert.equal(
    notificationTargetPath({ type: 'direct_message', actorUsername: 'sara' }),
    '/messages/sara');
  assert.equal(notificationTargetPath({ type: 'direct_message' }), '/messages');
  // Notification text never carries message content.
  assert.equal(notificationText('direct_message', 'سارة'), 'أرسل لك سارة رسالة خاصة');
});

test('communities: slug/input validation, visibility, moderation hierarchy', () => {
  assert.equal(validateCommunitySlug('Tech-Talk_1'), 'tech-talk_1');
  assert.equal(validateCommunitySlug('ab'), null);
  assert.equal(validateCommunitySlug('-bad'), null);
  assert.equal(validateCommunitySlug('messages'), null);
  assert.equal(validateCommunitySlug('مجتمع'), null);
  assert.deepEqual(
    validateCommunityInput({ name: ' تقنية ', slug: 'Tech', description: ' وصف ', visibility: 'private' }),
    { name: 'تقنية', slug: 'tech', description: 'وصف', visibility: 'private' });
  assert.ok(validateCommunityInput({ name: '', slug: 'tech', visibility: 'public' }).error);
  assert.ok(validateCommunityInput({ name: 'x', slug: 'tech', visibility: 'secret' }).error);
  assert.ok(validateCommunityInput({
    name: 'x', slug: 'tech', description: 'x'.repeat(501), visibility: 'public'
  }).error);

  assert.equal(canViewCommunity({ visibility: 'public' }), true);
  assert.equal(canViewCommunity({ visibility: 'private' }), false);
  assert.equal(canViewCommunity({ visibility: 'private', isMember: true }), true);
  assert.equal(canViewCommunity({ visibility: 'public', isHidden: true }), false);
  assert.equal(canViewCommunity({ visibility: 'private', isHidden: true, isAdmin: true }), true);

  assert.equal(canModerateCommunityMember('owner', 'moderator'), true);
  assert.equal(canModerateCommunityMember('owner', 'owner'), false);
  assert.equal(canModerateCommunityMember('moderator', 'member'), true);
  assert.equal(canModerateCommunityMember('moderator', 'moderator'), false);
  assert.equal(canModerateCommunityMember('member', 'member'), false);
  assert.equal(communityRoleLabel('owner'), 'المالك');
});

test('community posts: visibility gate and repost/quote ban', () => {
  const privatePost = {
    isHidden: 0, authorBanned: 0, authorProtected: 0,
    communityId: 5, communityVisibility: 'private', communityHidden: 0
  };
  assert.equal(isPostVisibleTo(privatePost, {}), false);
  assert.equal(isPostVisibleTo(privatePost, { isOwner: true }), false);
  assert.equal(isPostVisibleTo(privatePost, { isCommunityMember: true }), true);
  assert.equal(isPostVisibleTo(privatePost, { isAdmin: true }), true);
  assert.equal(isPostVisibleTo(
    { ...privatePost, communityVisibility: 'public' }, {}), true);
  assert.equal(isPostVisibleTo(
    { ...privatePost, communityVisibility: 'public', communityHidden: 1 },
    { isCommunityMember: true }), false);
  assert.equal(canRepostOrQuote({ communityId: 5 }), false);
  assert.equal(canRepostOrQuote({ community_id: 5 }), false);
  assert.equal(canRepostOrQuote({}), true);
  assert.match(buildRobotsTxt(), /Disallow: \/messages/);
});

test('export includes direct messages and communities', () => {
  const payload = buildAccountExport({
    user: { id: 7, username: 'sara', display_name: 'سارة', created_at: new Date('2026-12-01T00:00:00Z') },
    posts: [{
      id: 9, type: 'text', content: 'داخل المجتمع',
      community: { slug: 'tech', name: 'تقنية', visibility: 'private' },
      createdAt: new Date('2026-12-02T00:00:00Z')
    }],
    social: {
      directMessages: [{
        id: 4, direction: 'sent', otherUsername: 'omar', content: 'سرّي',
        mediaType: null, mediaUrl: null, readAt: null,
        createdAt: new Date('2026-12-03T00:00:00Z')
      }],
      communities: [{
        slug: 'tech', name: 'تقنية', visibility: 'private',
        role: 'owner', status: 'approved',
        createdAt: new Date('2026-12-01T00:00:00Z')
      }]
    },
    exportedAt: new Date('2026-12-22T00:00:00Z')
  });
  assert.deepEqual(payload.posts[0].community,
    { slug: 'tech', name: 'تقنية', visibility: 'private' });
  assert.equal(payload.directMessages[0].content, 'سرّي');
  assert.equal(payload.directMessages[0].otherUsername, 'omar');
  assert.equal(payload.communities[0].role, 'owner');
});


// --- Batch 5: multi-media + image editor ---

test('multi-media input: up to 8 ordered items, legacy single still works', () => {
  assert.equal(MAX_POST_MEDIA, 8);
  assert.equal(MAX_MEDIA_BYTES, 25 * 1024 * 1024);
  const mk = (n) => Array.from({ length: n }, (_, i) => ({
    type: i % 2 ? 'video' : 'image',
    url: `https://example.test/${i}`,
    publicId: `id-${i}`
  }));
  const eight = normalizePostMediaInput({ media: mk(8) });
  assert.equal(eight.error, null);
  assert.deepEqual(eight.items.map((item) => item.position), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(eight.items[1].type, 'video');
  assert.match(normalizePostMediaInput({ media: mk(9) }).error, /8 ملفات/);
  assert.match(normalizePostMediaInput({ media: 'x' }).error, /غير صالحة/);
  assert.match(normalizePostMediaInput({ media: [{ type: 'audio', url: 'u', publicId: 'p' }] }).error, /غير صالح/);
  assert.match(normalizePostMediaInput({ media: [{ type: 'image', url: '', publicId: 'p' }] }).error, /غير صالحة/);
  assert.match(normalizePostMediaInput({ media: [
    { type: 'image', url: 'u1', publicId: 'same' },
    { type: 'image', url: 'u2', publicId: 'same' }
  ] }).error, /أكثر من مرة/);
  assert.deepEqual(normalizePostMediaInput({ media: [] }), { items: [], error: null });
  const legacy = normalizePostMediaInput({ mediaUrl: 'https://x/y.jpg', mediaPublicId: 'pid' }, 'image');
  assert.deepEqual(legacy.items, [{ type: 'image', url: 'https://x/y.jpg', publicId: 'pid', position: 0 }]);
  assert.deepEqual(normalizePostMediaInput({}, 'text'), { items: [], error: null });
  assert.match(normalizePostMediaInput({ mediaUrl: 'u' }, 'image').error, /اختر ملف/);
});

test('media ordering: move swaps neighbours and clamps at the edges', () => {
  assert.deepEqual(moveMediaItem(['a', 'b', 'c'], 0, 1), ['b', 'a', 'c']);
  assert.deepEqual(moveMediaItem(['a', 'b', 'c'], 2, -1), ['a', 'c', 'b']);
  assert.deepEqual(moveMediaItem(['a', 'b'], 0, -1), ['a', 'b']);
  assert.deepEqual(moveMediaItem(['a', 'b'], 1, 1), ['a', 'b']);
  assert.deepEqual(moveMediaItem([], 0, 1), []);
});

test('image editor pure logic: filters, rotation and crop geometry', () => {
  assert.equal(buildImageFilter({}), 'brightness(1) contrast(1) saturate(1)');
  assert.match(buildImageFilter({ preset: 'bw', brightness: 120 }), /grayscale\(1\)/);
  assert.match(buildImageFilter({ preset: 'warm' }), /sepia/);
  assert.match(buildImageFilter({ preset: 'cold' }), /hue-rotate\(15deg\)/);
  assert.match(buildImageFilter({ preset: 'vintage' }), /sepia\(0\.6\)/);
  assert.equal(buildImageFilter({ brightness: 999 }), 'brightness(2) contrast(1) saturate(1)');
  assert.equal(buildImageFilter({ preset: 'bogus' }), 'brightness(1) contrast(1) saturate(1)');
  assert.deepEqual(Object.keys(IMAGE_FILTER_PRESETS).sort(), ['bw', 'cold', 'none', 'vintage', 'warm']);
  assert.deepEqual(rotatedDimensions(400, 300, 0), { width: 400, height: 300 });
  assert.deepEqual(rotatedDimensions(400, 300, 90), { width: 300, height: 400 });
  assert.deepEqual(rotatedDimensions(400, 300, 180), { width: 400, height: 300 });
  assert.deepEqual(rotatedDimensions(400, 300, 270), { width: 300, height: 400 });
  assert.deepEqual(clampCropRect({ x: -1, y: 2, w: 0.5, h: 0.5 }), { x: 0, y: 0.5, w: 0.5, h: 0.5 });
  assert.deepEqual(clampCropRect(null), { x: 0, y: 0, w: 1, h: 1 });
  const square = cropRectForRatio(1600, 900, 1);
  assert.ok(Math.abs(square.w - 900 / 1600) < 1e-9 && square.h === 1);
  const wide = cropRectForRatio(900, 1600, 16 / 9);
  assert.ok(wide.w === 1 && Math.abs(wide.h - (900 / 1600) / (16 / 9)) < 1e-9);
  assert.deepEqual(cropRectForRatio(0, 0, 1), { x: 0, y: 0, w: 1, h: 1 });
});

test('OG image is the first image of a multi-media post', () => {
  const meta = postPageMeta({
    id: 5, type: 'video', content: 'مختلط',
    media: [
      { type: 'video', url: 'https://cdn.test/v.mp4' },
      { type: 'image', url: 'https://cdn.test/first.jpg' },
      { type: 'image', url: 'https://cdn.test/second.jpg' }
    ],
    mediaUrl: 'https://cdn.test/v.mp4'
  });
  assert.equal(meta.image, 'https://cdn.test/first.jpg');
  const legacy = postPageMeta({ id: 6, type: 'image', content: '', mediaUrl: 'https://cdn.test/old.jpg' });
  assert.equal(legacy.image, 'https://cdn.test/old.jpg');
});

test('export includes every media URL in order, legacy included', () => {
  const payload = buildAccountExport({
    user: { id: 3, username: 'omar', display_name: 'عمر', created_at: new Date('2026-12-01T00:00:00Z') },
    posts: [
      {
        id: 10, type: 'image', content: 'متعدد', mediaUrl: 'https://cdn.test/1.jpg',
        media: [
          { type: 'image', url: 'https://cdn.test/1.jpg', position: 0 },
          { type: 'video', url: 'https://cdn.test/2.mp4', position: 1 }
        ],
        createdAt: new Date('2026-12-02T00:00:00Z')
      },
      {
        id: 11, type: 'image', content: 'قديم', mediaUrl: 'https://cdn.test/old.jpg',
        createdAt: new Date('2026-12-02T00:00:00Z')
      }
    ],
    exportedAt: new Date('2026-12-22T00:00:00Z')
  });
  assert.deepEqual(payload.posts[0].media, [
    { type: 'image', url: 'https://cdn.test/1.jpg', position: 0 },
    { type: 'video', url: 'https://cdn.test/2.mp4', position: 1 }
  ]);
  assert.deepEqual(payload.posts[1].media, [
    { type: 'image', url: 'https://cdn.test/old.jpg', position: 0 }
  ]);
});

test('android release workflow rejects implicit publishing and old tags', async () => {
  const { readFile } = await import('node:fs/promises');
  const workflow = await readFile(new URL('../.github/workflows/android-twa.yml', import.meta.url), 'utf8');
  assert.match(workflow, /workflow_dispatch:[\s\S]*?publish_release:[\s\S]*?default: false/);
  assert.doesNotMatch(workflow, /^\s+- \.github\/workflows\/android-twa\.yml\s*$/m);
  assert.match(workflow, /if:.*github\.event_name == 'workflow_dispatch'.*inputs\.publish_release.*github\.ref == 'refs\/heads\/main'.*needs\.build\.outputs\.release_tag != ''/);
  assert.match(workflow, /permissions:\n  contents: read/);
  assert.match(workflow, /publish:[\s\S]*?permissions:\n      contents: write/);
  assert.match(workflow, /if: env\.SIGNING == 'release'/);
  assert.match(workflow, /> SHA256SUMS/);
  assert.match(workflow, /sha256sum -c SHA256SUMS/);
  assert.match(workflow, /gh release create "\$tag" "\$apk" "\$aab" SHA256SUMS/);
  assert.match(workflow, /node scripts\/release-notes\.mjs "\$\{tag#v\}" > release-notes\.md/);
  assert.match(workflow, /--notes-file release-notes\.md/);
  assert.match(workflow, /--prepare-build-manifest/);
  assert.doesNotMatch(workflow, /tag_name: v1\.0\.0|action-gh-release/);
  assert.match(workflow, /node scripts\/verify-android-release\.mjs/);
  assert.match(workflow, /node scripts\/verify-android-release\.mjs --check-new-tag/);
  assert.match(workflow, /gh release create/);
});

test('android release identity verifies both signed artifacts against version and assetlinks', async () => {
  const { readFile } = await import('node:fs/promises');
  const { X509Certificate } = await import('node:crypto');
  const { releaseMetadata, verifyReleaseIdentity } = await import('../scripts/verify-android-release.mjs');
  const manifest = JSON.parse(await readFile(new URL('../twa-manifest.json', import.meta.url), 'utf8'));
  const assetlinks = JSON.parse(await readFile(new URL('../public/.well-known/assetlinks.json', import.meta.url), 'utf8'));
  const actualMeta = releaseMetadata(manifest, assetlinks);
  const pin = new X509Certificate(ANDROID_TEST_CERT_A).fingerprint256.replaceAll(':', '').toLowerCase();
  const syntheticLinks = assetlinks.map((entry) => ({ ...entry, target: { ...entry.target, sha256_cert_fingerprints: [pin] } }));
  const meta = releaseMetadata(manifest, syntheticLinks);
  const good = {
    apkBadging: `package: name='${meta.packageId}' versionCode='${meta.appVersionCode}' versionName='${meta.appVersionName}'`,
    apkSignerPem: `Signer (minSdkVersion=28):\n${ANDROID_TEST_CERT_A}`,
    aabPackage: `${meta.packageId}\n`, aabVersionCode: `${meta.appVersionCode}\n`, aabVersionName: `${meta.appVersionName}\n`,
    aabCertificatePem: `Signer #1:\n${ANDROID_TEST_CERT_A}`,
    aabSignature: 'jar verified.\nWarning: This jar has a self-signed certificate.'
  };
  assert.equal(verifyReleaseIdentity(meta, good).tag, `v${meta.appVersionName}`);
  assert.equal(verifyReleaseIdentity(meta, good).verifiedFingerprint, pin);
  assert.throws(() => verifyReleaseIdentity(actualMeta, good));
  for (const bad of [
    { apkBadging: good.apkBadging.replace(meta.packageId, 'com.invalid.app') },
    { apkBadging: good.apkBadging.replace(`versionCode='${meta.appVersionCode}'`, "versionCode='999'") },
    { apkBadging: good.apkBadging.replace(`versionName='${meta.appVersionName}'`, "versionName=''" ) },
    { apkSignerPem: ANDROID_TEST_CERT_B }, { apkSignerPem: '' },
    { apkSignerPem: `${good.apkSignerPem}\n${ANDROID_TEST_CERT_B}` },
    { aabPackage: 'com.invalid.app' }, { aabVersionCode: '999' }, { aabVersionName: '' },
    { aabCertificatePem: ANDROID_TEST_CERT_B },
    { aabSignature: 'jar is unsigned.' }, { aabSignature: 'jar verified.\nThis jar contains unsigned entries.' }
  ]) assert.throws(() => verifyReleaseIdentity(meta, { ...good, ...bad }));
  assert.equal(releaseMetadata({ ...manifest, appVersion: '1.0.0', appVersionName: '1.0.0' }, assetlinks).appVersionName, '1.0.0');
  const { appVersion: _v, appVersionName: _, ...legacy } = manifest;
  assert.equal(releaseMetadata({ ...legacy, appVersion: '1.0.0' }, assetlinks).appVersionName, '1.0.0');
  assert.throws(() => releaseMetadata({ ...manifest, appVersion: '9.9.9' }, assetlinks));
  assert.throws(() => releaseMetadata({ ...manifest, appVersionName: '1.0.0-debug' }, assetlinks));
  assert.throws(() => releaseMetadata({ ...manifest, packageId: 'com.invalid.app' }, assetlinks));
  assert.throws(() => releaseMetadata(manifest, assetlinks.map((entry) => ({ ...entry, relation: [] }))));
});


test('android publishing verifies new tag and release absence and fails closed on API errors', async () => {
  const { assertNewReleaseTag } = await import('../scripts/verify-android-release.mjs');
  const base = { repository: 'owner/repo', tag: 'v1.2.3', token: 'synthetic-test-token' };
  const calls = [];
  const absent = async (url, options) => { calls.push({ url, options }); return { status: 404 }; };
  assert.equal(await assertNewReleaseTag({ ...base, fetchImpl: absent }), base.tag);
  assert.deepEqual(calls.map(({ url }) => url), ['https://api.github.com/repos/owner/repo/git/ref/tags/v1.2.3', 'https://api.github.com/repos/owner/repo/releases/tags/v1.2.3']);
  for (const { options } of calls) assert.equal(options.redirect, 'error');
  for (const statuses of [[200], [404, 200], [401], [403], [500], [404, 503]]) {
    await assert.rejects(assertNewReleaseTag({ ...base, fetchImpl: async () => ({ status: statuses.shift() }) }));
  }
  await assert.rejects(assertNewReleaseTag({ ...base, token: '', fetchImpl: absent }));
});

test('android version is unified with the app version and release notes come from CHANGELOG', async () => {
  const { readFile } = await import('node:fs/promises');
  const { releaseNotes } = await import('../scripts/release-notes.mjs');
  const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');
  const [pkg, lock, twa, changelog, readme] = await Promise.all([
    read('../package.json'), read('../package-lock.json'), read('../twa-manifest.json'),
    read('../CHANGELOG.md'), read('../README.md')
  ]);
  const version = JSON.parse(pkg).version;
  assert.equal(version, '2.17.1');
  assert.equal(JSON.parse(lock).version, version);
  const manifest = JSON.parse(twa);
  assert.equal(manifest.appVersion, version);
  assert.equal(manifest.appVersionName, version);
  assert.equal(manifest.appVersionCode, 3);
  assert.equal(manifest.packageId, 'com.threebot.blog');
  const notes = releaseNotes(changelog, version);
  assert.match(notes, /versionCode 3/);
  assert.match(notes, /com\.threebot\.blog/);
  assert.match(notes, /SHA256SUMS/);
  assert.doesNotMatch(notes, /## 1\.0\.0/);
  assert.match(releaseNotes(changelog, '1.0.0'), /أول إصدار أندرويد/);
  assert.throws(() => releaseNotes(changelog, '9.9.9'));
  assert.throws(() => releaseNotes(changelog, '2.17'));
  assert.throws(() => releaseNotes('## 1.2.3\n\n## 1.2.2\nنص\n', '1.2.3'));
  assert.match(readme, /إصدار أندرويد الحالي في المصدر \*\*2\.17\.1\*\*/);
  assert.match(readme, /CHANGELOG\.md/);
});

// Self-signed synthetic public certificates; no production key material.
const ANDROID_TEST_CERT_A = `-----BEGIN CERTIFICATE-----
MIIDJzCCAg+gAwIBAgIUVU2+Sx1EXxFIdUNmFsdD1HsCp0wwDQYJKoZIhvcNAQEL
BQAwIzEhMB8GA1UEAwwYc3ludGhldGljLXJlbGVhc2UtdGVzdC1BMB4XDTI2MTIy
NDE5MDcyOFoXDTM2MTIyMTE5MDcyOFowIzEhMB8GA1UEAwwYc3ludGhldGljLXJl
bGVhc2UtdGVzdC1BMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAuAp4
Eftm1YEOwmqQFhRFhjMbfBom5DZEX47LXBiuGsD8V+g3ESfQkAphsMXo3ao6xcMY
3jmfFTCfKnLrsB3baYMebLD9nMRF0RNl0+a99wUFDGHdpcosQqfm6lqhPfsEBrSO
8wXzzKhqqq4t3oSLljDwUGjKhouhcYOpCc0gd6sLsfjlzNi9uiXfMQRNar7y8bml
5MQsNtRbxRTKPnsvgHargkZNkCSRvSnVJBV2XqEneqXSfb/4R8e6PwxmwGeTfTal
/Y8ggGfeEh83NARvrbmIyas2/9FpKqDOMbKsc67egfPp5tVyKxDxQ6PKkuQROkGr
rub+b/smnNFGvDTtLwIDAQABo1MwUTAdBgNVHQ4EFgQUCX2ORJlWEIj0zB/ITa2q
RfyOCj0wHwYDVR0jBBgwFoAUCX2ORJlWEIj0zB/ITa2qRfyOCj0wDwYDVR0TAQH/
BAUwAwEB/zANBgkqhkiG9w0BAQsFAAOCAQEAo/WhEwtY0GBKieqm2QaeLPpepflM
AuwldnRHC4wH5Vr5ybKyVzjqDusE1V+zk7bCuSPJ6EjFpnjf6F47zKoXcYrCJD9U
UuzzAFHG0f9bSiy0VV91PHa4UK1V31XDS3qelmFDVMxTzG0/J7IqUj3d6BZwd0I8
21nS6XP34OqrqH2ME3wC0PE6EJzSd29ZO/Eznc4e1hQrHFBn4tfKkhtkyOSnBvrg
R4B28CfSwMmKLrOTMHfmVNrmJnwcr2UshGxRV0R0tFRwgCdhRBNbwFaJvYoo1RuU
eaNMSxxif5oOZbpSeJYLYn4kxwWkn6ytznYWqyWAMobVSJgiKhwgOyW+7g==
-----END CERTIFICATE-----
`;
const ANDROID_TEST_CERT_B = `-----BEGIN CERTIFICATE-----
MIIDJzCCAg+gAwIBAgIUc49y2URWaj5KDPo1oW86TbCLf2EwDQYJKoZIhvcNAQEL
BQAwIzEhMB8GA1UEAwwYc3ludGhldGljLXJlbGVhc2UtdGVzdC1CMB4XDTI2MTIy
NDE5MDcyOFoXDTM2MTIyMTE5MDcyOFowIzEhMB8GA1UEAwwYc3ludGhldGljLXJl
bGVhc2UtdGVzdC1CMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAuBZ6
5/5wXAr8ofWutimwlmtXZueJ+Re14Qtca6AodwpDxgslmGcHH2zmdzKiYnXYjxU8
WBgaoERTCESixFyxFtl6QyLEFeNedc+MVQH6MICRLOi1J+p3E87KFXJGtXkbyQCT
cgVQStmsHLTFBCTPOBQLvNnIlZJpxf8MMqd0YRVj+wcGoaNHPpU/SL0ud09tbfpd
fKB8wBjYXVN4net/vcszhtHzg+IdCJhqDBH/3stf9ZdAijGl/03GYCBaA63VBnfn
9Xlmkesf2b9k9i6jkqc0UBus9NznohOYtuQzhjaoyeqfgDS13jNYh68T99t70g91
FrQBIY0enOJ+9uquTwIDAQABo1MwUTAdBgNVHQ4EFgQUEl3TH7o0MZeUDPNZEshu
wba44w8wHwYDVR0jBBgwFoAUEl3TH7o0MZeUDPNZEshuwba44w8wDwYDVR0TAQH/
BAUwAwEB/zANBgkqhkiG9w0BAQsFAAOCAQEAAxJR1PEdgaX0l8pIVmoe0Lviz44o
FN2cWLtRHxLzHWtgPdG557uXtLrFQOMS4Oc3f/fF+yzHEzxEJkx8L1qAcFISpZjD
8Lpcq+fd5ivydQv9M2uebJRbNRgLh9MVmKL1x6tDNqwatwZBhhiYdWTI3lAwkH5K
f1JUsDd8TwLeHLN3/57ahG671j++sHpKKamNofCBR4WPXbRpSan88SkVHDxF4gQy
UwO3cRzGAy48RC+bLCKpj89TyQkYEwX9rhj58M5oWpjHF0xG2Z+kh5k1KUHtLPjr
PTO61xfJR1SahmzP2rSiOeSGidFDIQPLTq5tH4RNpK2gaCixO+U2rajzPA==
-----END CERTIFICATE-----
`;

test('android release reads PEM fingerprints independent of apksigner label formatting', async () => {
  const { X509Certificate } = await import('node:crypto');
  const { singleCertificateFingerprint } = await import('../scripts/verify-android-release.mjs');
  const expected = new X509Certificate(ANDROID_TEST_CERT_A).fingerprint256.replaceAll(':', '').toLowerCase();
  assert.equal(singleCertificateFingerprint(`Signer (minSdkVersion=28):\n${ANDROID_TEST_CERT_A}`), expected);
  assert.equal(singleCertificateFingerprint(`Signer #1:\n${ANDROID_TEST_CERT_A}\nSigner (different scheme):\n${ANDROID_TEST_CERT_A}`), expected);
  for (const input of ['', 'Signer #1 certificate SHA-256 digest: ' + expected,
    '-----BEGIN CERTIFICATE-----\nnot-a-certificate\n-----END CERTIFICATE-----',
    ANDROID_TEST_CERT_A + '-----BEGIN CERTIFICATE-----',
    ANDROID_TEST_CERT_A + ANDROID_TEST_CERT_B]) assert.throws(() => singleCertificateFingerprint(input));
});

test('android publisher rechecks the real public assetlinks before a new tag', async () => {
  const { readFile } = await import('node:fs/promises');
  const { releaseMetadata, assertLiveAssetlinks } = await import('../scripts/verify-android-release.mjs');
  const manifest = JSON.parse(await readFile(new URL('../twa-manifest.json', import.meta.url), 'utf8'));
  const assetlinks = JSON.parse(await readFile(new URL('../public/.well-known/assetlinks.json', import.meta.url), 'utf8'));
  const metadata = releaseMetadata(manifest, assetlinks);
  const good = { manifest, metadata, verifiedFingerprint: metadata.pins[0] };
  await assertLiveAssetlinks({ ...good, fetchImpl: async (url, options) => {
    assert.equal(url, 'https://3bot-blog.vercel.app/.well-known/assetlinks.json');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, undefined);
    return { ok: true, status: 200, json: async () => assetlinks };
  } });
  await assert.rejects(assertLiveAssetlinks({ ...good, fetchImpl: async () => ({ ok: false, status: 503 }) }));
  await assert.rejects(assertLiveAssetlinks({ ...good, fetchImpl: async () => ({ ok: true, status: 200, json: async () => [] }) }));
  await assert.rejects(assertLiveAssetlinks({ ...good, verifiedFingerprint: '0'.repeat(64) }));
});

test('composer has a single community destination and a live visibility note', async () => {
  const { readFile } = await import('node:fs/promises');
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.equal((html.match(/<select\b[^>]*\bid="communitySelect"/g) || []).length, 1);
  assert.equal((html.match(/<label\b[^>]*\bfor="communitySelect"/g) || []).length, 1);
  assert.match(html, /id="visibilityPillLabel"/);
  assert.match(html, /id="privacyNote"[^>]*aria-live="polite"/);
  assert.match(html, /id="mediaFile"[^>]*aria-describedby="mediaPrivacyHint"/);
});

test('media privacy disclosure warns only before restricted media and preserves text-only flow', async () => {
  const { readFile } = await import('node:fs/promises');
  const { runInNewContext } = await import('node:vm');
  const script = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const helper = script.match(/\/\/ --- Media privacy disclosure helpers ---\n([\s\S]*?)\n\/\/ --- End media privacy disclosure helpers ---/);
  assert.ok(helper, 'privacy disclosure helpers are not present');
  const { composerPrivacyScope, confirmRestrictedMedia } = runInNewContext(`${helper[1]}\n({ composerPrivacyScope, confirmRestrictedMedia })`);
  const general = composerPrivacyScope({});
  assert.equal(general.restricted, false);
  assert.match(general.label, /عامة/);
  assert.equal(composerPrivacyScope({ protectedAccount: true }).restricted, true);
  const privateCommunity = composerPrivacyScope({ selectedCommunity: 'private', communityVisibility: 'private' });
  assert.equal(privateCommunity.restricted, true);
  assert.match(privateCommunity.label, /خاص/);
  assert.equal(composerPrivacyScope({ selectedCommunity: 'public', communityVisibility: 'public' }).restricted, false);
  assert.equal(composerPrivacyScope({ selectedCommunity: 'public', communityVisibility: 'public', protectedAccount: true }).restricted, true);
  assert.equal(composerPrivacyScope({ selectedCommunity: 'unknown' }).restricted, true);
  const prompts = [];
  const dismiss = (prompt) => { prompts.push(prompt); return false; };
  assert.equal(confirmRestrictedMedia(false, true, dismiss), true);
  assert.equal(confirmRestrictedMedia(true, false, dismiss), true);
  assert.equal(prompts.length, 0);
  assert.equal(confirmRestrictedMedia(true, true, dismiss), false);
  assert.match(prompts[0], /رابط/);
  assert.equal(confirmRestrictedMedia(true, true, () => true), true);
});

test('privacy disclosures describe the media gateway and its remaining limits honestly', async () => {
  const { readFile } = await import('node:fs/promises');
  const [html, readme] = await Promise.all(['../public/privacy.html', '../README.md'].map(path => readFile(new URL(path, import.meta.url), 'utf8')));
  assert.match(html, /بوابة في المدونة تتحقق من جلستك وصلاحيتك/);
  assert.match(html, /رابط تخزين موقّع قصير العمر ينتهي خلال دقيقتين/);
  assert.match(html, /روابط التخزين المباشرة القديمة[\s\S]*?دون تسجيل دخول/);
  assert.match(html, /الرسائل الخاصة والمجتمعات الخاصة/);
  assert.match(html, /لا تُقدّم المدونة تشفيرًا بين الطرفين/);
  assert.doesNotMatch(html, /نصها ووسائطها وحالة قراءتها\) بينك وبين الطرف الآخر فقط/);
  assert.match(readme, /بوابة[\s\S]*?\/media/);
  assert.match(readme, /الرسائل الخاصة والمجتمعات الخاصة/);
  assert.doesNotMatch(readme, /\*\*خصوصية صارمة:\*\*/);
  assert.doesNotMatch(readme, /التخزين الخاص\s+الحقيقي يتطلب مسار تخزين منفصلًا/);
});

test('all Arabic brand home links include their visible text in the accessible name', async () => {
  const { readFile } = await import('node:fs/promises');
  for (const page of ['404', 'admin', 'auth', 'bookmarks', 'index', 'privacy', 'settings']) {
    const html = await readFile(new URL(`../public/${page}.html`, import.meta.url), 'utf8');
    const brand = html.match(/<a\b[^>]*class="brand"[^>]*>[\s\S]*?<\/a>/)?.[0];
    assert.ok(brand, page);
    assert.match(brand, /aria-label="مدونة[^\"]*"/, page);
    assert.match(brand, /class="brand-text">مدونة<\/span>/, page);
  }
});

test('current README and TODO document actual media limits, R2 and canceled optional tasks', async () => {
  const { readFile } = await import('node:fs/promises');
  const [readme, todo] = await Promise.all(['../README.md', '../TODO.md'].map(path => readFile(new URL(path, import.meta.url), 'utf8')));
  assert.match(readme, /وسائط تُرفع من المتصفح مباشرة إلى \*\*Cloudflare R2\*\*/);
  assert.match(readme, /\| الوسائط \| Cloudflare R2/);
  assert.match(readme, /publish_release/);
  assert.match(todo, /مليون حرف/);
  assert.match(todo, /حتى 8 ملفات/);
  assert.match(todo, /25 ميغابايت للملف/);
  assert.match(todo, /Cloudflare R2/);
  assert.doesNotMatch(todo, /100 ألف حرف|\[ \][^\n]*(Cloudinary|Turnstile|TOTP)/);
  assert.match(todo, /ملغاة بطلب المالك/);
});

test('3bot Blog retains exact supplied artwork and all platform icon derivatives', async () => {
  const { readFile } = await import('node:fs/promises');
  const { createHash } = await import('node:crypto');
  const source = await readFile(new URL('../assets/brand/3bot-blog.png', import.meta.url));
  assert.equal(createHash('sha256').update(source).digest('hex'), 'cb86ebb0cd1e1b88e5fdd02701aef17717ed9e5efbe1fd2eef55eebc7b9c5cc4');
  for (const [name, size] of [['icon-16.png', 16], ['icon-32.png', 32], ['icon-96.png', 96], ['apple-touch-icon.png', 180], ['icon-192.png', 192], ['icon-512.png', 512], ['icon-maskable-192.png', 192], ['icon-maskable-512.png', 512]]) {
    const image = await readFile(new URL(`../public/icons/${name}`, import.meta.url));
    assert.equal(image.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', name);
    assert.equal(image.readUInt32BE(16), size, name);
    assert.equal(image.readUInt32BE(20), size, name);
  }
  const ico = await readFile(new URL('../public/favicon.ico', import.meta.url));
  assert.equal(ico.readUInt16LE(2), 1);
  const sizes = Array.from({ length: ico.readUInt16LE(4) }, (_, i) => ico[6 + i * 16]);
  assert.ok(sizes.includes(16) && sizes.includes(32));
});

test('3bot Blog platform branding is consistent without changing Android identity', async () => {
  const { readFile } = await import('node:fs/promises');
  const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');
  for (const page of ['404', 'admin', 'auth', 'bookmarks', 'index', 'privacy', 'settings']) {
    const html = await read(`../public/${page}.html`);
    assert.match(html, /<img class="brand-mark"[^>]*src="\/icons\/icon-96\.png"[^>]*alt=""/, page);
    assert.match(html, /name="theme-color" content="#07112E"/i, page);
    assert.match(html, /href="\/icons\/icon-32\.png"/, page);
    assert.match(html, /href="\/icons\/apple-touch-icon\.png"/, page);
  }
  const manifest = JSON.parse(await read('../public/manifest.webmanifest'));
  assert.equal(manifest.theme_color.toUpperCase(), '#07112E');
  assert.equal(manifest.background_color.toUpperCase(), '#07112E');
  assert.deepEqual(manifest.icons.filter(icon => icon.purpose === 'maskable').map(icon => icon.sizes), ['192x192', '512x512']);
  const twa = JSON.parse(await read('../twa-manifest.json'));
  assert.equal(twa.packageId, 'com.threebot.blog');
  assert.equal(twa.host, '3bot-blog.vercel.app');
  assert.deepEqual(twa.signingKey, { alias: 'threebotblog', path: './android.keystore' });
  assert.equal(twa.appVersionCode, 3);
  assert.equal(twa.appVersion, '2.17.1');
  assert.equal(twa.appVersionName, '2.17.1');
  assert.equal(twa.themeColor.toUpperCase(), '#07112E');
  assert.equal(twa.maskableIconUrl, 'https://3bot-blog.vercel.app/icons/icon-maskable-512.png');
  const assetlinks = JSON.parse(await read('../public/.well-known/assetlinks.json'));
  assert.ok(assetlinks[0].target.sha256_cert_fingerprints.includes('23:43:64:73:D7:5E:AB:8F:FA:68:FF:B4:35:58:6F:51:97:B7:89:81:9B:72:7F:05:88:B1:8F:D7:D3:AA:3B:C1'));
  assert.match(await read('../public/theme.js'), /#07112E/i);
  assert.match(await read('../public/initial-theme.js'), /#07112E/i);
  assert.match(await read('../public/sw.js'), /3bot-blog-v16/);
  assert.match(await read('../public/sw.js'), /\/icons\/icon-96\.png/);
});

test('brand themes retain WCAG AA text and visible input boundary contrast', async () => {
  const { readFile } = await import('node:fs/promises');
  const css = await readFile(new URL('../public/styles.css', import.meta.url), 'utf8');
  const dark = css.match(/\[data-theme="dark"\]\s*\{([\s\S]*?)\}/)[1];
  const light = css.match(/\[data-theme="light"\]\s*\{([\s\S]*?)\}/)[1];
  function ratio(a, b) {
    const lum = (hex) => hex.slice(1).match(/../g).map(x => parseInt(x, 16) / 255).map(x => x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4).reduce((n,x,i) => n + x * [.2126,.7152,.0722][i], 0);
    const x = lum(a), y = lum(b); return (Math.max(x,y)+.05)/(Math.min(x,y)+.05);
  }
  for (const [theme, block] of [['dark', dark], ['light', light]]) {
    const token = (name) => { const value = block.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})\\b`))?.[1]; assert.ok(value, `${theme}:${name}`); return value; };
    for (const [fg,bg] of [['text','bg'],['text','surface'],['muted','surface-2'],['placeholder','input-bg'],['accent','surface'],['button-primary-fg','accent'],['button-primary-fg','button-primary-hover']]) assert.ok(ratio(token(fg),token(bg)) >= 4.5, `${theme}:${fg}/${bg}`);
    assert.ok(ratio(token('control-border'),token('input-bg')) >= 3, `${theme} input boundary`);
  }
});

test('unsafe API requests require a same-origin browser signal before parsing or database work', async () => {
  const { once } = await import('node:events');
  const { app: localApp } = await import('../server.js');
  const listener = localApp.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const origin = 'http://127.0.0.1:' + listener.address().port;
  try {
    for (const [headers, status] of [
      [{}, 403],
      [{ Origin: 'null' }, 403],
      [{ Origin: 'https://unrelated.example' }, 403],
      [{ Origin: origin, 'Sec-Fetch-Site': 'cross-site' }, 403],
      [{ Referer: 'https://unrelated.example/' }, 403],
      [{ Origin: origin }, 200],
      [{ Referer: origin + '/settings' }, 200],
      [{ 'Sec-Fetch-Site': 'same-origin' }, 200]
    ]) {
      const res = await fetch(origin + '/api/auth/logout', { method: 'POST', headers });
      assert.equal(res.status, status, JSON.stringify(headers));
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin');
      assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin');
    }
    const publicPage = await fetch(origin + '/privacy.html');
    assert.equal(publicPage.status, 200);
    assert.equal(publicPage.headers.get('cross-origin-opener-policy'), 'same-origin');
  } finally {
    await new Promise(resolve => listener.close(resolve));
  }
});

test('cookie security uses trusted protocol and requires Secure in production', async () => {
  const { shouldSecureCookie } = await import('../server.js');
  assert.equal(shouldSecureCookie({ secure: false, get: () => 'https' }, {}), false);
  assert.equal(shouldSecureCookie({ secure: true }, {}), true);
  assert.equal(shouldSecureCookie({ secure: false }, { VERCEL: '1' }), true);
  assert.equal(shouldSecureCookie({ secure: false }, { NODE_ENV: 'production' }), true);
});

test('authenticated password verification endpoints apply shared durable rate limits and bound input', async () => {
  const { readFile } = await import('node:fs/promises');
  const { hashPassword, verifyPassword } = await import('../server.js');
  const src = await readFile(new URL('../server.js', import.meta.url), 'utf8');
  for (const route of ['password', 'recovery-code']) {
    assert.ok(src.includes("app.post('/api/auth/" + route + "', requireUser, credentialVerificationLimiter,"));
  }
  const hash = await hashPassword('synthetic-passphrase');
  assert.equal(await verifyPassword('synthetic-passphrase', hash), true);
  assert.equal(await verifyPassword('x'.repeat(129), hash), false);
});

test('R2 HEAD requires finite positive integer bytes and matches the allocated object extension', () => {
  for (const contentLength of [null, undefined, '', ' ', '0', 0, -1, '1.5', '1e2', true, 'NaN']) {
    assert.equal(evaluateR2Head({ contentLength, contentType: 'image/png' }, 'image').ok, false, String(contentLength));
  }
  const pngKey = 'posts/user-7/123e4567-e89b-12d3-a456-426614174000.png';
  assert.equal(evaluateR2Head({ contentLength: '100', contentType: 'image/jpeg' }, 'image', MAX_MEDIA_BYTES, pngKey).reason, 'format');
  assert.equal(evaluateR2Head({ contentLength: '100', contentType: 'image/png' }, 'image', MAX_MEDIA_BYTES, pngKey).ok, true);
  assert.equal(evaluateR2Head({ contentLength: String(MAX_MEDIA_BYTES), contentType: 'video/webm' }, 'video', MAX_MEDIA_BYTES, 'posts/user-7/123e4567-e89b-12d3-a456-426614174000.webm').ok, true);
});

test('conversation GET is read-only and explicit read action updates matching participant and notifications atomically', async () => {
  const { readFile } = await import('node:fs/promises');
  const { markConversationRead } = await import('../server.js');
  const source = await readFile(new URL('../server.js', import.meta.url), 'utf8');
  const getRoute = source.slice(source.indexOf("app.get('/api/messages/:username'"), source.indexOf("app.post('/api/messages/:username/read'"));
  assert.doesNotMatch(getRoute, /(?:UPDATE|INSERT INTO|DELETE FROM)\s/);
  assert.doesNotMatch(getRoute, /markConversationRead\(/);
  const postRoute = source.slice(source.indexOf("app.post('/api/messages/:username/read'"), source.indexOf("app.post('/api/messages/:username',"));
  assert.match(postRoute, /markConversationRead\(pool, req.currentUser.id, String\(target.id\)\)/);
  for (const fail of [false, true]) {
    const actions = [];
    const connection = {
      beginTransaction: async () => actions.push('begin'),
      execute: async (sql, params) => {
        if (sql.includes('direct_messages')) { assert.deepEqual(params, ['sender', 'viewer']); actions.push('messages'); }
        else { assert.match(sql, /notifications.*recipient_id = \? AND actor_id = \?/s); assert.deepEqual(params, ['viewer', 'sender']); actions.push('notifications'); if (fail) throw Error('synthetic database failure'); }
      },
      commit: async () => actions.push('commit'),
      rollback: async () => actions.push('rollback'),
      release: () => actions.push('release')
    };
    const db = { getConnection: async () => connection };
    if (fail) await assert.rejects(markConversationRead(db, 'viewer', 'sender'));
    else await markConversationRead(db, 'viewer', 'sender');
    assert.deepEqual(actions, ['begin', 'messages', 'notifications', fail ? 'rollback' : 'commit', 'release']);
  }
  const client = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const convo = client.slice(client.indexOf('async function loadConversationPage()'), client.indexOf('function renderCommunityCard('));
  assert.match(convo, /\/read`,\s*\{\s*method: 'POST'/);
});


test('isolated real HTTP media upload fixture: actual client transfers exact bytes and fails closed', async (t) => {
  const { readFile } = await import('node:fs/promises');
  const { createServer } = await import('node:http');
  const { runInNewContext } = await import('node:vm');
  const source = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const first = source.indexOf('async function uploadMedia(file, type) {');
  const last = source.indexOf('// --- Multi-media picker', first);
  assert.ok(first >= 0 && last > first, 'client upload function present');
  const limits = source.match(/const MAX_MEDIA_BYTES = [^;]+;\s*const IMAGE_TYPES = [^;]+;\s*const VIDEO_TYPES = [^;]+;/)?.[0];
  assert.ok(limits, 'client upload limits present');
  const calls = [];
  let mode = 'ok';
  const server = createServer(async (req,res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bytes = Buffer.concat(chunks);
    calls.push({ method:req.method, url:req.url, type:req.headers['content-type'], bytes });
    if(req.url === '/api/uploads/sign' && req.method === 'POST'){
      const input = JSON.parse(bytes.toString());
      res.setHeader('Content-Type','application/json');
      if(mode === 'sign-fail'){res.statusCode=503;res.end(JSON.stringify({error:'fixture unavailable'}));return}
      if(mode === 'bad-provider'){res.end(JSON.stringify({provider:'other'}));return}
      res.end(JSON.stringify({provider:'r2',uploadUrl:origin+'/fixture-object',mediaUrl:'r2://posts/fixture/object',mediaPublicId:'r2:posts/fixture/object',contentType:input.contentType}));
    }else if(req.url === '/fixture-object' && req.method === 'PUT'){
      res.statusCode=mode==='put-fail'?503:200;res.end();
    }else{res.statusCode=404;res.end()}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin = 'http://127.0.0.1:'+server.address().port;
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const upload = runInNewContext(limits+'\n'+source.slice(first,last)+'\nuploadMedia', {
    fetch:(url,opts)=>{
      const target=new URL(url,origin);
      assert.equal(target.origin,origin,'fixture must never call production');
      return fetch(target,opts);
    }
  });
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX1sAAAAASUVORK5CYII=','base64');
  const file=new File([png],'synthetic.png',{type:'image/png'});
  const result=await upload(file,'image');
  assert.equal(result.mediaUrl,'r2://posts/fixture/object');
  assert.equal(result.mediaPublicId,'r2:posts/fixture/object');
  assert.deepEqual(calls.map(x=>[x.method,x.url]),[['POST','/api/uploads/sign'],['PUT','/fixture-object']]);
  assert.deepEqual(JSON.parse(calls[0].bytes),{resourceType:'image',contentType:'image/png'});
  assert.equal(calls[1].type,'image/png');
  assert.deepEqual(calls[1].bytes,png);
  calls.length=0;
  await assert.rejects(upload(file,'video'));
  await assert.rejects(upload({size:25*1024*1024+1,type:'image/png'},'image'));
  assert.equal(calls.length,0,'invalid input must not make any request');
  for(const [failure,expected] of [['sign-fail',1],['bad-provider',1],['put-fail',2]]){
    mode=failure;calls.length=0;
    await assert.rejects(upload(file,'image'));
    assert.equal(calls.length,expected);
  }
  console.log('BLOG_SYNTHETIC_MEDIA_AUDIT exact PNG bytes; sign/PUT failure; MIME and size gates; loopback only');
});
