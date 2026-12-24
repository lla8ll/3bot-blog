// Batch 2 (mute/block/account-report, reply control, bookmarks) local
// integration. Run explicitly with a disposable MariaDB on loopback:
//   TEST_MARIADB_PORT=<port> node tests/local-integration-social2.mjs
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
const server = spawn(process.execPath, ['server.js'], {
  env: {
    PORT: '4321', SESSION_SECRET: randomUUID(), ADMIN_PASSWORD: adminPass,
    DATABASE_URL: 'mysql://root@127.0.0.1:' + port + '/' + db + '?ssl=disabled'
  }, stdio: ['ignore', 'pipe', 'inherit']
});
async function call(path, method = 'GET', body, cookie = '', status = 200) {
  const response = await fetch('http://127.0.0.1:4321/api/' + path, {
    method, headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:4321', cookie },
    body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error'
  });
  const data = await response.json().catch(() => ({}));
  assert.equal(response.status, status,
    `${method} ${path} -> ${response.status} (want ${status}) ${JSON.stringify(data).slice(0, 200)}`);
  const session = response.headers.get('set-cookie') || '';
  return { ...data, cookie: session.split(';')[0] || cookie };
}
const ids = (posts) => posts.map((post) => post.id);
try {
  await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => { throw Error('Server stopped'); })]);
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

  const bPost = await call('posts', 'POST', { type: 'text', content: 'منشور ب' }, b.cookie, 201);
  const cPost = await call('posts', 'POST', { type: 'text', content: 'منشور ج السري لاحقًا' }, c.cookie, 201);
  const bReply = await call(`posts/${cPost.id}/replies`, 'POST', { type: 'text', content: 'رد ب على ج' }, b.cookie, 201);
  await call(`posts/${bPost.id}/repost`, 'POST', {}, c.cookie);
  const cQuoteOfB = await call(`posts/${bPost.id}/quote`, 'POST', { content: 'اقتباس ج لمنشور ب' }, c.cookie, 201);

  // --- Mute ---
  await call('users/user_a/mute', 'POST', { muted: true }, a.cookie, 400);
  const muted = await call('users/user_b/mute', 'POST', { muted: true }, a.cookie);
  assert.equal(muted.muted, true);
  let feedA = await call('posts', 'GET', undefined, a.cookie);
  assert.ok(!ids(feedA.posts).includes(bPost.id), 'muted post hidden from home');
  assert.ok(!feedA.posts.some((post) => post.repostedBy?.username === 'user_b'), 'muted repost hidden');
  assert.ok(ids((await call('posts')).posts).includes(bPost.id), 'guest still sees muted author');
  assert.ok(ids((await call('posts', 'GET', undefined, b.cookie)).posts).includes(bPost.id), 'muted user unaffected');
  await call(`posts/${bPost.id}`, 'GET', undefined, a.cookie, 404);
  const repliesA = await call(`posts/${cPost.id}/replies`, 'GET', undefined, a.cookie);
  assert.ok(!ids(repliesA.replies).includes(bReply.id), 'muted reply hidden from reply list');
  const quoteSeenByA = await call(`posts/${cQuoteOfB.id}`, 'GET', undefined, a.cookie);
  assert.equal(quoteSeenByA.post.quotedPost.unavailable, true, 'muted original inside quote is placeholder');
  const profileB = await call('users/user_b', 'GET', undefined, a.cookie);
  assert.equal(profileB.isMuted, true);
  assert.ok(ids(profileB.posts).includes(bPost.id), 'deliberate profile visit still shows muted author');
  assert.equal((await call('auth/mutes', 'GET', undefined, a.cookie)).users[0].username, 'user_b');
  // Admin sees everything even with a user session that muted.
  const adminFeed = await call('posts', 'GET', undefined, `${a.cookie}; ${admin.cookie}`);
  assert.ok(ids(adminFeed.posts).includes(bPost.id), 'admin sees muted content');
  await call('users/user_b/mute', 'POST', { muted: false }, a.cookie);
  assert.ok(ids((await call('posts', 'GET', undefined, a.cookie)).posts).includes(bPost.id), 'unmute restores');
  console.log('PASS mute hides for muter only, profile deliberate, admin sees all');

  // --- Reply control ---
  await call('users/user_a/follow', 'POST', {}, b.cookie); // b follows a
  await call('users/user_d/follow', 'POST', {}, a.cookie); // a follows d
  const followersPost = await call('posts', 'POST',
    { type: 'text', content: 'للمتابعين', replyPolicy: 'followers' }, a.cookie, 201);
  const bReplyFollowers = await call(`posts/${followersPost.id}/replies`, 'POST',
    { type: 'text', content: 'رد متابع', replyPolicy: 'none' }, b.cookie, 201);
  // Nested replies follow their direct parent's policy, not the root's.
  await call(`posts/${bReplyFollowers.id}/replies`, 'POST', { type: 'text', content: 'رد على الرد' }, a.cookie, 403);
  await call(`posts/${bReplyFollowers.id}/replies`, 'POST', { type: 'text', content: 'رد صاحب الرد' }, b.cookie, 201);
  await call(`posts/${followersPost.id}/replies`, 'POST', { type: 'text', content: 'رد غريب' }, c.cookie, 403);
  const followingPost = await call('posts', 'POST',
    { type: 'text', content: 'لمن أتابعهم', replyPolicy: 'following' }, a.cookie, 201);
  await call(`posts/${followingPost.id}/replies`, 'POST', { type: 'text', content: 'رد ممن أتابعه' }, d.cookie, 201);
  await call(`posts/${followingPost.id}/replies`, 'POST', { type: 'text', content: 'رد متابع فقط' }, b.cookie, 403);
  const nonePost = await call('posts', 'POST',
    { type: 'text', content: 'بلا ردود', replyPolicy: 'none' }, a.cookie, 201);
  await call(`posts/${nonePost.id}/replies`, 'POST', { type: 'text', content: 'ممنوع' }, b.cookie, 403);
  await call(`posts/${nonePost.id}/replies`, 'POST', { type: 'text', content: 'رد المالك' }, a.cookie, 201);
  await call(`posts/${nonePost.id}/replies`, 'POST', { type: 'text', content: 'رد الأدمن' }, admin.cookie, 201);
  await call('posts', 'POST', { type: 'text', content: 'سياسة خاطئة', replyPolicy: 'friends' }, a.cookie, 400);
  const shown = await call(`posts/${nonePost.id}`, 'GET', undefined, b.cookie);
  assert.equal(shown.post.replyPolicy, 'none');
  assert.equal(shown.post.canViewerReply, false);
  const quote = await call(`posts/${bPost.id}/quote`, 'POST',
    { content: 'اقتباس بلا ردود', replyPolicy: 'none' }, a.cookie, 201);
  assert.equal((await call(`posts/${quote.id}`)).post.replyPolicy, 'none');
  console.log('PASS reply control followers/following/none, owner+admin, quote policy');

  // --- Bookmarks + folders ---
  await call('bookmarks', 'GET', undefined, '', 401);
  let saved = await call(`posts/${bPost.id}/bookmark`, 'POST', {}, a.cookie);
  assert.equal(saved.bookmarked, true);
  await call(`posts/${bReply.id}/bookmark`, 'POST', {}, a.cookie);
  await call(`posts/${cPost.id}/bookmark`, 'POST', {}, a.cookie);
  const folder = await call('bookmark-folders', 'POST', { name: 'قراءة' }, a.cookie, 201);
  await call('bookmark-folders', 'POST', { name: 'قراءة' }, a.cookie, 409);
  await call(`bookmarks/${bPost.id}`, 'PATCH', { folderId: folder.folder.id }, a.cookie);
  let marks = await call(`bookmarks?folderId=${folder.folder.id}`, 'GET', undefined, a.cookie);
  assert.deepEqual(marks.items.map((item) => item.postId), [bPost.id]);
  marks = await call('bookmarks?folderId=none', 'GET', undefined, a.cookie);
  assert.equal(marks.items.length, 2);
  assert.equal((await call('bookmarks', 'GET', undefined, b.cookie)).items.length, 0, 'bookmarks are private');
  await call(`bookmark-folders/${folder.folder.id}`, 'PATCH', { name: 'مهم' }, a.cookie);
  assert.equal((await call('bookmark-folders', 'GET', undefined, a.cookie)).folders[0].name, 'مهم');
  await call(`bookmark-folders/${folder.folder.id}`, 'DELETE', undefined, a.cookie);
  marks = await call('bookmarks?folderId=none', 'GET', undefined, a.cookie);
  assert.equal(marks.items.length, 3, 'folder delete unfiles, never deletes bookmarks');
  saved = await call(`posts/${bReply.id}/bookmark`, 'POST', {}, a.cookie);
  assert.equal(saved.bookmarked, false);
  console.log('PASS bookmarks, folders, move/rename/delete-folder, privacy');

  // Protected leak through bookmarks: c protects, a is not a follower.
  await call('auth/profile', 'PATCH', { displayName: 'user_c', bio: '', isProtected: true }, c.cookie);
  marks = await call('bookmarks', 'GET', undefined, a.cookie);
  const cMark = marks.items.find((item) => item.postId === cPost.id);
  assert.equal(cMark.unavailable, true);
  assert.equal(cMark.post, null);
  assert.ok(!JSON.stringify(marks).includes('السري'), 'protected content must not leak via bookmarks');
  await call('users/user_c/follow', 'POST', {}, a.cookie); // pending request
  const requests = await call('auth/follow-requests', 'GET', undefined, c.cookie);
  assert.equal(requests.requests[0].user.username, 'user_a');
  await call(`auth/follow-requests/${a.id}/approve`, 'POST', {}, c.cookie);
  marks = await call('bookmarks', 'GET', undefined, a.cookie);
  assert.equal(marks.items.find((item) => item.postId === cPost.id).unavailable, false);
  console.log('PASS protected bookmark unavailable until approved follower');

  // --- Block ---
  await call('users/user_b/follow', 'POST', {}, a.cookie); // a follows b (b already follows a)
  const aPoll = await call('posts', 'POST',
    { type: 'poll', content: 'استطلاع أ', options: ['نعم', 'لا'] }, a.cookie, 201);
  const aPost = await call('posts', 'POST', { type: 'text', content: 'منشور أ' }, a.cookie, 201);
  await call('users/user_a/block', 'POST', { blocked: true }, a.cookie, 400);
  const blocked = await call('users/user_b/block', 'POST', { blocked: true }, a.cookie);
  assert.equal(blocked.blocked, true);
  assert.ok(!ids((await call('posts', 'GET', undefined, a.cookie)).posts).includes(bPost.id));
  assert.ok(!ids((await call('posts', 'GET', undefined, b.cookie)).posts).includes(aPost.id));
  const shell = await call('users/user_b', 'GET', undefined, a.cookie);
  assert.equal(shell.isBlocked, true);
  assert.equal(shell.posts.length, 0);
  await call('users/user_a', 'GET', undefined, b.cookie, 404);
  await call(`posts/${aPost.id}/like`, 'POST', {}, b.cookie, 404);
  await call(`posts/${aPost.id}/repost`, 'POST', {}, b.cookie, 404);
  await call(`posts/${aPost.id}/quote`, 'POST', { content: 'اقتباس محظور' }, b.cookie, 404);
  await call(`posts/${aPost.id}/replies`, 'POST', { type: 'text', content: 'رد محظور' }, b.cookie, 404);
  await call(`posts/${aPost.id}/bookmark`, 'POST', {}, b.cookie, 404);
  const pollShown = await call(`posts/${aPoll.id}`, 'GET', undefined, a.cookie);
  await call(`posts/${aPoll.id}/vote`, 'POST', { optionId: pollShown.post.options[0].id }, b.cookie, 404);
  await call('users/user_a/follow', 'POST', {}, b.cookie, 404);
  await call('users/user_b/follow', 'POST', {}, a.cookie, 403);
  assert.equal((await call('auth/blocks', 'GET', undefined, a.cookie)).users[0].username, 'user_b');
  // Bookmarked post of a now-blocked author becomes unavailable, no leak.
  marks = await call('bookmarks', 'GET', undefined, a.cookie);
  const bMark = marks.items.find((item) => item.postId === bPost.id);
  assert.equal(bMark.unavailable, true);
  assert.ok(!JSON.stringify(marks).includes('منشور ب'));
  await call('users/user_b/block', 'POST', { blocked: false }, a.cookie);
  const afterUnblock = await call('users/user_b', 'GET', undefined, a.cookie);
  assert.equal(afterUnblock.followState, 'none', 'unblock does not restore follows');
  assert.equal(afterUnblock.followerCount, 0, 'block removed follows both ways');
  console.log('PASS block mutual hiding, interaction ban, follow removal, unblock');

  // --- Account report + admin resolution ---
  await call('users/user_b/report', 'POST', { reason: 'إساءة' }, b.cookie, 400);
  await call('users/user_e/report', 'POST', { reason: 'حساب مسيء' }, b.cookie, 201);
  await call('users/user_e/report', 'POST', { reason: 'تكرار' }, b.cookie, 409);
  let reports = await call('admin/reports?status=open', 'GET', undefined, admin.cookie);
  const accountReport = reports.reports.find((report) => report.kind === 'account');
  assert.ok(accountReport, 'account report listed for admin');
  assert.equal(accountReport.reportedUser.username, 'user_e');
  await call(`admin/account-reports/${accountReport.id}`, 'PATCH', { action: 'ban' }, admin.cookie);
  await call('auth/login', 'POST', { username: e.username, password: e.password }, '', 403);
  reports = await call('admin/reports?status=open', 'GET', undefined, admin.cookie);
  assert.ok(!reports.reports.some((report) => report.id === accountReport.id && report.kind === 'account'));
  console.log('PASS account report, duplicate guard, admin ban resolution');

  // --- Export includes batch 2 data ---
  await call('users/user_d/mute', 'POST', { muted: true }, a.cookie);
  await call('users/user_b/block', 'POST', { blocked: true }, a.cookie);
  const exported = await call('auth/export', 'GET', undefined, a.cookie);
  assert.equal(exported.muted[0].username, 'user_d');
  assert.equal(exported.blocked[0].username, 'user_b');
  assert.ok(exported.bookmarks.length >= 2);
  assert.ok(Array.isArray(exported.bookmarkFolders));
  assert.ok(exported.posts.some((post) => post.replyPolicy === 'none'));
  console.log('PASS export includes mute/block/bookmarks/folders/replyPolicy');
} finally {
  server.kill();
}
