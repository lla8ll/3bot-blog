import crypto from 'node:crypto';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import multer from 'multer';
import mysql from 'mysql2/promise';
import { fileTypeFromBuffer } from 'file-type';
import { v2 as cloudinary } from 'cloudinary';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.join(__dirname, 'public');
const app = express();
const port = Number(process.env.PORT || 3000);
const maxMediaBytes = 25 * 1024 * 1024;
const postTypes = new Set(['text', 'image', 'video', 'poll']);
const imageMimeTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const videoMimeTypes = new Set(['video/mp4', 'video/webm']);
const IMAGE_FORMATS = 'jpg,png,webp,gif';
const VIDEO_FORMATS = 'mp4,webm';
const MEDIA_FOLDER = '3bot-blog/posts';
const SESSION_COOKIE = '3bot_admin';
const USER_SESSION_COOKIE = '3bot_user';
const SESSION_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const USER_SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const scryptAsync = promisify(crypto.scrypt);
const USERNAME_PATTERN = /^[a-z0-9_]{3,30}$/;
const RESERVED_USERNAMES = new Set([
  'admin', 'administrator', 'api', 'auth', 'login', 'register', 'logout',
  'u', 'user', 'users', 'profile', 'account', 'settings', '3bot', 'blog',
  'support', 'help', 'about', 'privacy', 'terms', 'health', 'root', 'system'
]);
const MAX_CONTENT_LENGTH = 100000;
const JSON_BODY_LIMIT = '2mb';

const ENV_KEYS_TO_CLEAN = [
  'CLOUDINARY_CLOUD_NAME',
  'CLOUDINARY_API_KEY',
  'CLOUDINARY_API_SECRET',
  'DB_HOST',
  'DB_PORT',
  'DB_USER',
  'DB_PASSWORD',
  'DB_NAME',
  'DATABASE_URL',
  'DB_SSL',
  'DB_SSL_MODE',
  'ADMIN_PASSWORD',
  'SESSION_SECRET',
  'TURNSTILE_SITE_KEY',
  'TURNSTILE_SECRET_KEY',
  'ADMIN_TOTP_SECRET'
];

export function cleanEnvValue(value) {
  if (value == null) return value;
  let s = String(value).trim();
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2)
    || (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

export function normalizeProcessEnv(env = process.env) {
  for (const key of ENV_KEYS_TO_CLEAN) {
    if (env[key] != null && env[key] !== '') {
      env[key] = cleanEnvValue(env[key]);
    }
  }
  return env;
}

export function cloudinarySecretIssues(secret = process.env.CLOUDINARY_API_SECRET, apiKey = process.env.CLOUDINARY_API_KEY) {
  const issues = [];
  if (!secret) return issues;
  if (secret.includes('*')) issues.push('contains_asterisk');
  if (/\s/.test(secret)) issues.push('contains_whitespace');
  if (apiKey && secret === apiKey) issues.push('equals_api_key');
  if (secret.length < 20 || secret.length > 40) issues.push('unexpected_length');
  return issues;
}

export const MIN_SESSION_SECRET_LENGTH = 32;
export const MIN_ADMIN_PASSWORD_LENGTH = 12;
export const HSTS_HEADER_VALUE = 'max-age=31536000; includeSubDomains';

export function isProductionEnv(env = process.env) {
  return Boolean(env.VERCEL) || env.NODE_ENV === 'production';
}

// Only trust X-Forwarded-For when a known proxy sits in front of the app:
// Vercel always does; elsewhere the operator must opt in with TRUST_PROXY=1
// (for example behind their own reverse proxy). Direct exposure must not let
// clients spoof their IP for rate-limit keys or the Secure cookie flag.
export function shouldTrustProxy(env = process.env) {
  return Boolean(env.VERCEL)
    || ['1', 'true'].includes(String(env.TRUST_PROXY || '').trim().toLowerCase());
}

// A present-but-short secret is worse than a missing one: it silently enables
// sessions signed with a guessable key. Missing stays "feature disabled";
// weak fails closed in production and only warns in development.
export function evaluateSecretStrength(env = process.env) {
  const production = isProductionEnv(env);
  const check = (name, value, minLength) => {
    const present = Boolean(value);
    const ok = present && String(value).length >= minLength;
    return { name, present, ok, weak: present && !ok, minLength };
  };
  const sessionSecret = check('SESSION_SECRET', env.SESSION_SECRET, MIN_SESSION_SECRET_LENGTH);
  const adminPassword = check('ADMIN_PASSWORD', env.ADMIN_PASSWORD, MIN_ADMIN_PASSWORD_LENGTH);
  const weak = [sessionSecret, adminPassword].filter((secret) => secret.weak).map((secret) => secret.name);
  return {
    production,
    sessionSecret,
    adminPassword,
    weak,
    blocked: production && weak.length > 0,
    sessionBlocked: production && sessionSecret.weak,
    adminBlocked: production && (sessionSecret.weak || adminPassword.weak)
  };
}

// --- Anti-abuse package: signed voter cookie, optional Turnstile, optional
// admin TOTP. Turnstile/TOTP stay fully off until their env vars are set, so
// the current production behaviour is unchanged until the owner opts in.
export const VOTER_COOKIE = '3bot_voter';
export const VOTER_COOKIE_MAX_AGE_SEC = 365 * 24 * 60 * 60;
const VOTER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// Fallback only when SESSION_SECRET is absent: cookies signed with a
// per-process key simply stop verifying after a restart and are re-issued.
const ephemeralVoterSecret = crypto.randomBytes(32).toString('hex');

export function voterSigningSecret(env = process.env) {
  return env.SESSION_SECRET || ephemeralVoterSecret;
}

export function signVoterId(voterId, secret = voterSigningSecret()) {
  const sig = crypto.createHmac('sha256', String(secret))
    .update(`voter:${voterId}`).digest('base64url');
  return `${voterId}.${sig}`;
}

// Returns the voter id only for a cookie this server signed; a forged or
// tampered value (the old free-form voterId attack) yields null.
export function verifyVoterCookie(value, secret = voterSigningSecret()) {
  if (!value) return null;
  const dot = String(value).indexOf('.');
  if (dot < 1) return null;
  const voterId = String(value).slice(0, dot).toLowerCase();
  const sig = String(value).slice(dot + 1);
  if (!VOTER_ID_PATTERN.test(voterId)) return null;
  const expected = crypto.createHmac('sha256', String(secret))
    .update(`voter:${voterId}`).digest('base64url');
  return safeEqualString(sig, expected) ? voterId : null;
}

export function evaluateTurnstileConfig(env = process.env) {
  const siteKey = String(env.TURNSTILE_SITE_KEY || '').trim();
  const secretKey = String(env.TURNSTILE_SECRET_KEY || '').trim();
  const enabled = Boolean(siteKey && secretKey);
  const misconfigured = Boolean(siteKey) !== Boolean(secretKey);
  return {
    enabled,
    misconfigured,
    siteKey: enabled ? siteKey : null,
    blocked: misconfigured && isProductionEnv(env)
  };
}

export function decodeBase32(value) {
  const clean = String(value || '').toUpperCase().replace(/[\s=-]+/g, '');
  if (!clean || !/^[A-Z2-7]+$/.test(clean)) return null;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let bitCount = 0;
  const bytes = [];
  for (const char of clean) {
    bits = (bits << 5) | alphabet.indexOf(char);
    bitCount += 5;
    if (bitCount >= 8) {
      bytes.push((bits >>> (bitCount - 8)) & 0xff);
      bitCount -= 8;
    }
  }
  // A usable TOTP secret is at least 10 bytes (80 bits); shorter is invalid.
  return bytes.length >= 10 ? Buffer.from(bytes) : null;
}

export function evaluateTotpConfig(env = process.env) {
  const raw = String(env.ADMIN_TOTP_SECRET || '').trim();
  if (!raw) return { enabled: false, invalid: false, blocked: false };
  const secret = decodeBase32(raw);
  const invalid = !secret;
  return {
    enabled: !invalid,
    invalid,
    blocked: invalid && isProductionEnv(env)
  };
}

export function totpCode(secretBytes, counter, digits = 6) {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = crypto.createHmac('sha1', secretBytes).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24)
    | ((digest[offset + 1] & 0xff) << 16)
    | ((digest[offset + 2] & 0xff) << 8)
    | (digest[offset + 3] & 0xff);
  return String(binary % (10 ** digits)).padStart(digits, '0');
}

// Returns the matched time-step counter (for replay prevention) or null.
// Accepts the neighbouring steps to tolerate small clock drift.
export function verifyTotp(secret, code, nowMs = Date.now()) {
  const secretBytes = Buffer.isBuffer(secret) ? secret : decodeBase32(secret);
  const clean = String(code || '').replace(/\s+/g, '');
  if (!secretBytes || !/^\d{6}$/.test(clean)) return null;
  const counter = Math.floor(nowMs / 30000);
  for (const candidate of [counter - 1, counter, counter + 1]) {
    if (candidate < 0) continue;
    if (safeEqualString(totpCode(secretBytes, candidate), clean)) return candidate;
  }
  return null;
}

function logAntiAbuseConfigCheck() {
  const turnstile = evaluateTurnstileConfig();
  if (turnstile.misconfigured) {
    const message = 'Turnstile configuration error: TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY '
      + 'must be set together; '
      + (turnstile.blocked
        ? 'registration and recovery are disabled until both are set.'
        : 'this would disable registration and recovery in production.');
    if (turnstile.blocked) console.error(message);
    else console.warn(message);
  }
  const totp = evaluateTotpConfig();
  if (totp.invalid) {
    const message = 'ADMIN_TOTP_SECRET is not a valid base32 secret of at least 10 bytes; '
      + (totp.blocked
        ? 'admin login is disabled until it is fixed or removed.'
        : 'this would disable admin login in production.');
    if (totp.blocked) console.error(message);
    else console.warn(message);
  }
}

function logSecretStrengthCheck() {
  const report = evaluateSecretStrength();
  if (!report.weak.length) return;
  const message = `Secret strength ${report.production ? 'error' : 'warning'}: ${report.weak.join(', ')} `
    + `below the minimum length (SESSION_SECRET >= ${MIN_SESSION_SECRET_LENGTH} characters, `
    + `ADMIN_PASSWORD >= ${MIN_ADMIN_PASSWORD_LENGTH} characters). `
    + (report.production
      ? 'Sessions and admin login are disabled until the secret is strengthened.'
      : 'This would disable sessions and admin login in production.');
  if (report.production) console.error(message);
  else console.warn(message);
}

function logCloudinaryConfigCheck() {
  const secret = process.env.CLOUDINARY_API_SECRET || '';
  const issues = cloudinarySecretIssues(secret, process.env.CLOUDINARY_API_KEY);
  if (!issues.length) return;
  console.error(
    'Cloudinary configuration warning: check the server-side credentials.'
  );
}

normalizeProcessEnv();
logSecretStrengthCheck();
logAntiAbuseConfigCheck();
logCloudinaryConfigCheck();

function isTlsDisabled(sslMode) {
  return ['disabled', 'disable', 'false', '0'].includes(String(sslMode || '').toLowerCase());
}

function poolOptions({ host, port, user, password, database, tlsDisabled }) {
  const defaultLimit = process.env.VERCEL ? 1 : 5;
  const connectionLimit = Math.max(1, Number(process.env.DB_CONNECTION_LIMIT || defaultLimit) || defaultLimit);
  return {
    host,
    port,
    user,
    password,
    database,
    ssl: tlsDisabled ? undefined : { minVersion: 'TLSv1.2', rejectUnauthorized: true },
    waitForConnections: true,
    connectionLimit,
    queueLimit: 0,
    enableKeepAlive: true,
    keepAliveInitialDelay: 0,
    idleTimeout: 60000,
    maxIdle: connectionLimit,
    charset: 'utf8mb4',
    supportBigNumbers: true,
    bigNumberStrings: true,
    timezone: 'Z'
  };
}

function createPool() {
  if (process.env.DATABASE_URL) {
    const dsn = new URL(process.env.DATABASE_URL);
    if (!['mysql:', 'mysqls:'].includes(dsn.protocol)) throw new Error('database_url_invalid');
    const sslMode = dsn.searchParams.get('ssl-mode') || dsn.searchParams.get('ssl') || '';
    return mysql.createPool(poolOptions({
      host: dsn.hostname,
      port: Number(dsn.port || 3306),
      user: decodeURIComponent(dsn.username),
      password: decodeURIComponent(dsn.password),
      database: decodeURIComponent(dsn.pathname.replace(/^\//, '')),
      tlsDisabled: isTlsDisabled(sslMode)
    }));
  }
  const host = (process.env.DB_HOST || '').trim();
  const user = (process.env.DB_USER || '').trim();
  const password = process.env.DB_PASSWORD;
  const database = (process.env.DB_NAME || '').trim();
  if (!host || !user || !password || !database) return null;
  return mysql.createPool(poolOptions({
    host,
    port: Number(process.env.DB_PORT || 4000),
    user,
    password,
    database,
    tlsDisabled: isTlsDisabled(process.env.DB_SSL || process.env.DB_SSL_MODE)
  }));
}

const pool = createPool();

async function initializeSchema() {
  await pool.query(`CREATE TABLE IF NOT EXISTS users (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    username VARCHAR(30) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    display_name VARCHAR(60) NOT NULL,
    bio VARCHAR(300) NULL,
    avatar_url VARCHAR(512) NULL,
    avatar_public_id VARCHAR(255) NULL,
    password_hash VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    recovery_code_hash VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
    session_version INT UNSIGNED NOT NULL DEFAULT 0,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_users_username (username)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS posts (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    author_id BIGINT UNSIGNED NULL,
    post_type ENUM('text','image','video','poll') NOT NULL,
    content MEDIUMTEXT NOT NULL,
    media_url VARCHAR(512) NULL,
    is_hidden TINYINT(1) NOT NULL DEFAULT 0,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_posts_created_at (created_at),
    INDEX idx_posts_author_created (author_id, created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS poll_options (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    post_id BIGINT UNSIGNED NOT NULL,
    option_label VARCHAR(100) NOT NULL,
    votes_count INT UNSIGNED NOT NULL DEFAULT 0,
    INDEX idx_poll_options_post (post_id),
    CONSTRAINT fk_poll_options_post FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS poll_votes (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    post_id BIGINT UNSIGNED NOT NULL,
    option_id BIGINT UNSIGNED NOT NULL,
    voter_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_poll_voter (post_id, voter_id),
    INDEX idx_poll_votes_option (option_id),
    CONSTRAINT fk_poll_votes_post FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE,
    CONSTRAINT fk_poll_votes_option FOREIGN KEY (option_id) REFERENCES poll_options(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS media_uploads (
    public_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL PRIMARY KEY,
    owner_key VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    resource_type ENUM('image','video') NOT NULL,
    status ENUM('pending','attached') NOT NULL DEFAULT 'pending',
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    attached_at TIMESTAMP NULL DEFAULT NULL,
    INDEX idx_media_uploads_owner_status (owner_key, status),
    INDEX idx_media_uploads_status_created (status, created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS rate_limits (
    rate_key VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
    window_start BIGINT NOT NULL,
    hit_count INT UNSIGNED NOT NULL DEFAULT 0,
    INDEX idx_rate_limits_window (window_start)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await ensureMediaPublicIdColumn();
  await ensureIsHiddenColumn();
  await ensureAuthorIdColumn();
  await ensureUserProfileColumns();
  await ensureContentColumnType();
}

async function ensureMediaPublicIdColumn() {
  const [rows] = await pool.query(
    `SELECT COUNT(*) AS count
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'posts'
       AND COLUMN_NAME = 'media_public_id'`
  );
  if (Number(rows[0]?.count || 0) === 0) {
    await pool.query('ALTER TABLE posts ADD COLUMN media_public_id VARCHAR(255) NULL');
  }
}

async function ensureIsHiddenColumn() {
  const [rows] = await pool.query(
    `SELECT COUNT(*) AS count
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'posts'
       AND COLUMN_NAME = 'is_hidden'`
  );
  if (Number(rows[0]?.count || 0) === 0) {
    await pool.query('ALTER TABLE posts ADD COLUMN is_hidden TINYINT(1) NOT NULL DEFAULT 0');
  }
}

async function ensureAuthorIdColumn() {
  const [rows] = await pool.query(
    `SELECT COUNT(*) AS count
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'posts'
       AND COLUMN_NAME = 'author_id'`
  );
  if (Number(rows[0]?.count || 0) === 0) {
    // Separate statements: TiDB rejects multi-clause ALTER TABLE here.
    await pool.query('ALTER TABLE posts ADD COLUMN author_id BIGINT UNSIGNED NULL');
  }
  const [indexRows] = await pool.query(
    `SELECT COUNT(*) AS count
     FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'posts'
       AND INDEX_NAME = 'idx_posts_author_created'`
  );
  if (Number(indexRows[0]?.count || 0) === 0) {
    await pool.query('ALTER TABLE posts ADD INDEX idx_posts_author_created (author_id, created_at)');
  }
}

async function ensureUserProfileColumns() {
  const columns = [
    ['bio', 'VARCHAR(300) NULL'],
    ['avatar_url', 'VARCHAR(512) NULL'],
    ['avatar_public_id', 'VARCHAR(255) NULL'],
    ['recovery_code_hash', 'VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL'],
    ['session_version', 'INT UNSIGNED NOT NULL DEFAULT 0']
  ];
  for (const [name, definition] of columns) {
    const [rows] = await pool.query(
      `SELECT COUNT(*) AS count
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'users'
         AND COLUMN_NAME = ?`,
      [name]
    );
    if (Number(rows[0]?.count || 0) === 0) {
      await pool.query(`ALTER TABLE users ADD COLUMN ${name} ${definition}`);
    }
  }
}

async function ensureContentColumnType() {
  const [rows] = await pool.query(
    `SELECT DATA_TYPE AS dataType
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'posts'
       AND COLUMN_NAME = 'content'`
  );
  const dataType = String(rows[0]?.dataType || rows[0]?.DATA_TYPE || '').toLowerCase();
  if (dataType === 'mediumtext' || dataType === 'longtext') return;
  await pool.query(
    'ALTER TABLE posts MODIFY COLUMN content MEDIUMTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL'
  );
}

let schemaPromise = null;
export async function ensureSchema() {
  if (!pool) throw new Error('database_configuration_missing');
  if (!schemaPromise) schemaPromise = initializeSchema();
  try {
    await schemaPromise;
  } catch (error) {
    schemaPromise = null;
    throw error;
  }
}

function isCloudinaryConfigured() {
  return Boolean(
    process.env.CLOUDINARY_CLOUD_NAME
    && process.env.CLOUDINARY_API_KEY
    && process.env.CLOUDINARY_API_SECRET
  );
}

function configureCloudinary() {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
    secure: true
  });
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isOwnedCloudinaryAsset(url, publicId, expectedType) {
  const cloud = process.env.CLOUDINARY_CLOUD_NAME;
  if (!cloud || !url || !publicId) return false;
  const prefix = `${MEDIA_FOLDER}/`;
  if (!String(publicId).startsWith(prefix)) return false;
  const leaf = String(publicId).slice(prefix.length);
  if (!leaf || leaf.includes('/') || leaf.includes('..') || leaf.includes('%') || leaf.includes('\\')) return false;
  let parsed;
  try { parsed = new URL(String(url)); } catch { return false; }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'res.cloudinary.com') return false;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
  const resource = expectedType === 'video' ? 'video' : 'image';
  const allowedExt = expectedType === 'video' ? 'mp4|webm' : 'jpg|jpeg|png|webp|gif';
  const pattern = new RegExp(
    `^/${escapeRegExp(cloud)}/${resource}/upload/v\\d+/${escapeRegExp(MEDIA_FOLDER)}/${escapeRegExp(leaf)}(?:\\.(?:${allowedExt}))?$`,
    'i'
  );
  try {
    return pattern.test(decodeURIComponent(parsed.pathname));
  } catch {
    return false;
  }
}

// --- Pure security helpers (exported for unit tests) ---

export function ownerKeyForPublisher(publisher) {
  if (!publisher) return null;
  if (publisher.isAdmin) return 'admin';
  const id = publisher.authorId ?? publisher.user?.id;
  return id == null ? null : `user:${id}`;
}

export function canAttachMedia(row, ownerKey, resourceType) {
  return Boolean(
    row
    && ownerKey
    && row.owner_key === ownerKey
    && row.status === 'pending'
    && row.resource_type === resourceType
  );
}

const ALLOWED_CLOUDINARY_FORMATS = {
  image: new Set(['jpg', 'jpeg', 'png', 'webp', 'gif']),
  video: new Set(['mp4', 'webm'])
};

export function evaluateCloudinaryAsset(resource, expectedType, maxBytes = maxMediaBytes) {
  if (!resource || typeof resource !== 'object') return { ok: false, reason: 'missing' };
  if (resource.resource_type !== expectedType) return { ok: false, reason: 'type' };
  const format = String(resource.format || '').toLowerCase();
  if (!ALLOWED_CLOUDINARY_FORMATS[expectedType]?.has(format)) return { ok: false, reason: 'format' };
  const bytes = Number(resource.bytes);
  if (!Number.isFinite(bytes) || bytes < 0) return { ok: false, reason: 'missing' };
  if (bytes > maxBytes) return { ok: false, reason: 'too_large' };
  return { ok: true, reason: null };
}

export function isSessionVersionCurrent(tokenVersion, databaseVersion) {
  const token = tokenVersion == null ? 0 : Number(tokenVersion);
  const database = databaseVersion == null ? 0 : Number(databaseVersion);
  return Number.isInteger(token) && token >= 0 && token === database;
}

export function adminPasswordFingerprint(
  password = process.env.ADMIN_PASSWORD,
  secret = process.env.SESSION_SECRET
) {
  if (!password || !secret) return null;
  return crypto.createHmac('sha256', String(secret))
    .update(`admin-password:${String(password)}`)
    .digest('hex');
}

export function rateWindowStart(nowMs, windowMs) {
  return Math.floor(nowMs / windowMs) * windowMs;
}

export function rateLimitKey(scope, part) {
  return crypto.createHash('sha256').update(`${scope}\0${String(part ?? '')}`).digest('hex');
}

export function decideRateLimit({ hitCount, limit, windowStart, windowMs, nowMs }) {
  const allowed = Number(hitCount) <= Number(limit);
  const retryAfterSec = allowed
    ? 0
    : Math.max(1, Math.ceil((Number(windowStart) + Number(windowMs) - Number(nowMs)) / 1000));
  return { allowed, retryAfterSec };
}

function isAdminEnabled() {
  return Boolean(process.env.ADMIN_PASSWORD && process.env.SESSION_SECRET)
    && !evaluateSecretStrength().adminBlocked;
}

function isUserAuthEnabled() {
  return Boolean(process.env.SESSION_SECRET)
    && !evaluateSecretStrength().sessionBlocked;
}

const SECRET_CONFIG_ERROR = 'خطأ في إعداد الخادم يمنع تسجيل الدخول حاليًا. تواصل مع إدارة الموقع.';

// Returns true when it already responded: weak secrets in production get a
// distinct server-configuration 503, missing secrets keep the existing
// feature-disabled message.
function sendAuthUnavailable(res, { admin = false, disabledMessage }) {
  const report = evaluateSecretStrength();
  if (admin ? report.adminBlocked : report.sessionBlocked) {
    res.status(503).json({ error: SECRET_CONFIG_ERROR });
    return true;
  }
  if (!(admin ? isAdminEnabled() : isUserAuthEnabled())) {
    res.status(503).json({ error: disabledMessage });
    return true;
  }
  return false;
}

export function normalizeUsername(value) {
  return String(value || '').trim().toLowerCase();
}

export function validateUsername(value) {
  const username = normalizeUsername(value);
  if (!USERNAME_PATTERN.test(username)) return null;
  if (RESERVED_USERNAMES.has(username)) return null;
  return username;
}

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = await scryptAsync(String(password), salt, 64);
  return `scrypt$${salt.toString('base64url')}$${Buffer.from(derived).toString('base64url')}`;
}

export async function verifyPassword(password, stored) {
  try {
    const [scheme, saltPart, hashPart] = String(stored || '').split('$');
    if (scheme !== 'scrypt' || !saltPart || !hashPart) return false;
    const salt = Buffer.from(saltPart, 'base64url');
    const expected = Buffer.from(hashPart, 'base64url');
    if (!salt.length || expected.length !== 64) return false;
    const derived = Buffer.from(await scryptAsync(String(password), salt, 64));
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

const RECOVERY_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function generateRecoveryCode() {
  const bytes = crypto.randomBytes(16);
  const chars = [...bytes].map((byte) => RECOVERY_CODE_ALPHABET[byte % RECOVERY_CODE_ALPHABET.length]);
  return [0, 4, 8, 12].map((start) => chars.slice(start, start + 4).join('')).join('-');
}

export function normalizeRecoveryCode(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

const DUMMY_PASSWORD_HASH = 'scrypt$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

function publicUser(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    username: row.username,
    displayName: row.displayName ?? row.display_name,
    bio: row.bio || '',
    avatarUrl: row.avatarUrl ?? row.avatar_url ?? null,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : (row.createdAt ?? row.created_at ?? null)
  };
}

function safeEqualString(provided, expected) {
  const a = Buffer.from(String(provided), 'utf8');
  const b = Buffer.from(String(expected), 'utf8');
  const n = Math.max(a.length, b.length, 1);
  const pa = Buffer.alloc(n);
  const pb = Buffer.alloc(n);
  if (a.length) a.copy(pa);
  if (b.length) b.copy(pb);
  const contentEqual = crypto.timingSafeEqual(pa, pb);
  return contentEqual && a.length === b.length;
}

export function signSession(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', process.env.SESSION_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifySession(token) {
  if (!token || !process.env.SESSION_SECRET || evaluateSecretStrength().sessionBlocked) return null;
  try {
    const dot = String(token).indexOf('.');
    if (dot < 1) return null;
    const body = String(token).slice(0, dot);
    const sig = String(token).slice(dot + 1);
    const expected = crypto.createHmac('sha256', process.env.SESSION_SECRET).update(body).digest('base64url');
    if (!safeEqualString(sig, expected)) return null;
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload || !['admin', 'user'].includes(payload.role) || typeof payload.exp !== 'number') return null;
    if (payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!key) continue;
    try { out[key] = decodeURIComponent(value); }
    catch { out[key] = value; }
  }
  return out;
}

function isHttpsRequest(req) {
  return Boolean(req.secure || String(req.get('x-forwarded-proto') || '').split(',')[0].trim() === 'https');
}

function cookieOptions(req, token, maxAgeSec, cookieName = SESSION_COOKIE) {
  const parts = [
    `${cookieName}=${token}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Strict',
    `Max-Age=${maxAgeSec}`
  ];
  if (isHttpsRequest(req)) parts.push('Secure');
  return parts.join('; ');
}

function setSessionCookie(req, res, token) {
  res.setHeader('Set-Cookie', cookieOptions(req, token, Math.floor(SESSION_MAX_AGE_MS / 1000)));
}

function clearSessionCookie(req, res) {
  res.setHeader('Set-Cookie', cookieOptions(req, '', 0));
}

function setUserSessionCookie(req, res, token) {
  res.setHeader('Set-Cookie', cookieOptions(req, token, Math.floor(USER_SESSION_MAX_AGE_MS / 1000), USER_SESSION_COOKIE));
}

function clearUserSessionCookie(req, res) {
  res.setHeader('Set-Cookie', cookieOptions(req, '', 0, USER_SESSION_COOKIE));
}

function readAdminSession(req) {
  if (!isAdminEnabled()) return null;
  const payload = verifySession(parseCookies(req)[SESSION_COOKIE]);
  if (payload?.role !== 'admin') return null;
  // Sessions issued before the fingerprint existed are rejected on purpose:
  // changing ADMIN_PASSWORD must invalidate every admin session.
  const expected = adminPasswordFingerprint();
  if (!payload.pf || !expected || !safeEqualString(payload.pf, expected)) return null;
  return payload;
}

function readUserSession(req) {
  if (!isUserAuthEnabled()) return null;
  const payload = verifySession(parseCookies(req)[USER_SESSION_COOKIE]);
  if (payload?.role !== 'user' || !/^\d{1,20}$/.test(String(payload.sub || ''))) return null;
  return payload;
}

async function loadCurrentUser(req) {
  const session = readUserSession(req);
  if (!session) return null;
  const [rows] = await pool.execute(
    'SELECT id, username, display_name AS displayName, bio, avatar_url AS avatarUrl, session_version AS sessionVersion, created_at AS createdAt FROM users WHERE id = ?',
    [String(session.sub)]
  );
  if (!rows.length) return null;
  if (!isSessionVersionCurrent(session.sv, rows[0].sessionVersion)) return null;
  return publicUser(rows[0]);
}

function requireAdmin(req, res, next) {
  if (sendAuthUnavailable(res, { admin: true, disabledMessage: 'لوحة الإدارة غير مفعّلة. عيّن ADMIN_PASSWORD وSESSION_SECRET في متغيرات البيئة.' })) return;
  const session = readAdminSession(req);
  if (!session) return res.status(401).json({ error: 'يجب تسجيل الدخول أولًا.' });
  req.adminSession = session;
  next();
}

async function requirePublisher(req, res, next) {
  try {
    if (readAdminSession(req)) {
      req.publisher = { isAdmin: true, user: null, authorId: null };
      return next();
    }
    if (sendAuthUnavailable(res, { disabledMessage: 'حسابات المستخدمين غير مفعّلة حاليًا.' })) return;
    const user = await loadCurrentUser(req);
    if (!user) return res.status(401).json({ error: 'سجّل الدخول أولًا لتتمكن من النشر.' });
    req.publisher = { isAdmin: false, user, authorId: user.id };
    next();
  } catch {
    res.status(500).json({ error: 'تعذر التحقق من تسجيل الدخول الآن.' });
  }
}

async function requireUser(req, res, next) {
  try {
    if (sendAuthUnavailable(res, { disabledMessage: 'حسابات المستخدمين غير مفعّلة حاليًا.' })) return;
    const user = await loadCurrentUser(req);
    if (!user) return res.status(401).json({ error: 'سجّل الدخول أولًا.' });
    req.currentUser = user;
    next();
  } catch {
    res.status(500).json({ error: 'تعذر التحقق من تسجيل الدخول الآن.' });
  }
}

app.set('trust proxy', shouldTrustProxy() ? 1 : false);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'", "script-src 'self' https://challenges.cloudflare.com", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com", "img-src 'self' data: blob: https://res.cloudinary.com",
    "media-src 'self' blob: https://res.cloudinary.com", "connect-src 'self' https://api.cloudinary.com https://challenges.cloudflare.com",
    "frame-src https://challenges.cloudflare.com",
    "base-uri 'none'", "object-src 'none'", "frame-ancestors 'none'", "form-action 'self'"
  ].join('; '));
  res.setHeader('Strict-Transport-Security', HSTS_HEADER_VALUE);
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  res.on('finish', () => {
    if (req.method === 'GET' || !req.route?.path) return;
    if (req.route.path.startsWith('/api/admin/') || req.route.path.startsWith('/api/auth/')) {
      console.info(JSON.stringify({ event: 'account-action', route: req.route.path, status: res.statusCode }));
    }
  });
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const site = req.get('Sec-Fetch-Site');
    if (site && site !== 'same-origin' && site !== 'none') {
      return res.status(403).json({ error: 'الطلب غير مسموح من هذا الموقع.' });
    }
  }
  next();
});
const skipDatabasePaths = new Set([
  '/api/admin/session',
  '/api/admin/status',
  '/api/admin/logout',
  '/api/auth/logout'
]);

app.use((req, res, next) => {
  if (skipDatabasePaths.has(req.path) || (req.path !== '/_health' && !req.path.startsWith('/api/'))) return next();
  ensureSchema().then(() => next()).catch((error) => {
    console.error('Database initialization failed:', error?.code || 'unknown');
    if (req.path === '/_health') return res.status(503).json({ ok: false });
    res.status(503).json({ error: 'تعذر الاتصال بقاعدة البيانات.' });
  });
});
app.use(express.json({ limit: JSON_BODY_LIMIT }));

// The general API limiter stays in memory (best-effort flood protection only).
// Sensitive routes use the database-backed limiter below so limits hold across
// every serverless instance.
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 120,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'طلبات كثيرة خلال فترة قصيرة. حاول مجددًا بعد قليل.' }
});

function requestIp(req) {
  return String(req.ip || req.socket?.remoteAddress || 'unknown').replace(/^::ffff:/, '');
}

async function incrementRateLimit(key, windowStart) {
  // Atomic fixed-window increment. Assignments in ON DUPLICATE KEY UPDATE are
  // evaluated left to right, so hit_count sees the previous window_start.
  await pool.execute(
    `INSERT INTO rate_limits (rate_key, window_start, hit_count) VALUES (?, ?, 1)
     ON DUPLICATE KEY UPDATE
       hit_count = IF(window_start < VALUES(window_start), 1, hit_count + 1),
       window_start = GREATEST(window_start, VALUES(window_start))`,
    [key, windowStart]
  );
  const [rows] = await pool.execute(
    'SELECT window_start AS windowStart, hit_count AS hitCount FROM rate_limits WHERE rate_key = ?',
    [key]
  );
  return rows[0] || { windowStart, hitCount: 1 };
}

async function decrementRateLimit(key, windowStart) {
  await pool.execute(
    'UPDATE rate_limits SET hit_count = GREATEST(hit_count - 1, 0) WHERE rate_key = ? AND window_start = ?',
    [key, windowStart]
  );
}

function cleanupRateLimitsOpportunistically(nowMs) {
  if (Math.random() >= 0.02) return;
  pool.execute('DELETE FROM rate_limits WHERE window_start < ?', [nowMs - 7 * 24 * 60 * 60 * 1000])
    .catch(() => {});
}

// keysFor(req) returns the raw key parts (e.g. IP, username); only their
// SHA-256 hashes are stored. With skipSuccessfulRequests the hit is rolled
// back when the response succeeds, so only failures count.
function dbRateLimit({ scope, windowMs, limit, message, keysFor, skipSuccessfulRequests = false }) {
  return async (req, res, next) => {
    if (!pool) {
      return res.status(503).json({ error: 'تعذر التحقق من حدود المحاولات الآن. حاول مجددًا بعد قليل.' });
    }
    const nowMs = Date.now();
    const windowStart = rateWindowStart(nowMs, windowMs);
    const keys = [...new Set(keysFor(req).filter((part) => part != null && part !== ''))]
      .map((part) => rateLimitKey(scope, part));
    try {
      let retryAfterSec = 0;
      for (const key of keys) {
        const row = await incrementRateLimit(key, windowStart);
        const decision = decideRateLimit({
          hitCount: row.hitCount,
          limit,
          windowStart: Number(row.windowStart),
          windowMs,
          nowMs
        });
        if (!decision.allowed) retryAfterSec = Math.max(retryAfterSec, decision.retryAfterSec);
      }
      cleanupRateLimitsOpportunistically(nowMs);
      if (retryAfterSec > 0) {
        res.setHeader('Retry-After', String(retryAfterSec));
        return res.status(429).json({ error: message });
      }
      if (skipSuccessfulRequests) {
        res.on('finish', () => {
          if (res.statusCode < 400) {
            for (const key of keys) decrementRateLimit(key, windowStart).catch(() => {});
          }
        });
      }
      return next();
    } catch {
      // Fail closed: never let a database error bypass the limit.
      return res.status(503).json({ error: 'تعذر التحقق من حدود المحاولات الآن. حاول مجددًا بعد قليل.' });
    }
  };
}

const createPostLimiter = dbRateLimit({
  scope: 'create-post',
  windowMs: 15 * 60 * 1000,
  limit: 12,
  message: 'وصلت إلى حد النشر المؤقت. حاول مجددًا بعد قليل.',
  keysFor: (req) => [`ip:${requestIp(req)}`, ownerKeyForPublisher(req.publisher) ? `owner:${ownerKeyForPublisher(req.publisher)}` : null]
});
const uploadSignLimiter = dbRateLimit({
  scope: 'upload-sign',
  windowMs: 15 * 60 * 1000,
  limit: 20,
  message: 'طلبات كثيرة لتجهيز رفع الملفات. حاول مجددًا بعد قليل.',
  keysFor: (req) => [`ip:${requestIp(req)}`, ownerKeyForPublisher(req.publisher) ? `owner:${ownerKeyForPublisher(req.publisher)}` : null]
});
const loginLimiter = dbRateLimit({
  scope: 'admin-login',
  windowMs: 15 * 60 * 1000,
  limit: 5,
  skipSuccessfulRequests: true,
  message: 'محاولات كثيرة لتسجيل الدخول. حاول مجددًا بعد 15 دقيقة.',
  keysFor: (req) => [`ip:${requestIp(req)}`]
});
const registerLimiter = dbRateLimit({
  scope: 'register',
  windowMs: 60 * 60 * 1000,
  limit: 5,
  message: 'تم إنشاء حسابات كثيرة من هذا الاتصال. حاول مجددًا بعد ساعة.',
  keysFor: (req) => [`ip:${requestIp(req)}`]
});
const userLoginLimiter = dbRateLimit({
  scope: 'user-login',
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  message: 'محاولات كثيرة لتسجيل الدخول. حاول مجددًا بعد 15 دقيقة.',
  keysFor: (req) => [`ip:${requestIp(req)}`, normalizeUsername(req.body?.username) ? `user:${normalizeUsername(req.body?.username)}` : null]
});
const recoverLimiter = dbRateLimit({
  scope: 'recover',
  windowMs: 15 * 60 * 1000,
  limit: 5,
  skipSuccessfulRequests: true,
  message: 'محاولات استعادة كثيرة. حاول مجددًا بعد 15 دقيقة.',
  keysFor: (req) => [`ip:${requestIp(req)}`, normalizeUsername(req.body?.username) ? `user:${normalizeUsername(req.body?.username)}` : null]
});
// Generous per-IP ceilings: one vote per signed cookie per poll is the real
// integrity rule; this only slows cookie-clearing scripts without choking
// shared NAT networks (schools, offices, carrier CGNAT).
const voteLimiter = dbRateLimit({
  scope: 'poll-vote',
  windowMs: 15 * 60 * 1000,
  limit: 60,
  message: 'تصويتات كثيرة خلال فترة قصيرة. حاول مجددًا بعد قليل.',
  keysFor: (req) => [`ip:${requestIp(req)}`]
});
const votePostLimiter = dbRateLimit({
  scope: 'poll-vote-post',
  windowMs: 15 * 60 * 1000,
  limit: 30,
  message: 'تصويتات كثيرة على هذا الاستطلاع خلال فترة قصيرة. حاول مجددًا بعد قليل.',
  keysFor: (req) => [`ip:${requestIp(req)}:post:${String(req.params.id || '')}`]
});
app.use('/api/', apiLimiter);

const mediaUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: maxMediaBytes, files: 1, fields: 8, fieldSize: 8000 }
});
function parseMultipartPost(req, res, next) {
  if (!req.is('multipart/form-data')) return next();
  mediaUpload.single('media')(req, res, next);
}

app.get('/_health', async (_req, res) => {
  try {
    if (!pool) throw new Error('database_configuration_missing');
    await pool.query('SELECT 1');
    res.status(200).json({ ok: true });
  } catch {
    res.status(503).json({ ok: false });
  }
});

function mapPost(post, optionsByPost) {
  return {
    id: String(post.id),
    type: post.type,
    content: post.content,
    mediaUrl: post.mediaUrl || null,
    createdAt: post.createdAt instanceof Date ? post.createdAt.toISOString() : post.createdAt,
    isHidden: Boolean(Number(post.isHidden)),
    author: post.authorUsername
      ? { id: String(post.authorId), username: post.authorUsername, displayName: post.authorDisplayName, avatarUrl: post.authorAvatarUrl || null }
      : null,
    options: optionsByPost.get(String(post.id)) || []
  };
}

async function loadPostsWithOptions(limit, { includeHidden = false, authorId = null } = {}) {
  const conditions = [];
  const params = [];
  if (!includeHidden) conditions.push('p.is_hidden = 0');
  if (authorId != null) {
    conditions.push('p.author_id = ?');
    params.push(String(authorId));
  }
  const whereSql = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const [posts] = await pool.query(
    `SELECT p.id, p.post_type AS type, p.content, p.media_url AS mediaUrl,
            p.created_at AS createdAt, p.is_hidden AS isHidden,
            p.author_id AS authorId, u.username AS authorUsername,
            u.display_name AS authorDisplayName, u.avatar_url AS authorAvatarUrl
     FROM posts p
     LEFT JOIN users u ON u.id = p.author_id
     ${whereSql}
     ORDER BY p.created_at DESC, p.id DESC LIMIT ?`,
    [...params, limit]
  );
  if (!posts.length) return [];
  const ids = posts.map((post) => post.id);
  const [options] = await pool.query(
    `SELECT id, post_id AS postId, option_label AS label, votes_count AS votes
     FROM poll_options WHERE post_id IN (?) ORDER BY id`,
    [ids]
  );
  const optionsByPost = new Map();
  for (const option of options) {
    const key = String(option.postId);
    if (!optionsByPost.has(key)) optionsByPost.set(key, []);
    optionsByPost.get(key).push({ id: String(option.id), label: option.label, votes: Number(option.votes) });
  }
  return posts.map((post) => mapPost(post, optionsByPost));
}


async function verifyTurnstileToken(token, ip) {
  try {
    const body = new URLSearchParams({
      secret: String(process.env.TURNSTILE_SECRET_KEY || ''),
      response: String(token || '')
    });
    if (ip && ip !== 'unknown') body.set('remoteip', ip);
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) return false;
    const data = await response.json().catch(() => null);
    return data?.success === true;
  } catch {
    // Timeout or network failure fails closed.
    return false;
  }
}

// Optional registration/recovery CAPTCHA: fully off until both Turnstile
// keys are set; half-configured fails closed in production.
async function requireTurnstile(req, res, next) {
  const config = evaluateTurnstileConfig();
  if (config.blocked) {
    return res.status(503).json({ error: 'خطأ في إعداد الخادم يمنع إكمال العملية حاليًا. تواصل مع إدارة الموقع.' });
  }
  if (!config.enabled) return next();
  const token = String(req.body?.turnstileToken || '');
  if (!token || !(await verifyTurnstileToken(token, requestIp(req)))) {
    return res.status(400).json({ error: 'أكمل التحقق الأمني ثم حاول مجددًا.' });
  }
  return next();
}

app.post('/api/auth/register', registerLimiter, requireTurnstile, async (req, res) => {
  if (sendAuthUnavailable(res, { disabledMessage: 'إنشاء الحسابات غير مفعّل حاليًا.' })) return;
  const username = validateUsername(req.body?.username);
  const displayName = String(req.body?.displayName || '').trim().replace(/\s+/g, ' ');
  const password = String(req.body?.password || '');
  if (!username) {
    return res.status(400).json({ error: 'اسم المستخدم يجب أن يكون 3 إلى 30 حرفًا إنجليزيًا صغيرًا أو رقمًا أو شرطة سفلية، وألا يكون اسمًا محجوزًا.' });
  }
  if (!displayName || [...displayName].length > 60) {
    return res.status(400).json({ error: 'اكتب اسمًا ظاهرًا لا يتجاوز 60 حرفًا.' });
  }
  if (password.length < 8 || password.length > 128) {
    return res.status(400).json({ error: 'كلمة المرور يجب أن تكون بين 8 و128 حرفًا.' });
  }
  try {
    const passwordHash = await hashPassword(password);
    const recoveryCode = generateRecoveryCode();
    const recoveryCodeHash = await hashPassword(normalizeRecoveryCode(recoveryCode));
    const [result] = await pool.execute(
      'INSERT INTO users (username, display_name, password_hash, recovery_code_hash) VALUES (?, ?, ?, ?)',
      [username, displayName, passwordHash, recoveryCodeHash]
    );
    const user = { id: String(result.insertId), username, displayName, bio: '', avatarUrl: null };
    const token = signSession({ role: 'user', sub: user.id, sv: 0, exp: Date.now() + USER_SESSION_MAX_AGE_MS });
    setUserSessionCookie(req, res, token);
    res.status(201).json({ user, recoveryCode });
  } catch (error) {
    if (error?.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'اسم المستخدم مستخدم من قبل. اختر اسمًا آخر.' });
    }
    res.status(500).json({ error: 'تعذر إنشاء الحساب الآن. حاول مجددًا.' });
  }
});

app.post('/api/auth/login', userLoginLimiter, async (req, res) => {
  if (sendAuthUnavailable(res, { disabledMessage: 'تسجيل الدخول غير مفعّل حاليًا.' })) return;
  const username = normalizeUsername(req.body?.username);
  const password = String(req.body?.password || '');
  if (!USERNAME_PATTERN.test(username) || !password || password.length > 128) {
    return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة.' });
  }
  try {
    const [rows] = await pool.execute(
      'SELECT id, username, display_name AS displayName, password_hash AS passwordHash, session_version AS sessionVersion, created_at AS createdAt FROM users WHERE username = ?',
      [username]
    );
    const row = rows[0] || null;
    const passwordOk = await verifyPassword(password, row?.passwordHash || DUMMY_PASSWORD_HASH);
    if (!row || !passwordOk) {
      return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة.' });
    }
    const user = publicUser(row);
    const token = signSession({ role: 'user', sub: user.id, sv: Number(row.sessionVersion || 0), exp: Date.now() + USER_SESSION_MAX_AGE_MS });
    setUserSessionCookie(req, res, token);
    res.json({ user });
  } catch {
    res.status(500).json({ error: 'تعذر تسجيل الدخول الآن. حاول مجددًا.' });
  }
});

app.post('/api/auth/logout', (req, res) => {
  clearUserSessionCookie(req, res);
  res.json({ ok: true });
});

app.get('/api/auth/me', async (req, res) => {
  try {
    const user = isUserAuthEnabled() ? await loadCurrentUser(req) : null;
    res.json({ user, admin: Boolean(readAdminSession(req)), accountsEnabled: isUserAuthEnabled(), turnstileSiteKey: evaluateTurnstileConfig().siteKey });
  } catch {
    res.status(500).json({ error: 'تعذر التحقق من تسجيل الدخول الآن.' });
  }
});

app.post('/api/auth/recover', recoverLimiter, requireTurnstile, async (req, res) => {
  if (sendAuthUnavailable(res, { disabledMessage: 'استعادة الحساب غير مفعّلة حاليًا.' })) return;
  const username = normalizeUsername(req.body?.username);
  const recoveryCode = normalizeRecoveryCode(req.body?.recoveryCode);
  const newPassword = String(req.body?.newPassword || '');
  if (!USERNAME_PATTERN.test(username) || recoveryCode.length !== 16) {
    return res.status(401).json({ error: 'اسم المستخدم أو رمز الاستعادة غير صحيح.' });
  }
  if (newPassword.length < 8 || newPassword.length > 128) {
    return res.status(400).json({ error: 'كلمة المرور الجديدة يجب أن تكون بين 8 و128 حرفًا.' });
  }
  try {
    const [rows] = await pool.execute(
      'SELECT id, username, display_name AS displayName, bio, avatar_url AS avatarUrl, recovery_code_hash AS recoveryCodeHash, session_version AS sessionVersion, created_at AS createdAt FROM users WHERE username = ?',
      [username]
    );
    const row = rows[0] || null;
    const codeOk = await verifyPassword(recoveryCode, row?.recoveryCodeHash || DUMMY_PASSWORD_HASH);
    if (!row || !row.recoveryCodeHash || !codeOk) {
      return res.status(401).json({ error: 'اسم المستخدم أو رمز الاستعادة غير صحيح.' });
    }
    const passwordHash = await hashPassword(newPassword);
    const newRecoveryCode = generateRecoveryCode();
    const recoveryCodeHash = await hashPassword(normalizeRecoveryCode(newRecoveryCode));
    // Only the request that consumes this exact code may issue a new session.
    const [updated] = await pool.execute(
      'UPDATE users SET password_hash = ?, recovery_code_hash = ?, session_version = session_version + 1 WHERE id = ? AND recovery_code_hash = ? AND session_version = ?',
      [passwordHash, recoveryCodeHash, String(row.id), row.recoveryCodeHash, row.sessionVersion]
    );
    if (updated.affectedRows !== 1) {
      return res.status(401).json({ error: 'اسم المستخدم أو رمز الاستعادة غير صحيح.' });
    }
    const user = publicUser(row);
    const token = signSession({ role: 'user', sub: user.id, sv: Number(row.sessionVersion) + 1, exp: Date.now() + USER_SESSION_MAX_AGE_MS });
    setUserSessionCookie(req, res, token);
    res.json({ user, recoveryCode: newRecoveryCode });
  } catch {
    res.status(500).json({ error: 'تعذرت استعادة الحساب الآن. حاول مجددًا.' });
  }
});

app.post('/api/auth/password', requireUser, async (req, res) => {
  const currentPassword = String(req.body?.currentPassword || '');
  const newPassword = String(req.body?.newPassword || '');
  if (newPassword.length < 8 || newPassword.length > 128) {
    return res.status(400).json({ error: 'كلمة المرور الجديدة يجب أن تكون بين 8 و128 حرفًا.' });
  }
  try {
    const [rows] = await pool.execute(
      'SELECT password_hash AS passwordHash, session_version AS sessionVersion FROM users WHERE id = ?',
      [req.currentUser.id]
    );
    const passwordOk = rows.length && await verifyPassword(currentPassword, rows[0].passwordHash);
    if (!passwordOk) return res.status(401).json({ error: 'كلمة المرور الحالية غير صحيحة.' });
    const [updated] = await pool.execute(
      'UPDATE users SET password_hash = ?, session_version = session_version + 1 WHERE id = ? AND session_version = ?',
      [await hashPassword(newPassword), req.currentUser.id, rows[0].sessionVersion]
    );
    if (updated.affectedRows !== 1) return res.status(401).json({ error: 'أعد تسجيل الدخول.' });
    // Re-issue the current session at the new version; all other sessions die.
    const token = signSession({ role: 'user', sub: req.currentUser.id, sv: Number(rows[0].sessionVersion) + 1, exp: Date.now() + USER_SESSION_MAX_AGE_MS });
    setUserSessionCookie(req, res, token);
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'تعذر تغيير كلمة المرور الآن.' });
  }
});

app.post('/api/auth/recovery-code', requireUser, async (req, res) => {
  const password = String(req.body?.password || '');
  try {
    const [rows] = await pool.execute(
      'SELECT password_hash AS passwordHash, session_version AS sessionVersion FROM users WHERE id = ?',
      [req.currentUser.id]
    );
    const passwordOk = rows.length && await verifyPassword(password, rows[0].passwordHash);
    if (!passwordOk) return res.status(401).json({ error: 'كلمة المرور غير صحيحة.' });
    const recoveryCode = generateRecoveryCode();
    const [updated] = await pool.execute(
      'UPDATE users SET recovery_code_hash = ? WHERE id = ? AND session_version = ?',
      [await hashPassword(normalizeRecoveryCode(recoveryCode)), req.currentUser.id, rows[0].sessionVersion]
    );
    if (updated.affectedRows !== 1) return res.status(401).json({ error: 'أعد تسجيل الدخول.' });
    res.json({ recoveryCode });
  } catch {
    res.status(500).json({ error: 'تعذر إنشاء رمز استعادة جديد الآن.' });
  }
});

app.patch('/api/auth/profile', requireUser, async (req, res) => {
  const displayName = String(req.body?.displayName ?? req.currentUser.displayName).trim().replace(/\s+/g, ' ');
  const bio = String(req.body?.bio ?? req.currentUser.bio ?? '').trim();
  if (!displayName || [...displayName].length > 60) {
    return res.status(400).json({ error: 'اكتب اسمًا ظاهرًا لا يتجاوز 60 حرفًا.' });
  }
  if ([...bio].length > 300) {
    return res.status(400).json({ error: 'النبذة يجب ألا تتجاوز 300 حرف.' });
  }
  const hasAvatarField = Object.prototype.hasOwnProperty.call(req.body || {}, 'avatarUrl');
  const ownerKey = `user:${req.currentUser.id}`;
  let avatarUrl;
  let avatarPublicId;
  if (hasAvatarField) {
    if (req.body.avatarUrl === null) {
      avatarUrl = null;
      avatarPublicId = null;
    } else {
      avatarUrl = String(req.body.avatarUrl || '').trim();
      avatarPublicId = String(req.body.avatarPublicId || '').trim();
      if (!isCloudinaryConfigured() || !isOwnedCloudinaryAsset(avatarUrl, avatarPublicId, 'image')) {
        return res.status(400).json({ error: 'رابط الصورة الشخصية غير صالح أو لا ينتمي إلى حساب التخزين.' });
      }
      const prepared = await prepareSignedAttachment(avatarPublicId, ownerKey, 'image')
        .catch(() => ({ ok: false, status: 500, error: 'تعذر التحقق من الصورة الآن. حاول مجددًا.' }));
      if (!prepared.ok) return res.status(prepared.status).json({ error: prepared.error });
    }
  }
  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      'SELECT avatar_url AS avatarUrl, avatar_public_id AS avatarPublicId FROM users WHERE id = ? FOR UPDATE',
      [req.currentUser.id]
    );
    const previous = rows[0] || {};
    if (hasAvatarField) {
      if (avatarPublicId && !await claimMediaUpload(connection, avatarPublicId, ownerKey, 'image')) {
        await connection.rollback();
        return res.status(400).json({ error: 'هذه الصورة لا تتبع حسابك أو سبق استخدامها. ارفعها مجددًا.' });
      }
      await connection.execute(
        'UPDATE users SET display_name = ?, bio = ?, avatar_url = ?, avatar_public_id = ? WHERE id = ?',
        [displayName, bio || null, avatarUrl, avatarPublicId, req.currentUser.id]
      );
    } else {
      await connection.execute(
        'UPDATE users SET display_name = ?, bio = ? WHERE id = ?',
        [displayName, bio || null, req.currentUser.id]
      );
      avatarUrl = previous.avatarUrl || null;
    }
    await connection.commit();
    connection.release();
    connection = null;
    if (hasAvatarField && previous.avatarPublicId && previous.avatarPublicId !== avatarPublicId) {
      await releaseMediaAsset(previous.avatarPublicId, 'image');
    }
    res.json({
      user: { ...req.currentUser, displayName, bio, avatarUrl: avatarUrl || null }
    });
  } catch {
    if (connection) await connection.rollback().catch(() => {});
    res.status(500).json({ error: 'تعذر حفظ صفحتك الآن. حاول مجددًا.' });
  } finally {
    connection?.release();
  }
});

app.get('/api/users/:username', async (req, res) => {
  const username = normalizeUsername(req.params.username);
  if (!USERNAME_PATTERN.test(username)) {
    return res.status(404).json({ error: 'هذا المستخدم غير موجود.' });
  }
  try {
    const [rows] = await pool.execute(
      'SELECT id, username, display_name AS displayName, bio, avatar_url AS avatarUrl, created_at AS createdAt FROM users WHERE username = ?',
      [username]
    );
    if (!rows.length) return res.status(404).json({ error: 'هذا المستخدم غير موجود.' });
    const profile = publicUser(rows[0]);
    const currentUser = isUserAuthEnabled() ? await loadCurrentUser(req) : null;
    const isOwner = Boolean(currentUser && currentUser.id === profile.id);
    const isAdmin = Boolean(readAdminSession(req));
    const posts = await loadPostsWithOptions(100, {
      authorId: profile.id,
      includeHidden: isOwner || isAdmin
    });
    const [[countRow]] = await pool.execute(
      'SELECT COUNT(*) AS count FROM posts WHERE author_id = ? AND is_hidden = 0',
      [profile.id]
    );
    res.json({
      user: profile,
      posts,
      postCount: Number(countRow?.count || 0),
      isOwner,
      viewer: currentUser,
      admin: isAdmin
    });
  } catch {
    res.status(500).json({ error: 'تعذر تحميل صفحة المستخدم الآن.' });
  }
});

app.get('/api/posts', async (_req, res) => {
  try {
    const posts = await loadPostsWithOptions(60);
    res.json({ posts });
  } catch {
    res.status(500).json({ error: 'تعذر تحميل المشاركات الآن.' });
  }
});

function uploadBufferToCloudinary(buffer, options) {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(options, (error, result) => {
      if (error || !result?.secure_url) {
        reject(error || new Error('storage_upload_failed'));
        return;
      }
      resolve(result);
    });
    stream.end(buffer);
  });
}

async function storeMedia(file, expectedType) {
  if (!isCloudinaryConfigured()) throw new Error('storage_unavailable');
  const detected = await fileTypeFromBuffer(file.buffer);
  const allowed = expectedType === 'image' ? imageMimeTypes : videoMimeTypes;
  if (!detected || !allowed.has(detected.mime)) throw new Error('unsupported_media');
  configureCloudinary();
  const resourceType = expectedType === 'video' ? 'video' : 'image';
  try {
    const result = await uploadBufferToCloudinary(file.buffer, {
      folder: MEDIA_FOLDER,
      public_id: crypto.randomUUID(),
      overwrite: false,
      resource_type: resourceType,
      allowed_formats: expectedType === 'video' ? VIDEO_FORMATS : IMAGE_FORMATS,
      timeout: 60000
    });
    return { url: result.secure_url, publicId: result.public_id };
  } catch (error) {
    if (error?.message === 'unsupported_media') throw error;
    throw new Error('storage_upload_failed');
  }
}

async function destroyCloudinaryAsset(publicId, postType) {
  if (!publicId || !isCloudinaryConfigured()) return false;
  configureCloudinary();
  const resourceType = postType === 'video' ? 'video' : 'image';
  try {
    const result = await cloudinary.uploader.destroy(publicId, { resource_type: resourceType, invalidate: true, timeout: 5000 });
    return result?.result === 'ok' || result?.result === 'not found';
  } catch {
    // Keep the database delete even if remote deletion fails.
    return false;
  }
}

async function countMediaReferences(publicId, connection = pool) {
  const [rows] = await connection.execute(
    `SELECT
       (SELECT COUNT(*) FROM posts WHERE media_public_id = ?) +
       (SELECT COUNT(*) FROM users WHERE avatar_public_id = ?) AS refs`,
    [publicId, publicId]
  );
  return Number(rows[0]?.refs || 0);
}

// Destroy the remote asset only when nothing references it anymore, and drop
// its ownership row. Legacy assets without a row are handled the same way.
async function releaseMediaAsset(publicId, postType) {
  if (!publicId) return;
  try {
    if (await countMediaReferences(publicId) > 0) return;
    // Keep the ownership row if remote deletion failed so the asset stays
    // tracked instead of becoming an untracked orphan.
    if (await destroyCloudinaryAsset(publicId, postType)) {
      await pool.execute('DELETE FROM media_uploads WHERE public_id = ?', [publicId]);
    }
  } catch {
    // Best effort: a leftover asset is preferable to failing the request.
  }
}

async function cleanupOrphanUploads(limit = 3) {
  const [rows] = await pool.execute(
    `SELECT public_id AS publicId, resource_type AS resourceType
     FROM media_uploads
     WHERE status = 'pending' AND created_at < (NOW() - INTERVAL 24 HOUR)
     ORDER BY created_at ASC LIMIT ${Number(limit)}`
  );
  for (const row of rows) {
    await discardPendingUpload(pool, row.publicId, row.resourceType);
  }
}

// Serialize disposal with claimMediaUpload. A selected candidate may have
// become attached while the cleanup worker was waiting for a connection.
export async function discardPendingUpload(database, publicId, type, destroy = destroyCloudinaryAsset) {
  const connection = await database.getConnection();
  try {
    await connection.beginTransaction();
    const [pending] = await connection.execute(
      "SELECT public_id FROM media_uploads WHERE public_id = ? AND resource_type = ? AND status = 'pending' FOR UPDATE",
      [publicId, type]
    );
    if (pending.length && await countMediaReferences(publicId, connection) === 0 && await destroy(publicId, type)) {
      await connection.execute("DELETE FROM media_uploads WHERE public_id = ? AND status = 'pending'", [publicId]);
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}

// Verify a signed-upload asset actually exists in Cloudinary with an allowed
// format/type and within the size cap. Returns one of:
// { ok: true } | { ok: false, kind: 'invalid' } | { ok: false, kind: 'transient' }
async function verifySignedAsset(publicId, expectedType) {
  configureCloudinary();
  let resource;
  try {
    resource = await cloudinary.api.resource(publicId, { resource_type: expectedType });
  } catch (error) {
    if (error?.http_code === 404 || error?.error?.http_code === 404) {
      return { ok: false, kind: 'invalid', reason: 'missing' };
    }
    return { ok: false, kind: 'transient', reason: 'lookup_failed' };
  }
  const evaluation = evaluateCloudinaryAsset(resource, expectedType);
  if (!evaluation.ok) return { ok: false, kind: 'invalid', reason: evaluation.reason };
  return { ok: true };
}

// Shared gate for attaching a signed upload: ownership row must be pending and
// belong to the caller, then the remote asset is verified (H4). Invalid
// assets are destroyed and their row removed; transient lookup failures keep
// the row so the user can retry. Returns { ok } or { ok:false, status, error }.
async function prepareSignedAttachment(publicId, ownerKey, expectedType) {
  const [rows] = await pool.execute(
    'SELECT public_id, owner_key, resource_type, status FROM media_uploads WHERE public_id = ?',
    [publicId]
  );
  if (!canAttachMedia(rows[0], ownerKey, expectedType)) {
    return { ok: false, status: 400, error: 'هذه الوسائط لا تتبع حسابك أو سبق استخدامها. ارفع الملف مجددًا.' };
  }
  const verification = await verifySignedAsset(publicId, expectedType);
  if (verification.ok) return { ok: true };
  if (verification.kind === 'transient') {
    return { ok: false, status: 502, error: 'تعذر التحقق من الملف المرفوع الآن. حاول مجددًا.' };
  }
  await discardPendingUpload(pool, publicId, expectedType).catch(() => {});
  if (verification.reason === 'too_large') {
    return { ok: false, status: 413, error: 'حجم الملف يتجاوز الحد الأقصى وهو 25 ميغابايت.' };
  }
  return { ok: false, status: 400, error: 'صيغة الملف غير مدعومة أو لا تطابق نوع المشاركة.' };
}

// Atomically claim a pending upload inside the caller's transaction.
async function claimMediaUpload(connection, publicId, ownerKey, expectedType) {
  const [result] = await connection.execute(
    `UPDATE media_uploads SET status = 'attached', attached_at = NOW()
     WHERE public_id = ? AND owner_key = ? AND resource_type = ? AND status = 'pending'`,
    [publicId, ownerKey, expectedType]
  );
  return result.affectedRows === 1;
}

app.post('/api/uploads/sign', requirePublisher, uploadSignLimiter, async (req, res) => {
  if (!isCloudinaryConfigured()) {
    return res.status(503).json({ error: 'رفع الوسائط غير متاح حاليًا لأن خدمة التخزين غير مُعدّة.' });
  }
  if ((process.env.CLOUDINARY_API_SECRET || '').includes('*')) {
    return res.status(500).json({ error: 'رفع الوسائط غير متاح حاليًا. تواصل مع مسؤول الموقع.' });
  }
  const resourceType = String(req.body?.resourceType || '');
  if (resourceType !== 'image' && resourceType !== 'video') {
    return res.status(400).json({ error: 'نوع الملف غير صالح.' });
  }
  const timestamp = Math.floor(Date.now() / 1000);
  const publicId = crypto.randomUUID();
  const allowedFormats = resourceType === 'video' ? VIDEO_FORMATS : IMAGE_FORMATS;
  try {
    // Record ownership before issuing the signature; only this owner may
    // later attach the asset. Also sweep a few day-old orphan uploads.
    await pool.execute(
      "INSERT INTO media_uploads (public_id, owner_key, resource_type, status) VALUES (?, ?, ?, 'pending')",
      [`${MEDIA_FOLDER}/${publicId}`, ownerKeyForPublisher(req.publisher), resourceType]
    );
    await cleanupOrphanUploads().catch(() => {});
  } catch {
    return res.status(500).json({ error: 'تعذر تجهيز رفع الملف الآن. حاول مجددًا.' });
  }
  const paramsToSign = {
    timestamp,
    folder: MEDIA_FOLDER,
    public_id: publicId,
    allowed_formats: allowedFormats,
    overwrite: false
  };
  configureCloudinary();
  // Browser unsigned/signed uploads are verified by Cloudinary with SHA-1 and signature version 1
  // (unencoded param string). Be explicit so a future SDK default cannot change the signed string.
  const signature = cloudinary.utils.api_sign_request(
    paramsToSign,
    process.env.CLOUDINARY_API_SECRET,
    'sha1',
    1
  );
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  res.json({
    cloudName,
    apiKey: process.env.CLOUDINARY_API_KEY,
    timestamp,
    signature,
    folder: MEDIA_FOLDER,
    publicId,
    resourceType,
    allowedFormats,
    overwrite: false,
    maxFileBytes: maxMediaBytes,
    uploadUrl: `https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/${resourceType}/upload`
  });
});

app.post('/api/posts', requirePublisher, createPostLimiter, parseMultipartPost, async (req, res) => {
  const type = String(req.body?.type || '');
  const content = String(req.body?.content || '').trim();
  if (!postTypes.has(type)) return res.status(400).json({ error: 'نوع المشاركة غير صالح.' });
  if (content.length > MAX_CONTENT_LENGTH) return res.status(400).json({ error: 'النص أطول من الحد المسموح. اختصر المنشور ثم حاول مجددًا.' });
  if ((type === 'text' || type === 'poll') && !content) return res.status(400).json({ error: 'اكتب نص المشاركة أولًا.' });

  let options = [];
  if (type === 'poll') {
    try { options = typeof req.body.options === 'string' ? JSON.parse(req.body.options) : req.body.options; }
    catch { return res.status(400).json({ error: 'خيارات الاستطلاع غير صالحة.' }); }
    if (!Array.isArray(options)) return res.status(400).json({ error: 'خيارات الاستطلاع غير صالحة.' });
    options = [...new Set(options.map((option) => String(option).trim()).filter(Boolean))];
    if (options.length < 2 || options.length > 6 || options.some((option) => option.length > 100)) {
      return res.status(400).json({ error: 'أضف من خيارين إلى 6 خيارات، بحد أقصى 100 حرف لكل خيار.' });
    }
  }

  let mediaUrl = null;
  let mediaPublicId = null;
  let signedAttachment = false;
  let serverUploaded = false;
  const ownerKey = ownerKeyForPublisher(req.publisher);
  if (type === 'image' || type === 'video') {
    if (req.file) {
      try {
        const stored = await storeMedia(req.file, type);
        mediaUrl = stored.url;
        mediaPublicId = stored.publicId;
        serverUploaded = true;
      } catch (error) {
        if (error.message === 'unsupported_media') return res.status(415).json({ error: 'صيغة الملف غير مدعومة أو لا تطابق نوع المشاركة.' });
        if (error.message === 'storage_unavailable') return res.status(503).json({ error: 'رفع الوسائط غير متاح حاليًا لأن خدمة التخزين غير مُعدّة.' });
        return res.status(502).json({ error: 'تعذر رفع الملف إلى التخزين الدائم. حاول مجددًا.' });
      }
    } else {
      const providedUrl = String(req.body?.mediaUrl || '').trim();
      const providedId = String(req.body?.mediaPublicId || '').trim();
      if (!providedUrl || !providedId) return res.status(400).json({ error: 'اختر ملف الوسائط المطلوب.' });
      if (!isCloudinaryConfigured()) return res.status(503).json({ error: 'رفع الوسائط غير متاح حاليًا لأن خدمة التخزين غير مُعدّة.' });
      if (!isOwnedCloudinaryAsset(providedUrl, providedId, type)) {
        return res.status(400).json({ error: 'رابط الوسائط غير صالح أو لا ينتمي إلى حساب التخزين.' });
      }
      const prepared = await prepareSignedAttachment(providedId, ownerKey, type)
        .catch(() => ({ ok: false, status: 500, error: 'تعذر التحقق من الوسائط الآن. حاول مجددًا.' }));
      if (!prepared.ok) return res.status(prepared.status).json({ error: prepared.error });
      mediaUrl = providedUrl;
      mediaPublicId = providedId;
      signedAttachment = true;
    }
  }

  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    if (signedAttachment && !await claimMediaUpload(connection, mediaPublicId, ownerKey, type)) {
      await connection.rollback();
      return res.status(400).json({ error: 'هذه الوسائط لا تتبع حسابك أو سبق استخدامها. ارفع الملف مجددًا.' });
    }
    if (serverUploaded) {
      await connection.execute(
        "INSERT INTO media_uploads (public_id, owner_key, resource_type, status, attached_at) VALUES (?, ?, ?, 'attached', NOW())",
        [mediaPublicId, ownerKey, type]
      );
    }
    const [result] = await connection.execute(
      'INSERT INTO posts (author_id, post_type, content, media_url, media_public_id) VALUES (?, ?, ?, ?, ?)',
      [req.publisher?.authorId || null, type, content, mediaUrl, mediaPublicId]
    );
    const postId = result.insertId;
    if (type === 'poll') {
      for (const label of options) await connection.execute('INSERT INTO poll_options (post_id, option_label) VALUES (?, ?)', [postId, label]);
    }
    await connection.commit();
    res.status(201).json({ id: String(postId) });
  } catch {
    if (connection) await connection.rollback().catch(() => {});
    if (serverUploaded && mediaPublicId) {
      await destroyCloudinaryAsset(mediaPublicId, type).catch(() => {});
    }
    res.status(500).json({ error: 'تعذر حفظ المشاركة الآن.' });
  } finally {
    connection?.release();
  }
});

app.post('/api/posts/:id/vote', voteLimiter, votePostLimiter, async (req, res) => {
  const postId = String(req.params.id);
  const optionId = String(req.body?.optionId || '');
  if (!/^\d{1,20}$/.test(postId) || !/^\d{1,20}$/.test(optionId)) {
    return res.status(400).json({ error: 'بيانات التصويت غير صالحة.' });
  }
  // Identity comes from the server-signed voter cookie only; any voterId in
  // the request body is ignored. A missing/forged cookie gets a fresh one.
  let voterId = verifyVoterCookie(parseCookies(req)[VOTER_COOKIE]);
  const issueCookie = !voterId;
  if (!voterId) voterId = crypto.randomUUID();
  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [poll] = await connection.execute("SELECT id FROM posts WHERE id = ? AND post_type = 'poll' AND is_hidden = 0 FOR UPDATE", [postId]);
    if (!poll.length) { await connection.rollback(); return res.status(404).json({ error: 'الاستطلاع غير موجود.' }); }
    const [option] = await connection.execute('SELECT id FROM poll_options WHERE id = ? AND post_id = ? FOR UPDATE', [optionId, postId]);
    if (!option.length) { await connection.rollback(); return res.status(400).json({ error: 'الخيار لا يتبع هذا الاستطلاع.' }); }
    const [existing] = await connection.execute(
      'SELECT option_id AS optionId FROM poll_votes WHERE post_id = ? AND voter_id = ? FOR UPDATE',
      [postId, voterId]
    );
    let changed = false;
    if (!existing.length) {
      await connection.execute('INSERT INTO poll_votes (post_id, option_id, voter_id) VALUES (?, ?, ?)', [postId, optionId, voterId]);
      await connection.execute('UPDATE poll_options SET votes_count = votes_count + 1 WHERE id = ?', [optionId]);
    } else if (String(existing[0].optionId) !== optionId) {
      // Changing the choice moves the single vote; totals stay consistent.
      await connection.execute('UPDATE poll_votes SET option_id = ? WHERE post_id = ? AND voter_id = ?', [optionId, postId, voterId]);
      await connection.execute('UPDATE poll_options SET votes_count = GREATEST(votes_count - 1, 0) WHERE id = ?', [String(existing[0].optionId)]);
      await connection.execute('UPDATE poll_options SET votes_count = votes_count + 1 WHERE id = ?', [optionId]);
      changed = true;
    }
    await connection.commit();
    if (issueCookie) {
      res.setHeader('Set-Cookie', cookieOptions(req, signVoterId(voterId), VOTER_COOKIE_MAX_AGE_SEC, VOTER_COOKIE));
    }
    res.json({ ok: true, changed, optionId });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    res.status(500).json({ error: 'تعذر تسجيل التصويت الآن.' });
  } finally {
    connection?.release();
  }
});

app.delete('/api/posts/:id', async (req, res) => {
  const postId = String(req.params.id);
  if (!/^\d{1,20}$/.test(postId)) return res.status(400).json({ error: 'معرّف المنشور غير صالح.' });
  let connection;
  try {
    const isAdmin = Boolean(readAdminSession(req));
    const currentUser = !isAdmin && isUserAuthEnabled() ? await loadCurrentUser(req) : null;
    if (!isAdmin && !currentUser) {
      return res.status(401).json({ error: 'سجّل الدخول أولًا.' });
    }
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      'SELECT id, author_id, post_type, media_public_id FROM posts WHERE id = ? FOR UPDATE',
      [postId]
    );
    if (!rows.length) {
      await connection.rollback();
      return res.status(404).json({ error: 'المنشور غير موجود.' });
    }
    const post = rows[0];
    if (!isAdmin && String(post.author_id || '') !== currentUser.id) {
      await connection.rollback();
      return res.status(403).json({ error: 'يمكنك حذف منشوراتك فقط.' });
    }
    await connection.execute('DELETE FROM posts WHERE id = ?', [postId]);
    await connection.commit();
    connection.release();
    connection = null;
    await releaseMediaAsset(post.media_public_id, post.post_type);
    res.json({ ok: true });
  } catch {
    if (connection) await connection.rollback().catch(() => {});
    res.status(500).json({ error: 'تعذر حذف المنشور الآن.' });
  } finally {
    connection?.release();
  }
});

app.get('/api/admin/session', (req, res) => {
  res.json({ admin: Boolean(readAdminSession(req)) });
});

app.get('/api/admin/status', (req, res) => {
  res.json({ enabled: isAdminEnabled(), authenticated: Boolean(readAdminSession(req)), totpEnabled: evaluateTotpConfig().enabled });
});

app.post('/api/admin/login', loginLimiter, async (req, res) => {
  if (sendAuthUnavailable(res, { admin: true, disabledMessage: 'لوحة الإدارة غير مفعّلة. عيّن ADMIN_PASSWORD وSESSION_SECRET في متغيرات البيئة.' })) return;
  const password = String(req.body?.password || '');
  if (!safeEqualString(password, process.env.ADMIN_PASSWORD)) {
    return res.status(401).json({ error: 'كلمة المرور غير صحيحة.' });
  }
  const totp = evaluateTotpConfig();
  if (totp.blocked) {
    return res.status(503).json({ error: 'خطأ في إعداد الخادم يمنع تسجيل الدخول حاليًا. تواصل مع إدارة الموقع.' });
  }
  if (totp.enabled) {
    const counter = verifyTotp(process.env.ADMIN_TOTP_SECRET, req.body?.totpCode);
    if (counter == null) {
      return res.status(401).json({ error: 'رمز التحقق غير صحيح.' });
    }
    // Replay prevention: each time-step code may be consumed only once,
    // recorded in the existing rate_limits table.
    try {
      const row = await incrementRateLimit(
        rateLimitKey('admin-totp', `counter:${counter}`),
        counter * 30000
      );
      if (Number(row.hitCount) > 1) {
        return res.status(401).json({ error: 'رمز التحقق غير صحيح.' });
      }
    } catch {
      return res.status(503).json({ error: 'تعذر التحقق من رمز الدخول الآن. حاول مجددًا بعد قليل.' });
    }
  }
  const token = signSession({ role: 'admin', pf: adminPasswordFingerprint(), exp: Date.now() + SESSION_MAX_AGE_MS });
  setSessionCookie(req, res, token);
  res.json({ ok: true });
});

app.post('/api/admin/logout', (req, res) => {
  clearSessionCookie(req, res);
  res.json({ ok: true });
});

app.get('/api/admin/posts', requireAdmin, async (_req, res) => {
  try {
    const posts = await loadPostsWithOptions(200, { includeHidden: true });
    res.json({ posts });
  } catch {
    res.status(500).json({ error: 'تعذر تحميل المشاركات الآن.' });
  }
});

app.patch('/api/admin/posts/:id/visibility', requireAdmin, async (req, res) => {
  const postId = String(req.params.id);
  if (!/^\d{1,20}$/.test(postId)) return res.status(400).json({ error: 'معرّف المنشور غير صالح.' });
  if (typeof req.body?.hidden !== 'boolean') {
    return res.status(400).json({ error: 'قيمة الإخفاء غير صالحة.' });
  }
  const isHidden = req.body.hidden;
  try {
    const [rows] = await pool.execute('SELECT id FROM posts WHERE id = ?', [postId]);
    if (!rows.length) return res.status(404).json({ error: 'المنشور غير موجود.' });
    await pool.execute('UPDATE posts SET is_hidden = ? WHERE id = ?', [isHidden ? 1 : 0, postId]);
    res.json({ ok: true, id: postId, isHidden });
  } catch {
    res.status(500).json({ error: 'تعذر تحديث ظهور المنشور الآن.' });
  }
});

app.delete('/api/admin/posts/:id', requireAdmin, async (req, res) => {
  const postId = String(req.params.id);
  if (!/^\d{1,20}$/.test(postId)) return res.status(400).json({ error: 'معرّف المنشور غير صالح.' });
  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      'SELECT id, post_type, media_public_id FROM posts WHERE id = ? FOR UPDATE',
      [postId]
    );
    if (!rows.length) {
      await connection.rollback();
      return res.status(404).json({ error: 'المنشور غير موجود.' });
    }
    const post = rows[0];
    await connection.execute('DELETE FROM posts WHERE id = ?', [postId]);
    await connection.commit();
    connection.release();
    connection = null;
    await releaseMediaAsset(post.media_public_id, post.post_type);
    res.json({ ok: true });
  } catch {
    if (connection) await connection.rollback().catch(() => {});
    res.status(500).json({ error: 'تعذر حذف المنشور الآن.' });
  } finally {
    connection?.release();
  }
});

app.get(['/login', '/register', '/recover'], (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(publicDir, 'auth.html'));
});

app.get('/.well-known/assetlinks.json', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.type('application/json');
  res.sendFile(path.join(publicDir, '.well-known', 'assetlinks.json'), { dotfiles: 'allow' });
});

app.get('/settings', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(publicDir, 'settings.html'));
});

app.get('/u/:username', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(publicDir, 'index.html'));
});

app.get('/admin', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(publicDir, 'admin.html'));
});

app.use(express.static(publicDir, { index: 'index.html', etag: true, setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') }));
app.use((_req, res) => res.status(404).json({ error: 'الصفحة غير موجودة.' }));
app.use((error, _req, res, _next) => {
  if (error?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'بيانات الطلب غير صالحة.' });
  }
  if (error instanceof multer.MulterError) {
    if (error.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'حجم الملف يتجاوز الحد الأقصى وهو 25 ميغابايت.' });
    return res.status(400).json({ error: 'تعذر قراءة ملف الوسائط.' });
  }
  if (error?.type === 'entity.too.large' || error?.status === 413) {
    return res.status(413).json({ error: 'حجم المنشور أكبر من المسموح.' });
  }
  res.status(500).json({ error: 'حدث خطأ غير متوقع.' });
});

export { app };

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry) === __filename;
  } catch {
    return false;
  }
}

async function start() {
  app.listen(port, '0.0.0.0', () => console.log(`Application listening on port ${port}`));
  try {
    await ensureSchema();
  } catch (error) {
    console.error(`Database is not ready: ${error.message === 'database_configuration_missing' ? 'database configuration missing' : 'database initialization error'}`);
  }
}

if (isDirectRun()) {
  start().catch(async (error) => {
    console.error(`Application startup failed: ${error.message === 'database_configuration_missing' ? 'database configuration missing' : 'database initialization error'}`);
    if (pool) await pool.end().catch(() => {});
    process.exit(1);
  });
}
