// Batch 3 (hashtags, unified search, trending, notifications) local
// integration. Run explicitly with a disposable MariaDB on loopback:
//   TEST_MARIADB_PORT=<port> node tests/local-integration-social3.mjs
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
      PORT: '4322', SESSION_SECRET: sessionSecret, ADMIN_PASSWORD: adminPass,
      DATABASE_URL: 'mysql://root@127.0.0.1:' + port + '/' + db + '?ssl=disabled'
    }, stdio: ['ignore', 'pipe', 'inherit']
  });
  await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => { throw Error('Server stopped'); })]);
}
async function call(path, method = 'GET', body, cookie = '', status = 200) {
  const response = await fetch('http://127.0.0.1:4322/api/' + path, {
    method, headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:4322', cookie },
    body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error'
  });
  const data = await response.json().catch(() => ({}));
  assert.equal(response.status, status,
    `${method} ${path} -> ${response.status} (want ${status}) ${JSON.stringify(data).slice(0, 300)}`);
  const session = response.headers.get('set-cookie') || '';
  return { ...data, cookie: session.split(';')[0] || cookie };
}
const ids = (posts) => posts.map((post) => post.id);
const notifTypes = async (user) =>
  (await call('notifications?limit=50', 'GET', undefined, user.cookie)).notifications;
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

  // --- Hashtag/mention extraction at creation + mention notification ---
  const aPost = await call('posts', 'POST', {
    type: 'text',
    content: 'منشور أول #تقنية #Tech #تقنية مرحبًا @user_b و @user_a و @ghost_user <script>alert(1)</script>'
  }, a.cookie, 201);
  assert.deepEqual(aPost.hashtags, ['تقنية', 'tech']);
  const aShown = await call(`posts/${aPost.id}`);
  assert.deepEqual(aShown.post.hashtags, ['تقنية', 'tech']);
  assert.deepEqual(aShown.post.mentions, ['user_b', 'user_a'], 'ghost mention is not linked');
  let bNotifs = await notifTypes(b);
  assert.equal(bNotifs.length, 1);
  assert.equal(bNotifs[0].type, 'mention');
  assert.equal(bNotifs[0].targetPath, `/p/${aPost.id}`);
  assert.equal((await notifTypes(a)).length, 0, 'no self-mention notification');
  assert.equal((await call('auth/me', 'GET', undefined, b.cookie)).unreadNotificationCount, 1);
  console.log('PASS hashtag/mention extraction, normalization, mention notification');

  // --- Tag page, search, trending (guest) ---
  let tag = await call(`tags/${encodeURIComponent('تقنية')}`);
  assert.deepEqual(ids(tag.posts), [aPost.id]);
  assert.equal(tag.postCount, 1);
  let search = await call(`search?q=${encodeURIComponent('#تقنية')}`);
  assert.equal(search.kind, 'hashtag');
  assert.deepEqual(ids(search.posts), [aPost.id]);
  assert.ok(search.hashtags.some((item) => item.tag === 'تقنية' && item.count === 1));
  search = await call(`search?q=${encodeURIComponent('منشور أول')}`);
  assert.deepEqual(ids(search.posts), [aPost.id]);
  search = await call('search?q=user_b');
  assert.ok(search.users.some((user) => user.username === 'user_b'));
  let trending = await call('trending');
  assert.ok(trending.tags.some((item) => item.tag === 'تقنية' && item.count === 1));
  assert.ok(trending.tags.some((item) => item.tag === 'tech'));
  await call('search?q=x', 'GET', undefined, '', 400);
  const escaped = await call(`search?q=${encodeURIComponent('100%_')}`);
  assert.equal(escaped.posts.length, 0, 'LIKE wildcards stay literal');
  await call(`tags/${encodeURIComponent('123')}`, 'GET', undefined, '', 400);
  console.log('PASS tag page, unified search sections, trending');

  // --- Like/repost notifications + undo removes them ---
  await call(`posts/${aPost.id}/like`, 'POST', {}, b.cookie);
  let aNotifs = await notifTypes(a);
  assert.deepEqual(aNotifs.map((n) => n.type), ['like']);
  await call(`posts/${aPost.id}/like`, 'POST', {}, b.cookie); // unlike
  assert.equal((await notifTypes(a)).length, 0, 'unlike removes notification');
  await call(`posts/${aPost.id}/like`, 'POST', {}, b.cookie); // like again
  await call(`posts/${aPost.id}/repost`, 'POST', {}, b.cookie);
  aNotifs = await notifTypes(a);
  assert.deepEqual(aNotifs.map((n) => n.type).sort(), ['like', 'repost']);
  await call(`posts/${aPost.id}/repost`, 'POST', {}, b.cookie); // unrepost
  assert.deepEqual((await notifTypes(a)).map((n) => n.type), ['like']);
  // Own like never notifies.
  await call(`posts/${aPost.id}/like`, 'POST', {}, a.cookie);
  assert.equal((await notifTypes(a)).length, 1);
  console.log('PASS like/repost notifications, undo, no self-notification');

  // --- Quote + reply notifications (primary only, no mention duplicate) ---
  const cQuote = await call(`posts/${aPost.id}/quote`, 'POST',
    { content: 'اقتباس #تقنية @user_a' }, c.cookie, 201);
  assert.deepEqual(cQuote.hashtags, ['تقنية']);
  aNotifs = await notifTypes(a);
  assert.equal(aNotifs.filter((n) => n.postId === cQuote.id).length, 1);
  assert.equal(aNotifs.find((n) => n.postId === cQuote.id).type, 'quote');
  tag = await call(`tags/${encodeURIComponent('تقنية')}`);
  assert.equal(tag.postCount, 2);
  const bReply = await call(`posts/${aPost.id}/replies`, 'POST',
    { type: 'text', content: 'رد #ردود @user_a' }, b.cookie, 201);
  aNotifs = await notifTypes(a);
  assert.equal(aNotifs.filter((n) => n.postId === bReply.id).length, 1);
  assert.equal(aNotifs.find((n) => n.postId === bReply.id).type, 'reply');
  tag = await call(`tags/${encodeURIComponent('ردود')}`);
  assert.deepEqual(ids(tag.posts), [bReply.id], 'reply hashtags are discoverable');
  console.log('PASS quote/reply notifications without mention duplicates');

  // --- Follow / follow request / approve / reject notifications ---
  await call('users/user_a/follow', 'POST', {}, d.cookie);
  assert.ok((await notifTypes(a)).some((n) => n.type === 'follow' && n.actor.username === 'user_d'));
  await call('users/user_a/follow', 'POST', {}, d.cookie); // unfollow
  assert.ok(!(await notifTypes(a)).some((n) => n.type === 'follow'), 'unfollow removes notification');

  await call('auth/profile', 'PATCH', { displayName: 'user_e', bio: '', isProtected: true }, e.cookie);
  await call('users/user_e/follow', 'POST', {}, a.cookie); // pending
  assert.ok((await notifTypes(e)).some((n) => n.type === 'follow_request' && n.actor.username === 'user_a'));
  await call(`auth/follow-requests/${a.id}/approve`, 'POST', {}, e.cookie);
  assert.ok((await notifTypes(a)).some((n) => n.type === 'follow_approved' && n.actor.username === 'user_e'));
  await call('users/user_e/follow', 'POST', {}, d.cookie); // pending
  assert.ok((await notifTypes(e)).some((n) => n.type === 'follow_request' && n.actor.username === 'user_d'));
  await call(`auth/follow-requests/${d.id}/reject`, 'POST', {}, e.cookie);
  assert.ok(!(await notifTypes(e)).some((n) => n.actor?.username === 'user_d'),
    'rejected request notification is removed');
  console.log('PASS follow/request/approve/reject notifications');

  // --- Protected content never leaks via tag/search/trending/mention ---
  const ePost = await call('posts', 'POST',
    { type: 'text', content: 'محتوى محمي #سرّي @user_b @user_a' }, e.cookie, 201);
  assert.deepEqual(ePost.hashtags, ['سري']);
  assert.ok(!(await notifTypes(b)).some((n) => n.postId === ePost.id),
    'mentioned non-follower is not notified about protected post');
  assert.ok((await notifTypes(a)).some((n) => n.type === 'mention' && n.postId === ePost.id),
    'approved follower mention is notified');
  for (const cookie of ['', b.cookie]) {
    const hiddenTag = await call(`tags/${encodeURIComponent('سري')}`, 'GET', undefined, cookie);
    assert.equal(hiddenTag.posts.length, 0);
    assert.equal(hiddenTag.postCount, 0);
    const hiddenSearch = await call(`search?q=${encodeURIComponent('#سري')}`, 'GET', undefined, cookie);
    assert.equal(hiddenSearch.posts.length, 0);
    assert.equal(hiddenSearch.hashtags.length, 0, 'protected-only tag existence does not leak');
    const hiddenText = await call(`search?q=${encodeURIComponent('محتوى محمي')}`, 'GET', undefined, cookie);
    assert.equal(hiddenText.posts.length, 0);
    const hiddenTrending = await call('trending', 'GET', undefined, cookie);
    assert.ok(!hiddenTrending.tags.some((item) => item.tag === 'سري'));
  }
  tag = await call(`tags/${encodeURIComponent('سري')}`, 'GET', undefined, a.cookie);
  assert.deepEqual(ids(tag.posts), [ePost.id], 'approved follower sees protected tag');
  // A public reply under a protected post is equally undiscoverable.
  const aReplyUnderE = await call(`posts/${ePost.id}/replies`, 'POST',
    { type: 'text', content: 'رد تحت المحمي #تحت_المحمي' }, a.cookie, 201);
  assert.equal((await call(`tags/${encodeURIComponent('تحت_المحمي')}`)).posts.length, 0);
  assert.equal((await call(`search?q=${encodeURIComponent('رد تحت المحمي')}`)).posts.length, 0);
  assert.deepEqual(
    ids((await call(`tags/${encodeURIComponent('تحت_المحمي')}`, 'GET', undefined, a.cookie)).posts),
    [aReplyUnderE.id]
  );
  // Protected author's reply does not notify a parent author who cannot see it.
  const bPost = await call('posts', 'POST', { type: 'text', content: 'منشور ب العام' }, b.cookie, 201);
  const eReply = await call(`posts/${bPost.id}/replies`, 'POST',
    { type: 'text', content: 'رد محمي على ب' }, e.cookie, 201);
  assert.ok(!(await notifTypes(b)).some((n) => n.postId === eReply.id));
  console.log('PASS protected leak guards: tag/search/trending/mention/reply/ancestors');

  // --- Mute: no notification from a muted actor, muted author unsearchable ---
  const aPost2 = await call('posts', 'POST', { type: 'text', content: 'منشور أ الثاني #تقنية' }, a.cookie, 201);
  await call('users/user_b/mute', 'POST', { muted: true }, a.cookie);
  await call(`posts/${aPost2.id}/like`, 'POST', {}, b.cookie);
  assert.ok(!(await notifTypes(a)).some((n) => n.postId === aPost2.id),
    'muted actor creates no notification');
  search = await call('search?q=user_b', 'GET', undefined, a.cookie);
  assert.ok(!search.users.some((user) => user.username === 'user_b'), 'muted user hidden from search');
  tag = await call(`tags/${encodeURIComponent('ردود')}`, 'GET', undefined, a.cookie);
  assert.equal(tag.posts.length, 0, 'muted author reply hidden from tag page');
  await call('users/user_b/mute', 'POST', { muted: false }, a.cookie);
  await call(`posts/${aPost2.id}/like`, 'POST', {}, b.cookie); // unlike
  await call(`posts/${aPost2.id}/like`, 'POST', {}, b.cookie); // like again
  assert.ok((await notifTypes(a)).some((n) => n.type === 'like' && n.postId === aPost2.id));
  console.log('PASS mute notification/search/tag guards');

  // --- Block: search + notifications hide both ways while blocked ---
  await call('users/user_a/block', 'POST', { blocked: true }, c.cookie);
  search = await call('search?q=user_c', 'GET', undefined, a.cookie);
  assert.ok(!search.users.some((user) => user.username === 'user_c'));
  search = await call(`search?q=${encodeURIComponent('اقتباس')}`, 'GET', undefined, a.cookie);
  assert.ok(!ids(search.posts).includes(cQuote.id), 'blocked author quote hidden from search');
  assert.ok(!(await notifTypes(a)).some((n) => n.actor?.username === 'user_c'),
    'notifications from blocked actor are hidden');
  await call('users/user_a/block', 'POST', { blocked: false }, c.cookie);
  assert.ok((await notifTypes(a)).some((n) => n.actor?.username === 'user_c'),
    'unblock restores notification visibility');
  console.log('PASS block search/notification guards');

  // --- Admin hide + ban remove content and notifications from discovery ---
  await call(`admin/posts/${aPost.id}/visibility`, 'PATCH', { hidden: true }, admin.cookie);
  tag = await call(`tags/${encodeURIComponent('تقنية')}`);
  assert.ok(!ids(tag.posts).includes(aPost.id), 'hidden post leaves tag page');
  search = await call(`search?q=${encodeURIComponent('منشور أول')}`);
  assert.equal(search.posts.length, 0);
  assert.ok(!(await notifTypes(a)).some((n) => n.type === 'like' && n.postId === aPost.id),
    'like notification hides with its post');
  await call(`admin/posts/${aPost.id}/visibility`, 'PATCH', { hidden: false }, admin.cookie);
  assert.ok(ids((await call(`tags/${encodeURIComponent('تقنية')}`)).posts).includes(aPost.id));

  const dPost = await call('posts', 'POST', { type: 'text', content: 'منشور د #تقنية' }, d.cookie, 201);
  await call(`posts/${aPost.id}/like`, 'POST', {}, d.cookie);
  assert.ok((await notifTypes(a)).some((n) => n.actor?.username === 'user_d'));
  await call(`admin/users/${d.id}/ban`, 'PATCH', { banned: true }, admin.cookie);
  assert.ok(!(await notifTypes(a)).some((n) => n.actor?.username === 'user_d'),
    'banned actor notifications are hidden');
  assert.ok(!ids((await call(`tags/${encodeURIComponent('تقنية')}`)).posts).includes(dPost.id));
  search = await call('search?q=user_d');
  assert.ok(!search.users.some((user) => user.username === 'user_d'));
  await call(`admin/users/${d.id}/ban`, 'PATCH', { banned: false }, admin.cookie);
  console.log('PASS admin hide/ban discovery and notification guards');

  // --- Read state: guest 401, mark one, mark all, unread badge ---
  await call('notifications', 'GET', undefined, '', 401);
  await call('notifications/unread-count', 'GET', undefined, '', 401);
  let aList = await call('notifications?limit=50', 'GET', undefined, a.cookie);
  assert.ok(aList.unreadCount > 0);
  const firstUnread = aList.notifications.find((n) => !n.readAt);
  const marked = await call(`notifications/${firstUnread.id}/read`, 'POST', {}, a.cookie);
  assert.equal(marked.unreadCount, aList.unreadCount - 1);
  await call(`notifications/${firstUnread.id}/read`, 'POST', {}, b.cookie, 404);
  const readAll = await call('notifications/read-all', 'POST', {}, a.cookie);
  assert.equal(readAll.unreadCount, 0);
  assert.equal((await call('auth/me', 'GET', undefined, a.cookie)).unreadNotificationCount, 0);
  console.log('PASS notification read state and unread count');

  // --- Search pagination + hashtag cap ---
  const pageIds = [];
  for (let i = 0; i < 3; i += 1) {
    pageIds.push((await call('posts', 'POST',
      { type: 'text', content: `صفحة ${i} #صفحة` }, a.cookie, 201)).id);
  }
  const page1 = await call(`search?q=${encodeURIComponent('#صفحة')}&limit=2`);
  assert.equal(page1.posts.length, 2);
  assert.ok(page1.nextCursor);
  const page2 = await call(`search?q=${encodeURIComponent('#صفحة')}&limit=2&cursor=${encodeURIComponent(page1.nextCursor)}`);
  assert.equal(page2.posts.length, 1);
  assert.deepEqual([...ids(page1.posts), ...ids(page2.posts)].sort(), [...pageIds].sort());
  assert.equal(page2.users.length, 0, 'users only on first search page');
  const capped = await call('posts', 'POST', {
    type: 'text',
    content: Array.from({ length: 12 }, (_, i) => `#cap${i}`).join(' ')
  }, b.cookie, 201);
  assert.equal(capped.hashtags.length, 10);
  console.log('PASS search pagination and hashtag cap');

  // --- Export includes hashtags + notifications ---
  const exported = await call('auth/export', 'GET', undefined, a.cookie);
  assert.ok(exported.posts.some((post) => post.hashtags?.includes('تقنية')));
  assert.ok(exported.notifications.length > 0);
  assert.ok(exported.notifications.every((n) => !('content' in n)));
  console.log('PASS export hashtags/notifications');

  // Restart with the same secret/database: sessions stay valid and the
  // in-memory general API limiter (120/15min per IP) resets, which this
  // long scenario would otherwise exhaust before the deletion checks.
  server.kill();
  await once(server, 'exit');
  await startServer();

  // --- Deleting a post cleans its notifications and tag links ---
  const bTemp = await call('posts', 'POST', { type: 'text', content: 'مؤقت #زائل' }, b.cookie, 201);
  await call(`posts/${bTemp.id}/like`, 'POST', {}, a.cookie);
  assert.ok((await notifTypes(b)).some((n) => n.postId === bTemp.id));
  await call(`posts/${bTemp.id}`, 'DELETE', undefined, b.cookie);
  assert.ok(!(await notifTypes(b)).some((n) => n.postId === bTemp.id),
    'deleted post notifications are cleaned');
  assert.equal((await call(`tags/${encodeURIComponent('زائل')}`)).postCount, 0);
  console.log('PASS post deletion cleanup');

  // --- Deleting an account cleans its notifications and content ---
  await call(`posts/${aPost.id}/like`, 'POST', {}, e.cookie);
  assert.ok((await notifTypes(a)).some((n) => n.actor?.username === 'user_e' && n.type === 'like'));
  await call('auth/delete-account', 'POST',
    { password: e.password, confirmation: 'حذف حسابي' }, e.cookie);
  assert.ok(!(await notifTypes(a)).some((n) => n.actor?.username === 'user_e'),
    'deleted account notifications are cleaned');
  assert.equal((await call(`tags/${encodeURIComponent('سري')}`, 'GET', undefined, a.cookie)).postCount, 0);
  console.log('PASS account deletion cleanup');
} finally {
  server.kill();
}
