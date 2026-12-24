// Batch 4 (direct messages + communities) local integration. Run
// explicitly with a disposable MariaDB on loopback:
//   TEST_MARIADB_PORT=<port> node tests/local-integration-social4.mjs
// Never inherit service credentials; the database is created fresh here.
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
async function startServer() {
  server = spawn(process.execPath, ['server.js'], {
    env: {
      PORT: '4323', SESSION_SECRET: sessionSecret, ADMIN_PASSWORD: adminPass,
      DATABASE_URL: 'mysql://root@127.0.0.1:' + port + '/' + db + '?ssl-mode=disabled'
    }, stdio: ['ignore', 'pipe', 'inherit']
  });
  await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => { throw Error('Server stopped'); })]);
}
async function call(path, method = 'GET', body, cookie = '', status = 200) {
  const response = await fetch('http://127.0.0.1:4323/api/' + path, {
    method, headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:4323', cookie },
    body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error'
  });
  const data = await response.json().catch(() => ({}));
  assert.equal(response.status, status,
    `${method} ${path} -> ${response.status} (want ${status}) ${JSON.stringify(data).slice(0, 300)}`);
  const session = response.headers.get('set-cookie') || '';
  return { ...data, cookie: session.split(';')[0] || cookie };
}
const ids = (posts) => posts.map((post) => post.id);
try {
  await startServer();
  const mk = async (username) => {
    const account = { username, displayName: username, password: randomUUID() };
    const reg = await call('auth/register', 'POST', account, '', 201);
    return { ...account, id: reg.user.id, cookie: reg.cookie };
  };
  const a = await mk('user_a');
  const b = await mk('user_b');
  const c = await mk('user_c');
  const d = await mk('user_d');
  const e = await mk('user_e');
  const admin = await call('admin/login', 'POST', { password: adminPass });

  // --- DM basics: send, unread, list, open marks read, pagination ---
  const secret = 'رسالة سرية جدًا لا تظهر في البحث';
  const sent = await call('messages/user_b', 'POST', { content: secret }, a.cookie, 201);
  assert.equal(sent.message.mine, true);
  await call('messages/user_b', 'POST', { content: 'رسالة ثانية' }, a.cookie, 201);
  assert.equal((await call('messages/unread-count', 'GET', undefined, b.cookie)).unreadCount, 2);
  assert.equal((await call('auth/me', 'GET', undefined, b.cookie)).unreadMessageCount, 2);
  let list = await call('messages', 'GET', undefined, b.cookie);
  assert.equal(list.conversations.length, 1);
  assert.equal(list.conversations[0].user.username, 'user_a');
  assert.equal(list.conversations[0].unreadCount, 2);
  // Notification exists without message text and targets the conversation.
  let bNotifs = (await call('notifications?limit=50', 'GET', undefined, b.cookie)).notifications;
  assert.equal(bNotifs.filter((n) => n.type === 'direct_message').length, 2);
  assert.ok(bNotifs.every((n) => !JSON.stringify(n).includes(secret)), 'no DM text in notifications');
  assert.equal(bNotifs[0].targetPath, '/messages/user_a');
  // Third party and guest cannot read the conversation; search has no DM.
  const cList = await call('messages', 'GET', undefined, c.cookie);
  assert.equal(cList.conversations.length, 0);
  const cView = await call('messages/user_a', 'GET', undefined, c.cookie);
  assert.equal(cView.messages.length, 0, 'third party sees no messages');
  await call('messages', 'GET', undefined, '', 401);
  await call('messages/user_b', 'GET', undefined, '', 401);
  const search = await call(`search?q=${encodeURIComponent('سرية جدًا')}`);
  assert.equal(search.posts.length, 0, 'DM text never in search');
  // GET remains read-only; explicit read action clears DM notifications.
  const convo = await call('messages/user_a?limit=1', 'GET', undefined, b.cookie);
  assert.equal(convo.messages.length, 1);
  assert.ok(convo.nextBeforeId, 'older page cursor');
  const older = await call(`messages/user_a?limit=1&before=${convo.nextBeforeId}`, 'GET', undefined, b.cookie);
  assert.equal(older.messages[0].content, secret);
  assert.equal((await call('messages/unread-count', 'GET', undefined, b.cookie)).unreadCount, 2);
  await call('messages/user_a/read', 'POST', undefined, b.cookie);
  assert.equal((await call('messages/unread-count', 'GET', undefined, b.cookie)).unreadCount, 0);
  bNotifs = (await call('notifications?limit=50', 'GET', undefined, b.cookie)).notifications;
  assert.ok(bNotifs.filter((n) => n.type === 'direct_message').every((n) => n.readAt),
    'opening conversation reads DM notifications');
  // Delete own message only.
  await call(`messages/by-id/${sent.message.id}`, 'DELETE', undefined, b.cookie, 403);
  await call(`messages/by-id/${sent.message.id}`, 'DELETE', undefined, a.cookie);
  const afterDelete = await call('messages/user_a', 'GET', undefined, b.cookie);
  assert.ok(!afterDelete.messages.some((m) => m.id === sent.message.id));
  await call('messages/user_a', 'POST', { content: '' }, b.cookie, 400);
  await call('messages/user_b', 'POST', { content: 'x'.repeat(10001) }, a.cookie, 400);
  await call('messages/user_a', 'POST', { content: 'لنفسي' }, a.cookie, 400);
  console.log('PASS DM send/list/unread/read/pagination/delete/privacy');

  // --- DM gates: mute silences, block prevents, protected, banned ---
  await call('users/user_c/mute', 'POST', { muted: true }, b.cookie);
  await call('messages/user_b', 'POST', { content: 'من مكتوم' }, c.cookie, 201);
  assert.equal((await call('messages/unread-count', 'GET', undefined, b.cookie)).unreadCount, 0,
    'muted sender never counts');
  bNotifs = (await call('notifications?limit=50', 'GET', undefined, b.cookie)).notifications;
  assert.ok(!bNotifs.some((n) => n.actor?.username === 'user_c'), 'muted sender never notified');
  list = await call('messages', 'GET', undefined, b.cookie);
  const mutedConvo = list.conversations.find((item) => item.user.username === 'user_c');
  assert.equal(mutedConvo.unreadCount, 0);
  assert.equal(mutedConvo.isMuted, true);
  await call('users/user_c/mute', 'POST', { muted: false }, b.cookie);

  await call('users/user_d/block', 'POST', { blocked: true }, b.cookie);
  await call('messages/user_b', 'POST', { content: 'محظور' }, d.cookie, 403);
  await call('messages/user_d', 'POST', { content: 'أنا الحاظر' }, b.cookie, 403);
  await call('users/user_d/block', 'POST', { blocked: false }, b.cookie);
  await call('messages/user_b', 'POST', { content: 'بعد إلغاء الحظر' }, d.cookie, 201);

  // Protected recipient: only approved followers / followed accounts.
  await call('auth/profile', 'PATCH', { displayName: 'user_e', isProtected: true }, e.cookie);
  await call('messages/user_e', 'POST', { content: 'مرحبًا' }, a.cookie, 403);
  await call('users/user_e/follow', 'POST', {}, a.cookie); // pending request
  await call('messages/user_e', 'POST', { content: 'مرحبًا' }, a.cookie, 403);
  await call(`auth/follow-requests/${a.id}/approve`, 'POST', {}, e.cookie);
  await call('messages/user_e', 'POST', { content: 'مرحبًا بعد القبول' }, a.cookie, 201);
  // Recipient follows sender also opens the gate.
  await call('users/user_c/follow', 'POST', {}, e.cookie);
  await call('messages/user_e', 'POST', { content: 'من متابَع' }, c.cookie, 201);
  await call('messages/user_e', 'POST', { content: 'من غريب' }, d.cookie, 403);

  // Admin-banned sender cannot log in/send; banned recipient is 404.
  await call(`admin/users/${d.id}/ban`, 'PATCH', { banned: true, reason: 'اختبار' }, admin.cookie);
  await call('messages/user_d', 'POST', { content: 'إلى محظور' }, a.cookie, 404);
  await call(`admin/users/${d.id}/ban`, 'PATCH', { banned: false }, admin.cookie);
  // Ban/unban bumped session_version; sign in again for later steps.
  d.cookie = (await call('auth/login', 'POST',
    { username: d.username, password: d.password })).cookie;
  console.log('PASS DM mute/block/protected/banned gates');

  // --- Communities: create, public join, private request/invite ---
  const pub = await call('communities', 'POST',
    { name: 'مجتمع عام', slug: 'public-club', description: 'للجميع', visibility: 'public' }, a.cookie, 201);
  assert.equal(pub.community.viewerRole, 'owner');
  await call('communities', 'POST',
    { name: 'مكرر', slug: 'public-club', visibility: 'public' }, b.cookie, 409);
  await call('communities', 'POST',
    { name: 'محجوز', slug: 'messages', visibility: 'public' }, b.cookie, 400);
  const priv = await call('communities', 'POST',
    { name: 'مجتمع خاص', slug: 'private-club', description: 'للأعضاء', visibility: 'private' }, a.cookie, 201);
  assert.equal(priv.community.visibility, 'private');

  let discovery = await call('communities');
  assert.ok(discovery.communities.some((item) => item.slug === 'public-club'));
  assert.ok(!discovery.communities.some((item) => item.slug === 'private-club'),
    'private community not in public discovery');
  discovery = await call('communities', 'GET', undefined, a.cookie);
  assert.ok(discovery.mine.some((item) => item.slug === 'private-club'));

  // Private detail for non-member: identity only.
  let detail = await call('communities/private-club', 'GET', undefined, b.cookie);
  assert.equal(detail.canViewContent, false);
  assert.equal(detail.community.memberCount, null);
  assert.deepEqual(detail.members, []);
  // Join request + approval.
  let join = await call('communities/private-club/join', 'POST', {}, b.cookie);
  assert.equal(join.status, 'pending');
  detail = await call('communities/private-club', 'GET', undefined, a.cookie);
  assert.equal(detail.requests.length, 1);
  await call(`communities/private-club/requests/${b.id}/approve`, 'POST', {}, c.cookie, 403);
  await call(`communities/private-club/requests/${b.id}/approve`, 'POST', {}, a.cookie);
  detail = await call('communities/private-club', 'GET', undefined, b.cookie);
  assert.equal(detail.canViewContent, true);
  // Invite flow.
  await call('communities/private-club/invite', 'POST', { username: 'user_c' }, b.cookie, 403);
  await call('communities/private-club/invite', 'POST', { username: 'user_c' }, a.cookie, 201);
  discovery = await call('communities', 'GET', undefined, c.cookie);
  assert.equal(discovery.mine.find((item) => item.slug === 'private-club').viewerStatus, 'invited');
  join = await call('communities/private-club/join', 'POST', {}, c.cookie);
  assert.equal(join.status, 'approved');
  // Public join is instant.
  join = await call('communities/public-club/join', 'POST', {}, b.cookie);
  assert.equal(join.status, 'approved');
  console.log('PASS community create/discovery/private request/invite/public join');

  // --- Community posts: exclusivity across every surface ---
  const privPost = await call('posts', 'POST',
    { type: 'text', content: 'منشور خاص بالأعضاء #سرّي @user_d', communitySlug: 'private-club' }, a.cookie, 201);
  assert.ok(privPost.communityId);
  const pubPost = await call('posts', 'POST',
    { type: 'text', content: 'منشور مجتمع عام #عام', communitySlug: 'public-club' }, a.cookie, 201);
  const generalPost = await call('posts', 'POST',
    { type: 'text', content: 'منشور عام عادي #عام' }, a.cookie, 201);
  await call('posts', 'POST',
    { type: 'text', content: 'لست عضوًا', communitySlug: 'private-club' }, d.cookie, 403);

  // Home + profile exclude all community posts for everyone.
  for (const cookie of ['', a.cookie, b.cookie]) {
    const home = await call('posts', 'GET', undefined, cookie);
    assert.ok(!ids(home.posts).includes(privPost.id), 'private post not in home');
    assert.ok(!ids(home.posts).includes(pubPost.id), 'public community post not in home');
    assert.ok(ids(home.posts).includes(generalPost.id));
    const profile = await call('users/user_a', 'GET', undefined, cookie);
    assert.ok(!ids(profile.posts).includes(privPost.id), 'private post not in profile');
    assert.ok(!ids(profile.posts).includes(pubPost.id), 'public community post not in profile');
  }
  // Single post: private members+admin only; public readable by link.
  await call(`posts/${privPost.id}`, 'GET', undefined, '', 404);
  await call(`posts/${privPost.id}`, 'GET', undefined, d.cookie, 404);
  assert.equal((await call(`posts/${privPost.id}`, 'GET', undefined, b.cookie)).post.community.slug, 'private-club');
  assert.ok((await call(`posts/${privPost.id}`, 'GET', undefined, admin.cookie)).post);
  assert.ok((await call(`posts/${pubPost.id}`)).post, 'public community post readable by direct link');
  // Search/tag/trending: members only, tagged.
  let found = await call(`search?q=${encodeURIComponent('منشور خاص')}`, 'GET', undefined, d.cookie);
  assert.ok(!ids(found.posts).includes(privPost.id), 'private post not in non-member search');
  found = await call(`search?q=${encodeURIComponent('منشور خاص')}`, 'GET', undefined, b.cookie);
  const foundPriv = found.posts.find((post) => post.id === privPost.id);
  assert.ok(foundPriv && foundPriv.community.slug === 'private-club', 'member search shows tagged community post');
  found = await call(`search?q=${encodeURIComponent('منشور مجتمع عام')}`);
  assert.ok(!ids(found.posts).includes(pubPost.id), 'public community post not in guest search');
  let tag = await call(`tags/${encodeURIComponent('سرّي')}`, 'GET', undefined, d.cookie);
  assert.equal(tag.postCount, 0);
  tag = await call(`tags/${encodeURIComponent('سرّي')}`, 'GET', undefined, b.cookie);
  assert.equal(tag.postCount, 1);
  const trendingGuest = await call('trending');
  assert.ok(!trendingGuest.tags.some((item) => item.tag === 'سرّي'), 'private tag not trending for guest');
  // Mention of non-member in private post does not notify.
  const dNotifs = (await call('notifications?limit=50', 'GET', undefined, d.cookie)).notifications;
  assert.ok(!dNotifs.some((n) => n.postId === privPost.id), 'no mention leak from private community');
  // Repost/quote of community posts banned; quote into community allowed.
  await call(`posts/${privPost.id}/repost`, 'POST', {}, b.cookie, 403);
  await call(`posts/${pubPost.id}/repost`, 'POST', {}, b.cookie, 403);
  await call(`posts/${privPost.id}/quote`, 'POST', { content: 'اقتباس للخارج' }, b.cookie, 403);
  await call(`posts/${pubPost.id}/quote`, 'POST', { content: 'اقتباس عام' }, b.cookie, 403);
  const quoteIn = await call(`posts/${generalPost.id}/quote`, 'POST',
    { content: 'اقتباس داخل الخاص', communitySlug: 'private-club' }, b.cookie, 201);
  await call(`posts/${quoteIn.id}`, 'GET', undefined, d.cookie, 404);
  assert.ok((await call(`posts/${quoteIn.id}`, 'GET', undefined, c.cookie)).post);
  // Like/reply inside community by membership; reply inherits community.
  await call(`posts/${privPost.id}/like`, 'POST', {}, b.cookie);
  await call(`posts/${privPost.id}/like`, 'POST', {}, d.cookie, 404);
  const reply = await call(`posts/${privPost.id}/replies`, 'POST',
    { type: 'text', content: 'رد داخل الخاص' }, b.cookie, 201);
  await call(`posts/${reply.id}`, 'GET', undefined, d.cookie, 404);
  await call(`posts/${privPost.id}/replies`, 'POST', { type: 'text', content: 'رد غريب' }, d.cookie, 404);
  // Bookmark then leave -> unavailable.
  await call(`posts/${privPost.id}/bookmark`, 'POST', {}, c.cookie);
  await call('communities/private-club/leave', 'POST', {}, c.cookie);
  const bookmarks = await call('bookmarks', 'GET', undefined, c.cookie);
  assert.ok(bookmarks.items.some((item) => item.postId === privPost.id && item.unavailable),
    'bookmark of private post unavailable after leaving');
  await call('communities/private-club/join', 'POST', {}, c.cookie); // pending again
  await call(`communities/private-club/requests/${c.id}/approve`, 'POST', {}, a.cookie);
  // Report reaches admin marked with community.
  await call(`posts/${privPost.id}/report`, 'POST', { reason: 'بلاغ اختبار' }, b.cookie, 201);
  const reports = await call('admin/reports?status=open', 'GET', undefined, admin.cookie);
  const communityReport = reports.reports.find((r) => r.postId === privPost.id);
  assert.ok(communityReport && communityReport.post.community.slug === 'private-club');
  console.log('PASS community post exclusivity: home/profile/search/tag/trending/mention/repost/quote/bookmark/report');

  // Restart resets the in-memory general API limiter (all calls share
  // 127.0.0.1); database and session secret persist, so cookies stay valid.
  server.kill();
  await once(server, 'exit');
  await startServer();

  // --- Roles: moderator, remove/ban, transfer, hide post ---
  await call(`communities/private-club/members/${b.id}/role`, 'POST', { role: 'moderator' }, c.cookie, 403);
  await call(`communities/private-club/members/${b.id}/role`, 'POST', { role: 'moderator' }, a.cookie);
  // Moderator cannot ban owner or fellow moderator; can hide posts.
  await call(`communities/private-club/members/${a.id}/ban`, 'POST', {}, b.cookie, 403);
  const modPost = await call('posts', 'POST',
    { type: 'text', content: 'منشور سيُخفى', communitySlug: 'private-club' }, c.cookie, 201);
  await call(`communities/private-club/posts/${modPost.id}/hide`, 'POST', {}, b.cookie);
  detail = await call('communities/private-club', 'GET', undefined, a.cookie);
  assert.ok(!ids(detail.posts).includes(modPost.id), 'moderator-hidden post gone from community');
  // Moderator bans member; banned cannot rejoin or post.
  await call(`communities/private-club/members/${c.id}/ban`, 'POST', {}, b.cookie);
  await call('communities/private-club/join', 'POST', {}, c.cookie, 403);
  await call('posts', 'POST', { type: 'text', content: 'محظور', communitySlug: 'private-club' }, c.cookie, 403);
  detail = await call('communities/private-club', 'GET', undefined, c.cookie);
  assert.equal(detail.canViewContent, false);
  await call(`communities/private-club/members/${c.id}/unban`, 'POST', {}, b.cookie);
  join = await call('communities/private-club/join', 'POST', {}, c.cookie);
  assert.equal(join.status, 'pending');
  await call(`communities/private-club/requests/${c.id}/reject`, 'POST', {}, b.cookie);
  // Owner cannot leave; transfer works, old owner becomes moderator.
  await call('communities/public-club/leave', 'POST', {}, a.cookie, 400);
  await call('communities/public-club/transfer', 'POST', { userId: b.id }, a.cookie);
  detail = await call('communities/public-club', 'GET', undefined, b.cookie);
  assert.equal(detail.community.viewerRole, 'owner');
  detail = await call('communities/public-club', 'GET', undefined, a.cookie);
  assert.equal(detail.community.viewerRole, 'moderator');
  await call('communities/public-club/transfer', 'POST', { userId: a.id }, b.cookie);
  console.log('PASS community roles/moderation/ban/transfer/hide');

  // --- Admin oversight: list, hide community, delete community ---
  let adminCommunities = await call('admin/communities', 'GET', undefined, admin.cookie);
  assert.ok(adminCommunities.communities.some((item) => item.slug === 'private-club'));
  const privId = adminCommunities.communities.find((item) => item.slug === 'private-club').id;
  await call(`admin/communities/${privId}/hidden`, 'PATCH', { hidden: true }, admin.cookie);
  await call('communities/private-club', 'GET', undefined, a.cookie, 404);
  await call(`posts/${privPost.id}`, 'GET', undefined, b.cookie, 404);
  assert.ok((await call('communities/private-club', 'GET', undefined, admin.cookie)).community);
  await call(`admin/communities/${privId}/hidden`, 'PATCH', { hidden: false }, admin.cookie);
  assert.ok((await call(`posts/${privPost.id}`, 'GET', undefined, b.cookie)).post);
  // Owner deletes public community with its posts.
  await call('communities/public-club', 'DELETE', undefined, b.cookie, 403);
  await call('communities/public-club', 'DELETE', undefined, a.cookie);
  await call('communities/public-club', 'GET', undefined, a.cookie, 404);
  await call(`posts/${pubPost.id}`, 'GET', undefined, a.cookie, 404);
  console.log('PASS admin community list/hide/delete + owner delete');

  // --- Export + account deletion cleanup ---
  const exportResponse = await fetch('http://127.0.0.1:4323/api/auth/export',
    { headers: { cookie: a.cookie } });
  assert.equal(exportResponse.status, 200);
  const exported = await exportResponse.json();
  assert.ok(exported.directMessages.some((m) => m.otherUsername === 'user_b'));
  assert.ok(exported.communities.some((item) => item.slug === 'private-club' && item.role === 'owner'));
  assert.ok(exported.posts.some((post) => post.community?.slug === 'private-club'));
  // Deleting owner account deletes owned community + DMs.
  await call('auth/delete-account', 'POST',
    { password: a.password, confirmation: 'حذف حسابي' }, a.cookie);
  await call('communities/private-club', 'GET', undefined, b.cookie, 404);
  await call(`posts/${privPost.id}`, 'GET', undefined, b.cookie, 404);
  list = await call('messages', 'GET', undefined, b.cookie);
  assert.ok(!list.conversations.some((item) => item.user.username === 'user_a'),
    'DMs cleaned on account deletion');
  console.log('PASS export includes DMs/communities; account deletion cleans both');

  console.log('ALL SOCIAL4 INTEGRATION PASS');
} finally {
  if (server) server.kill();
  const cleanup = await mysql.createConnection({ host: '127.0.0.1', user: 'root', password: '', port });
  await cleanup.query('DROP DATABASE IF EXISTS ??', [db]);
  await cleanup.end();
}
