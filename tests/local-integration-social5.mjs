// Batch 5 (multi-media posts + image editor) local integration. Run
// explicitly with a disposable MariaDB on loopback:
//   TEST_MARIADB_PORT=<port> node tests/local-integration-social5.mjs
// Never inherit service credentials; the database is created fresh here.
// No storage provider is configured, so attached media rows are seeded
// directly (as a completed signed upload would leave them) and the
// creation paths are exercised through their rejection branches; the
// per-file ownership/verification/claim logic is the same code the
// single-media flow already used, covered by unit tests.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import mysql from 'mysql2/promise';

const port = Number(process.env.TEST_MARIADB_PORT);
assert.ok(Number.isInteger(port) && port > 1024 && port !== 3306 && port < 65536);
const db = 'blog_test_' + randomUUID().replaceAll('-', '');
const sql = await mysql.createConnection({ host: '127.0.0.1', user: 'root', password: '', port });
await sql.query('CREATE DATABASE ?? CHARACTER SET utf8mb4', [db]);
await sql.end();
const adminPass = randomUUID();
const sessionSecret = randomUUID();
let server;
async function startServer(extraEnv = {}) {
  server = spawn(process.execPath, ['server.js'], {
    env: {
      ...extraEnv,
      PORT: '4324', SESSION_SECRET: sessionSecret, ADMIN_PASSWORD: adminPass,
      DATABASE_URL: 'mysql://root@127.0.0.1:' + port + '/' + db + '?ssl-mode=disabled'
    }, stdio: ['ignore', 'pipe', 'inherit']
  });
  await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => { throw Error('Server stopped'); })]);
}
async function call(path, method = 'GET', body, cookie = '', status = 200) {
  const response = await fetch('http://127.0.0.1:4324/api/' + path, {
    method, headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:4324', cookie },
    body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error'
  });
  const data = await response.json().catch(() => ({}));
  assert.equal(response.status, status,
    `${method} ${path} -> ${response.status} (want ${status}) ${JSON.stringify(data).slice(0, 300)}`);
  const session = response.headers.get('set-cookie') || '';
  return { ...data, cookie: session.split(';')[0] || cookie };
}
let direct;
async function seedPost({ authorId, content, items = [], parentId = null, quotedId = null, communityId = null }) {
  const type = items.length ? items[0].type : 'text';
  const [result] = await direct.execute(
    `INSERT INTO posts (author_id, parent_post_id, quoted_post_id, community_id, post_type, content, media_url, media_public_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [authorId, parentId, quotedId, communityId, type, content,
      items[0]?.url || null, items[0]?.publicId || null]
  );
  const postId = result.insertId;
  for (const [index, item] of items.entries()) {
    await direct.execute(
      'INSERT INTO post_media (post_id, position, media_type, media_url, media_public_id) VALUES (?, ?, ?, ?, ?)',
      [postId, index, item.type, item.url, item.publicId]
    );
    await direct.execute(
      `INSERT INTO media_uploads (public_id, owner_key, resource_type, status, attached_at)
       VALUES (?, ?, ?, 'attached', NOW()) ON DUPLICATE KEY UPDATE status = 'attached'`,
      [item.publicId, `user:${authorId}`, item.type]
    );
  }
  return String(postId);
}
const mediaCount = async (postId) => {
  const [[row]] = await direct.execute(
    'SELECT COUNT(*) AS n FROM post_media WHERE post_id = ?', [postId]);
  return Number(row.n);
};

try {
  await startServer();
  direct = await mysql.createConnection({ host: '127.0.0.1', user: 'root', password: '', port, database: db });
  const mk = async (username) => {
    const account = { username, displayName: username, password: randomUUID() };
    const reg = await call('auth/register', 'POST', account, '', 201);
    return { ...account, id: reg.user.id, cookie: reg.cookie };
  };
  const a = await mk('media_a');
  const b = await mk('media_b');
  const c = await mk('media_c');

  // --- Creation rejection branches (no storage provider configured) ---
  const nine = Array.from({ length: 9 }, (_, i) => ({
    type: 'image', url: `https://cdn.test/${i}.jpg`, publicId: `pid-${i}`
  }));
  const tooMany = await call('posts', 'POST', { type: 'image', content: '', media: nine }, a.cookie, 400);
  assert.match(tooMany.error, /8 ملفات/);
  const dup = await call('posts', 'POST', {
    type: 'image', content: '',
    media: [nine[0], nine[0]]
  }, a.cookie, 400);
  assert.match(dup.error, /أكثر من مرة/);
  const pollMedia = await call('posts', 'POST', {
    type: 'poll', content: 'سؤال؟', options: ['أ', 'ب'], media: [nine[0]]
  }, a.cookie, 400);
  assert.match(pollMedia.error, /استطلاع/);
  await call('posts', 'POST', { type: 'image', content: '', media: [nine[0]] }, a.cookie, 503);
  console.log('PASS creation limits: 9 files, duplicates, poll+media, no provider');

  // --- Seeded multi-media post: display, order, OG, bookmarks, export ---
  const multiId = await seedPost({
    authorId: a.id, content: 'منشور متعدد الوسائط',
    items: [
      { type: 'video', url: 'https://cdn.test/clip.mp4', publicId: 'seed-vid-1' },
      { type: 'image', url: 'https://cdn.test/first.jpg', publicId: 'seed-img-1' },
      { type: 'image', url: 'https://cdn.test/second.jpg', publicId: 'seed-img-2' }
    ]
  });
  const legacyId = await seedPost({
    authorId: a.id, content: 'منشور قديم أحادي', items: []
  });
  // Legacy row: media only in posts columns, no post_media rows.
  await direct.execute(
    "UPDATE posts SET post_type = 'image', media_url = 'https://cdn.test/legacy.jpg', media_public_id = 'seed-legacy' WHERE id = ?",
    [legacyId]
  );
  const feed = await call('posts?limit=20');
  const multi = feed.posts.find((post) => post.id === multiId);
  assert.ok(multi, 'multi post in feed');
  assert.deepEqual(multi.media.map((item) => item.url),
    ['https://cdn.test/clip.mp4', 'https://cdn.test/first.jpg', 'https://cdn.test/second.jpg']);
  assert.deepEqual(multi.media.map((item) => item.position), [0, 1, 2]);
  assert.match(multi.media[1].alt, /\(2\/3\)/);
  const legacy = feed.posts.find((post) => post.id === legacyId);
  assert.deepEqual(legacy.media.map((item) => item.url), ['https://cdn.test/legacy.jpg'],
    'legacy single-media post synthesizes a one-item list');
  const single = await call(`posts/${multiId}`);
  assert.equal(single.post.media.length, 3);
  const pageHtml = await (await fetch(`http://127.0.0.1:4324/p/${multiId}`)).text();
  assert.ok(pageHtml.includes('https://cdn.test/first.jpg'), 'OG uses first image');
  assert.ok(!pageHtml.includes('og:image" content="https://cdn.test/clip.mp4"'));
  await call(`posts/${multiId}/bookmark`, 'POST', undefined, b.cookie);
  const bookmarks = await call('bookmarks', 'GET', undefined, b.cookie);
  const saved = bookmarks.items.find((item) => item.postId === multiId);
  assert.equal(saved.post.media.length, 3, 'bookmarks carry the full media set');
  const exportResponse = await fetch('http://127.0.0.1:4324/api/auth/export',
    { headers: { cookie: a.cookie } });
  const exported = await exportResponse.json();
  const exportedMulti = exported.posts.find((post) => post.id === multiId);
  assert.deepEqual(exportedMulti.media.map((item) => item.url),
    ['https://cdn.test/clip.mp4', 'https://cdn.test/first.jpg', 'https://cdn.test/second.jpg'],
    'export includes every media URL in order');
  const exportedLegacy = exported.posts.find((post) => post.id === legacyId);
  assert.deepEqual(exportedLegacy.media.map((item) => item.url), ['https://cdn.test/legacy.jpg']);
  console.log('PASS multi display/order/alt, legacy synthesis, OG, bookmarks, export');

  // --- Quote + reply carry media; quoted embed shows the set ---
  const quoteId = await seedPost({
    authorId: b.id, content: 'اقتباس مع وسائط', quotedId: multiId,
    items: [{ type: 'image', url: 'https://cdn.test/quote.jpg', publicId: 'seed-quote' }]
  });
  const quote = await call(`posts/${quoteId}`);
  assert.equal(quote.post.media.length, 1);
  assert.equal(quote.post.quotedPost.media.length, 3, 'quoted embed carries all media');
  const replyId = await seedPost({
    authorId: b.id, content: 'رد متعدد', parentId: multiId,
    items: [
      { type: 'image', url: 'https://cdn.test/r1.jpg', publicId: 'seed-r1' },
      { type: 'image', url: 'https://cdn.test/r2.jpg', publicId: 'seed-r2' }
    ]
  });
  const replies = await call(`posts/${multiId}/replies`);
  assert.equal(replies.replies.find((reply) => reply.id === replyId).media.length, 2);
  console.log('PASS quote/reply media and quoted embed');

  // --- Visibility: protected, mute, private community ---
  await call('auth/profile', 'PATCH', { displayName: 'media_a', isProtected: true }, a.cookie);
  await call(`posts/${multiId}`, 'GET', undefined, '', 404);
  await call(`posts/${multiId}`, 'GET', undefined, b.cookie, 404);
  const protectedFeed = await call('posts?limit=20');
  assert.ok(!protectedFeed.posts.some((post) => post.id === multiId));
  const ownerView = await call(`posts/${multiId}`, 'GET', undefined, a.cookie);
  assert.equal(ownerView.post.media.length, 3);
  await call('auth/profile', 'PATCH', { displayName: 'media_a', isProtected: false }, a.cookie);
  await call('users/media_a/mute', 'POST', { muted: true }, b.cookie);
  const mutedFeed = await call('posts?limit=20', 'GET', undefined, b.cookie);
  assert.ok(!mutedFeed.posts.some((post) => post.id === multiId), 'muted author media hidden');
  await call('users/media_a/mute', 'POST', { muted: false }, b.cookie);
  await call('users/media_a/block', 'POST', { blocked: true }, b.cookie);
  const blockedFeed = await call('posts?limit=20', 'GET', undefined, b.cookie);
  assert.ok(!blockedFeed.posts.some((post) => post.id === multiId), 'blocked author media hidden');
  await call('users/media_a/block', 'POST', { blocked: false }, b.cookie);

  const community = await call('communities', 'POST',
    { name: 'نادي الوسائط', slug: 'media-club', visibility: 'private' }, a.cookie, 201);
  const [[communityRow]] = await direct.execute(
    'SELECT id FROM communities WHERE slug = ?', ['media-club']);
  const communityPostId = await seedPost({
    authorId: a.id, content: 'داخل مجتمع خاص', communityId: communityRow.id,
    items: [{ type: 'image', url: 'https://cdn.test/club.jpg', publicId: 'seed-club' }]
  });
  await call(`posts/${communityPostId}`, 'GET', undefined, '', 404);
  await call(`posts/${communityPostId}`, 'GET', undefined, b.cookie, 404);
  const memberView = await call(`posts/${communityPostId}`, 'GET', undefined, a.cookie);
  assert.equal(memberView.post.media.length, 1);
  console.log('PASS protected/mute/block/private-community media visibility');

  // --- Deletion: post, legacy, community, account ---
  await call(`posts/${multiId}`, 'DELETE', undefined, a.cookie);
  assert.equal(await mediaCount(multiId), 0, 'post_media rows cascade on post delete');
  assert.equal(await mediaCount(replyId), 0, 'reply media rows cascade with subtree');
  await call(`posts/${multiId}`, 'GET', undefined, '', 404);
  await call(`posts/${legacyId}`, 'DELETE', undefined, a.cookie);
  await call(`posts/${legacyId}`, 'GET', undefined, '', 404);
  console.log('PASS post + legacy deletion removes media rows');

  await call('communities/media-club', 'DELETE', undefined, a.cookie);
  assert.equal(await mediaCount(communityPostId), 0, 'community delete removes its media rows');
  const cPostId = await seedPost({
    authorId: c.id, content: 'منشور سيحذف مع الحساب',
    items: [
      { type: 'image', url: 'https://cdn.test/c1.jpg', publicId: 'seed-c1' },
      { type: 'video', url: 'https://cdn.test/c2.mp4', publicId: 'seed-c2' }
    ]
  });
  await call('auth/delete-account', 'POST',
    { password: c.password, confirmation: 'حذف حسابي' }, c.cookie);
  assert.equal(await mediaCount(cPostId), 0, 'account delete removes media rows');
  console.log('PASS community + account deletion removes media rows');

  // --- Media gateway: storage links never leave the API, copied gateway
  // links open only for holders who may see the referencing content ---
  const r2Url = (owner, ext = 'jpg') =>
    `https://pub-test.r2.dev/posts/user-${owner}/${randomUUID()}.${ext}`;
  const r2Item = (owner) => {
    const url = r2Url(owner);
    return { type: 'image', url, publicId: `r2:${url.split('.r2.dev/')[1]}` };
  };
  const publicMediaId = await seedPost({
    authorId: b.id, content: 'وسائط عامة عبر البوابة', items: [r2Item(b.id)]
  });
  const protectedMediaId = await seedPost({
    authorId: a.id, content: 'وسائط حساب محمي عبر البوابة', items: [r2Item(a.id)]
  });
  await call('communities', 'POST',
    { name: 'نادي البوابة', slug: 'gateway-club', visibility: 'private' }, a.cookie, 201);
  const [[gatewayCommunity]] = await direct.execute(
    'SELECT id FROM communities WHERE slug = ?', ['gateway-club']);
  const privateMediaId = await seedPost({
    authorId: a.id, content: 'وسائط مجتمع خاص عبر البوابة',
    communityId: gatewayCommunity.id, items: [r2Item(a.id)]
  });
  const dmUrl = r2Url(a.id);
  await direct.execute(
    `INSERT INTO direct_messages (sender_id, recipient_id, content, media_type, media_url, media_public_id)
     VALUES (?, ?, '', 'image', ?, ?)`,
    [a.id, b.id, dmUrl, `r2:${dmUrl.split('.r2.dev/')[1]}`]
  );
  const avatarUrl = r2Url(b.id);
  await direct.execute('UPDATE users SET avatar_url = ? WHERE id = ?', [avatarUrl, b.id]);
  await call('auth/profile', 'PATCH', { displayName: 'media_a', isProtected: true }, a.cookie);

  server.kill();
  await once(server, 'exit');
  await startServer({
    R2_ACCOUNT_ID: 'testaccount', R2_ACCESS_KEY_ID: 'TESTACCESSKEY',
    R2_SECRET_ACCESS_KEY: 'test-secret-not-real', R2_BUCKET: '3bot-blog-media',
    R2_PUBLIC_URL: 'https://pub-test.r2.dev'
  });
  const d = await mk('media_d');
  const gatewayFetch = (path, cookie = '') => fetch(`http://127.0.0.1:4324${path}`, {
    headers: cookie ? { cookie } : {}, redirect: 'manual'
  });
  const mediaPathOf = async (postId, cookie) => {
    const view = await call(`posts/${postId}`, 'GET', undefined, cookie);
    const url = view.post.media[0].url;
    assert.match(url, /^\/media\/[0-9a-f]{64}\?v=orig$/, 'serializer emits gateway path');
    assert.ok(!JSON.stringify(view).includes('r2.dev'), 'no storage link in post payload');
    return url;
  };
  const publicPath = await mediaPathOf(publicMediaId, '');
  const protectedPath = await mediaPathOf(protectedMediaId, a.cookie);
  const privatePath = await mediaPathOf(privateMediaId, a.cookie);
  const conversation = await call('messages/media_a', 'GET', undefined, b.cookie);
  const dmPath = conversation.messages.at(-1).mediaUrl;
  assert.match(dmPath, /^\/media\/[0-9a-f]{64}\?v=orig$/);
  assert.ok(!JSON.stringify(conversation).includes('r2.dev'), 'no storage link in DM payload');
  const profile = await call('users/media_b');
  assert.match(profile.user.avatarUrl, /^\/media\/[0-9a-f]{64}\?v=orig$/);

  const expectSigned = async (path, cookie, label) => {
    const response = await gatewayFetch(path, cookie);
    assert.equal(response.status, 302, `${label} -> ${response.status}`);
    const location = response.headers.get('location') || '';
    assert.match(location, /^https:\/\/testaccount\.r2\.cloudflarestorage\.com\/3bot-blog-media\/posts\//, label);
    assert.match(location, /X-Amz-Expires=120/, label);
    assert.match(location, /X-Amz-Signature=[0-9a-f]{64}/, label);
    return response;
  };
  const expectDenied = async (path, cookie, label) => {
    const response = await gatewayFetch(path, cookie);
    assert.equal(response.status, 404, `${label} -> ${response.status}`);
    assert.equal(response.headers.get('location'), null, label);
  };
  // Public media and avatar open for a visitor; protected/private/DM do not.
  const publicResponse = await expectSigned(publicPath, '', 'public media as visitor');
  assert.match(publicResponse.headers.get('cache-control') || '', /public/);
  await expectSigned(profile.user.avatarUrl, '', 'avatar as visitor');
  await expectDenied(protectedPath, '', 'protected media as visitor');
  await expectDenied(protectedPath, d.cookie, 'protected media as stranger');
  await expectDenied(privatePath, '', 'private community media as visitor');
  await expectDenied(privatePath, d.cookie, 'private community media as non-member');
  await expectDenied(dmPath, '', 'DM media as visitor');
  await expectDenied(dmPath, d.cookie, 'DM media as third party');
  // Holders with permission open theirs, with private caching.
  const ownerResponse = await expectSigned(protectedPath, a.cookie, 'protected media as owner');
  assert.match(ownerResponse.headers.get('cache-control') || '', /private, no-store/);
  await expectSigned(privatePath, a.cookie, 'private community media as owner');
  await expectSigned(dmPath, a.cookie, 'DM media as sender');
  await expectSigned(dmPath, b.cookie, 'DM media as recipient');
  // Approved follower gains protected media; approved member gains community media.
  await call('users/media_a/follow', 'POST', undefined, d.cookie);
  await call(`auth/follow-requests/${d.id}/approve`, 'POST', undefined, a.cookie);
  await expectSigned(protectedPath, d.cookie, 'protected media as approved follower');
  await direct.execute(
    "INSERT INTO community_members (community_id, user_id, role, status) VALUES (?, ?, 'member', 'approved')",
    [gatewayCommunity.id, d.id]
  );
  await expectSigned(privatePath, d.cookie, 'private community media as approved member');
  // Unknown and malformed refs answer the same 404.
  await expectDenied(`/media/${'0'.repeat(64)}?v=orig`, a.cookie, 'unknown ref');
  await expectDenied('/media/not-a-ref?v=orig', a.cookie, 'malformed ref');
  console.log('PASS media gateway: public/avatar open, protected/private/DM permission-checked');

  console.log('ALL SOCIAL5 INTEGRATION PASS');
} finally {
  if (server) server.kill();
  if (direct) await direct.end().catch(() => {});
  const cleanup = await mysql.createConnection({ host: '127.0.0.1', user: 'root', password: '', port });
  await cleanup.query('DROP DATABASE IF EXISTS ??', [db]);
  await cleanup.end();
}
