// Run explicitly with a disposable MariaDB on loopback. Never inherit service credentials.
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
    PORT: '4319', SESSION_SECRET: randomUUID(), ADMIN_PASSWORD: adminPass,
    DATABASE_URL: 'mysql://root@127.0.0.1:' + port + '/' + db + '?ssl=disabled'
  }, stdio: ['ignore', 'pipe', 'inherit']
});
async function call(path, method = 'GET', body, cookie = '', status = 200) {
  const response = await fetch('http://127.0.0.1:4319/api/' + path, {
    method, headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:4319', cookie },
    body: JSON.stringify(body), redirect: 'error'
  });
  assert.equal(response.status, status, method + ' ' + path + ' ' + response.status);
  const session = response.headers.get('set-cookie') || '';
  if (session) assert.match(session, /HttpOnly.*SameSite=Strict/);
  return { ...await response.json(), cookie: session.split(';')[0] };
}
try {
  await Promise.race([once(server.stdout, 'data'), once(server, 'exit').then(() => { throw Error('Server stopped'); })]);
  const account = { username: 'test_author', displayName: 'كاتب مؤقت', password: randomUUID() };
  const first = await call('auth/register', 'POST', account, '', 201);
  const { cookie } = await call('auth/login', 'POST', account);
  assert.ok(cookie && first.recoveryCode);
  await call('auth/profile', 'PATCH', { bio: 'نبذة' }, cookie);
  assert.equal((await call('users/test_author')).user.bio, 'نبذة');
  console.log('PASS register, login and profile');
  await call('admin/posts', 'GET', undefined, cookie, 401);
  await call('uploads/sign', 'POST', { resourceType: 'image' }, cookie, 503);
  const content = 'العربية 😀\n' + 'long text '.repeat(150) + 'نهاية';
  const post = await call('posts', 'POST', { type: 'text', content }, cookie, 201);
  const feed = await call('posts');
  // List responses carry a 1000-char excerpt; the full text is on /p/:id.
  assert.equal(feed.posts[0].contentTruncated, true);
  assert.ok(content.startsWith(feed.posts[0].content));
  assert.equal((await call('posts/' + post.id)).post.content, content);
  assert.equal(feed.posts[0].author.username, account.username);
  assert.equal((await call('users/test_author')).posts[0].id, post.id);
  console.log('PASS author and multiline text without media storage');
  const poll = await call('posts', 'POST', { type: 'poll', content: 'اختر', options: ['أ', 'ب'] }, cookie, 201);
  const pollOptions = (await call('posts')).posts[0].options;
  const pick = { optionId: pollOptions[0].id, voterId: randomUUID() };
  const route = 'posts/' + poll.id;
  const voted = await call(route + '/vote', 'POST', pick);
  // Identity is the server-signed voter cookie; repeating the same vote
  // with it is a no-op, and changing the choice moves the single vote.
  await call(route + '/vote', 'POST', pick, voted.cookie);
  assert.equal(Number((await call('posts')).posts[0].options[0].votes), 1);
  const changedVote = await call(route + '/vote', 'POST', { optionId: pollOptions[1].id }, voted.cookie);
  assert.equal(changedVote.changed, true);
  const afterChange = (await call('posts')).posts[0].options;
  assert.equal(Number(afterChange[0].votes), 0);
  assert.equal(Number(afterChange[1].votes), 1);
  console.log('PASS poll vote, duplicate prevention and vote change');
  const admin = await call('admin/login', 'POST', { password: adminPass });
  await call('admin/posts', 'GET', undefined, admin.cookie);
  await call('admin/' + route + '/visibility', 'PATCH', { hidden: true }, admin.cookie);
  assert.equal((await call('posts')).posts.length, 1);
  await call(route + '/vote', 'POST', { ...pick, voterId: randomUUID() }, '', 404);
  await call('admin/' + route + '/visibility', 'PATCH', { hidden: false }, admin.cookie);
  assert.equal((await call('posts')).posts.length, 2);
  await call('admin/' + route, 'DELETE', undefined, admin.cookie);
  await call(route + '/vote', 'POST', pick, '', 404);
  await call('posts/' + post.id, 'DELETE', undefined, cookie);
  assert.equal((await call('posts')).posts.length, 0);
  console.log('PASS role separation, visibility, admin and author deletion');
  const next = randomUUID();
  const changed = await call('auth/password', 'POST', { currentPassword: account.password, newPassword: next }, cookie);
  assert.equal((await call('auth/me', 'GET', undefined, cookie)).user, null);
  const replacement = await call('auth/recovery-code', 'POST', { password: next }, changed.cookie);
  const recovery = { username: account.username, recoveryCode: replacement.recoveryCode, newPassword: randomUUID() };
  const recovered = await call('auth/recover', 'POST', recovery);
  assert.ok(recovered.recoveryCode && recovered.recoveryCode !== replacement.recoveryCode);
  await call('auth/recover', 'POST', recovery, '', 401);
  assert.equal((await call('auth/me', 'GET', undefined, changed.cookie)).user, null);
  assert.ok((await call('auth/me', 'GET', undefined, recovered.cookie)).user);
  await call('auth/logout', 'POST', {}, recovered.cookie);
  await call('admin/logout', 'POST', {}, admin.cookie);
  console.log('PASS password, recovery, revocation and logout');
  // Owner merge: the @3bot user account doubles as the admin identity, so
  // its register/login responses also carry the admin session cookie, while
  // ordinary accounts never receive one.
  async function rawAuth(path, body) {
    const response = await fetch('http://127.0.0.1:4319/api/' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:4319' },
      body: JSON.stringify(body), redirect: 'error'
    });
    return { status: response.status, cookies: response.headers.getSetCookie().map((c) => c.split(';')[0]) };
  }
  const owner = { username: '3bot', displayName: 'عبدالله عياش', password: randomUUID() };
  const ownerReg = await rawAuth('auth/register', owner);
  assert.equal(ownerReg.status, 201);
  assert.ok(ownerReg.cookies.some((c) => c.startsWith('3bot_user=')), 'owner register sets the user cookie');
  const ownerAdmin = ownerReg.cookies.find((c) => c.startsWith('3bot_admin='));
  assert.ok(ownerAdmin, 'owner register also sets the admin cookie');
  await call('admin/posts', 'GET', undefined, ownerAdmin);
  const ownerLogin = await rawAuth('auth/login', { username: owner.username, password: owner.password });
  assert.equal(ownerLogin.status, 200);
  assert.ok(ownerLogin.cookies.some((c) => c.startsWith('3bot_admin=')), 'owner login also sets the admin cookie');
  const plain = { username: 'plain_reader', displayName: 'قارئ عادي', password: randomUUID() };
  const plainReg = await rawAuth('auth/register', plain);
  assert.equal(plainReg.status, 201);
  assert.ok(!plainReg.cookies.some((c) => c.startsWith('3bot_admin=')), 'ordinary register gets no admin cookie');
  const plainLogin = await rawAuth('auth/login', { username: plain.username, password: plain.password });
  assert.equal(plainLogin.status, 200);
  assert.ok(!plainLogin.cookies.some((c) => c.startsWith('3bot_admin=')), 'ordinary login gets no admin cookie');
  console.log('PASS owner account merged with admin session, ordinary accounts excluded');
} finally {
  server.kill();
}
