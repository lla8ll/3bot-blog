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
    method, headers: { 'Content-Type': 'application/json', cookie },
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
  assert.equal(feed.posts[0].content, content);
  assert.equal(feed.posts[0].author.username, account.username);
  assert.equal((await call('users/test_author')).posts[0].id, post.id);
  console.log('PASS author and multiline text without Cloudinary');
  const poll = await call('posts', 'POST', { type: 'poll', content: 'اختر', options: ['أ', 'ب'] }, cookie, 201);
  const pick = { optionId: (await call('posts')).posts[0].options[0].id, voterId: randomUUID() };
  const route = 'posts/' + poll.id;
  await call(route + '/vote', 'POST', pick);
  await call(route + '/vote', 'POST', pick, '', 409);
  assert.equal(Number((await call('posts')).posts[0].options[0].votes), 1);
  console.log('PASS poll vote and duplicate prevention');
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
} finally {
  server.kill();
}
