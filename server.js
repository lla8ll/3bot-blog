import crypto from 'node:crypto';
import fs from 'node:fs';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import mysql from 'mysql2/promise';
import { v2 as cloudinary } from 'cloudinary';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.join(__dirname, 'public');
const app = express();
const port = Number(process.env.PORT || 3000);
const maxMediaBytes = 25 * 1024 * 1024;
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
  'support', 'help', 'about', 'privacy', 'terms', 'health', 'root', 'system', 'bookmarks',
  'search', 'tag', 'tags', 'trending', 'explore', 'notifications', 'messages', 'communities', 'c'
]);
export const MAX_CONTENT_LENGTH = 1000000;
// 1M UTF-16 code units of Arabic/emoji text are ~2MB of UTF-8 (more when
// JSON-escaped); 8mb admits the full text limit while still capping bodies.
export const JSON_BODY_LIMIT = '8mb';
export const SITE_ORIGIN = 'https://3bot-blog.vercel.app';

// A browser navigation to an unknown path gets the Arabic 404 page; API and
// JSON callers keep the JSON error shape.
export function wantsHtmlNotFound(pathname, acceptHeader) {
  if (String(pathname || '').startsWith('/api')) return false;
  return String(acceptHeader || '').includes('text/html');
}

// --- Pagination / excerpt / media display helpers (pure, unit-tested) ---

export const POST_EXCERPT_CHARS = 1000;

// Feed cursors also carry the item kind: reposts (rank 1) sort ahead of
// posts (rank 0) at the same timestamp, then by their own row id.
export function encodePostCursor(createdAt, id, kind = 'post') {
  const ms = createdAt instanceof Date ? createdAt.getTime() : Date.parse(createdAt);
  if (!Number.isFinite(ms) || !/^\d{1,20}$/.test(String(id))) return null;
  const k = kind === 'repost' ? 'r' : 'p';
  return Buffer.from(JSON.stringify({ c: ms, i: String(id), k }), 'utf8').toString('base64url');
}

export function decodePostCursor(cursor) {
  if (typeof cursor !== 'string' || !cursor || cursor.length > 200) return null;
  try {
    const data = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Number.isFinite(data?.c) || data.c < 0 || !/^\d{1,20}$/.test(String(data?.i))) return null;
    if (data.k !== undefined && !['p', 'r'].includes(data.k)) return null;
    return { createdAtMs: data.c, id: String(data.i), kind: data.k === 'r' ? 'repost' : 'post' };
  } catch {
    return null;
  }
}

export function parsePageLimit(value, defaultLimit, maxLimit) {
  if (value === undefined || value === null || value === '') return defaultLimit;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return null;
  return Math.min(parsed, maxLimit);
}

// List payloads carry an excerpt; the full text is fetched on demand from
// GET /api/posts/:id when the reader expands a long post.
export function excerptContent(content, maxChars = POST_EXCERPT_CHARS) {
  const text = String(content ?? '');
  const chars = [...text];
  if (chars.length <= maxChars) return { text, truncated: false };
  return { text: chars.slice(0, maxChars).join(''), truncated: true };
}

export function shortAltText(content, fallback = 'صورة منشورة') {
  const text = String(content ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return fallback;
  const chars = [...text];
  return chars.length > 120 ? `${chars.slice(0, 117).join('')}…` : text;
}

// Insert a delivery transform into an owned Cloudinary URL. Anything that is
// not a plain res.cloudinary.com upload URL is rejected (null) so callers
// fall back to the stored URL untouched.
export function cloudinaryDisplayUrl(url, type = 'image', maxWidth = 1200) {
  let parsed;
  try { parsed = new URL(String(url || '')); } catch { return null; }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'res.cloudinary.com') return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const match = parsed.pathname.match(/^\/[^/]+\/(image|video)\/upload\/(.+)$/);
  if (!match || match[1] !== type) return null;
  const rest = match[2];
  const firstSegment = rest.split('/')[0];
  // Already transformed (a segment with transform keys) or a versioned path
  // is expected; anything else is left alone.
  if (!/^v\d+$/.test(firstSegment) && !rest.includes('/')) return null;
  if (/^[a-z]{1,3}_[^/]*,/.test(firstSegment) || /^[a-z]{1,3}_[^/]*$/.test(firstSegment) && !/^v\d+$/.test(firstSegment)) {
    return parsed.toString();
  }
  const transform = `f_auto,q_auto,w_${maxWidth},c_limit`;
  parsed.pathname = parsed.pathname.replace('/upload/', `/upload/${transform}/`);
  return parsed.toString();
}

export function cloudinaryPosterUrl(url) {
  const display = cloudinaryDisplayUrl(url, 'video', 1280);
  if (!display) return null;
  return display.replace(/\.(mp4|webm)$/i, '.jpg');
}

// --- Media gateway (pure, unit-tested) ---
// Stored media URLs (R2 public-read or Cloudinary upload URLs) are never
// handed to clients any more. Serializers emit /media/<ref> instead, where
// ref is the SHA-256 of the stored URL: it cannot be reversed into the
// storage link, and the gateway re-checks the viewer's session and the
// referencing rows (post chain / DM participants / avatar) before it
// redirects to a short-lived signed R2 GET or proxies a Cloudinary asset.
// A copied gateway link therefore opens nothing for a holder who could not
// see the content inside the blog. Foreign URLs (never produced by the
// signed-upload flow) pass through unchanged.
export const MEDIA_GATEWAY_VARIANTS = ['orig', 'display', 'poster', 'avatar', 'avatar-sm'];

export function mediaAssetRef(storedUrl) {
  if (!storedUrl) return null;
  return crypto.createHash('sha256').update(String(storedUrl)).digest('hex');
}

export function isGatewayMediaUrl(storedUrl, env = process.env) {
  const value = String(storedUrl || '');
  if (/^r2:\/\/posts\/[a-zA-Z0-9_-]+\/[0-9a-f-]{36}\.(jpg|png|webp|gif|mp4|webm)$/i.test(value)) return true;
  let parsed;
  try { parsed = new URL(value); } catch { return false; }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
  if (parsed.hostname === 'res.cloudinary.com') return true;
  if (parsed.hostname.endsWith('.r2.dev') || parsed.hostname.endsWith('.r2.cloudflarestorage.com')) return true;
  const publicBase = String(env?.R2_PUBLIC_URL || '').trim();
  if (publicBase) {
    try { return parsed.origin === new URL(publicBase).origin; } catch { return false; }
  }
  return false;
}

export function mediaGatewayUrl(storedUrl, variant = 'orig', env = process.env) {
  if (!storedUrl) return null;
  if (!isGatewayMediaUrl(storedUrl, env)) return String(storedUrl);
  const v = MEDIA_GATEWAY_VARIANTS.includes(variant) ? variant : 'orig';
  return `/media/${mediaAssetRef(storedUrl)}?v=${v}`;
}

// Display/poster variants keep their previous semantics: only Cloudinary
// assets have transformed derivatives, everything else falls back to the
// original through the gateway.
export function mediaDisplayGatewayUrl(storedUrl, type = 'image') {
  if (!storedUrl || !cloudinaryDisplayUrl(storedUrl, type === 'video' ? 'video' : 'image', type === 'video' ? 1280 : 1200)) return null;
  return mediaGatewayUrl(storedUrl, 'display');
}

export function mediaPosterGatewayUrl(storedUrl) {
  if (!storedUrl || !cloudinaryPosterUrl(storedUrl)) return null;
  return mediaGatewayUrl(storedUrl, 'poster');
}

export function avatarGatewayUrls(storedUrl, small = false) {
  if (!storedUrl) return { avatarUrl: null, avatarDisplayUrl: null };
  return {
    avatarUrl: mediaGatewayUrl(storedUrl, 'orig'),
    avatarDisplayUrl: cloudinaryDisplayUrl(storedUrl, 'image', small ? 160 : 320)
      ? mediaGatewayUrl(storedUrl, small ? 'avatar-sm' : 'avatar')
      : null
  };
}

// Absolute form for OG tags and the account export: gateway paths become
// site URLs (still session/permission checked when opened), foreign URLs
// stay as stored.
export function absoluteMediaUrl(url, origin = SITE_ORIGIN) {
  if (!url) return null;
  const value = String(url);
  if (value.startsWith('/media/')) return `${origin}${value}`;
  const gateway = mediaGatewayUrl(value, 'orig');
  return gateway && gateway.startsWith('/media/') ? `${origin}${gateway}` : value;
}

// Who may open one stored asset, from every row that references it. A post
// reference carries the ancestor chain evaluated for this viewer and for an
// anonymous visitor (publicChain), so cacheability never depends on the
// viewer's own approvals. DM media is participants-only (the admin session
// alone never opens it, matching the admin panel). Avatars are identity and
// stay public unless the account is banned. isPublic means an anonymous
// holder may open it, so only then may caches store the response.
export function decideMediaAccess(references, viewer = {}) {
  const grants = (ref, v) => {
    if (!ref) return false;
    if (ref.kind === 'avatar') return !ref.ownerBanned || Boolean(v.isAdmin);
    if (ref.kind === 'dm') {
      return Boolean(v.userId)
        && (String(v.userId) === String(ref.senderId) || String(v.userId) === String(ref.recipientId));
    }
    if (ref.kind === 'post') {
      const chain = v.anonymous ? ref.publicChain : ref.chain;
      return isPostChainVisibleTo(chain, { isAdmin: Boolean(v.isAdmin) });
    }
    return false;
  };
  const list = Array.isArray(references) ? references : [];
  const reference = list.find((ref) => grants(ref, viewer)) || null;
  const isPublic = list.some((ref) => grants(ref, { userId: null, isAdmin: false, anonymous: true }));
  return { allowed: Boolean(reference), isPublic, reference };
}

export function buildRobotsTxt(origin = SITE_ORIGIN) {
  return [
    'User-agent: *',
    'Allow: /',
    'Disallow: /admin',
    'Disallow: /api/',
    'Disallow: /settings',
    'Disallow: /bookmarks',
    'Disallow: /notifications',
    'Disallow: /messages',
    'Disallow: /search',
    'Disallow: /media/',
    '',
    `Sitemap: ${origin}/sitemap.xml`,
    ''
  ].join('\n');
}

export function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

export function buildSitemapXml(entries, origin = SITE_ORIGIN) {
  const urls = entries.map((entry) => {
    const lastmod = entry.lastmod ? `\n    <lastmod>${escapeXml(entry.lastmod)}</lastmod>` : '';
    return `  <url>\n    <loc>${escapeXml(origin + entry.path)}</loc>${lastmod}\n  </url>`;
  }).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}


// --- Single post page (/p/:id) helpers (pure, unit-tested) ---

export function postPath(id) {
  return /^\d{1,20}$/.test(String(id)) ? `/p/${id}` : null;
}

export function isPostVisibleTo(row, { isOwner = false, isAdmin = false, isApprovedFollower = false, isMuted = false, isBlockedEither = false, isCommunityMember = false } = {}) {
  if (!row) return false;
  // Community gate first: a private (or admin-hidden) community's posts are
  // visible only to its approved members and the admin — not even to their
  // author after leaving, and never through a protected-follower approval.
  const communityVisibility = row.communityVisibility ?? row.community_visibility ?? null;
  const communityHidden = Number(row.communityHidden ?? row.community_hidden ?? 0);
  const member = isCommunityMember || Boolean(Number(row.viewerIsCommunityMember || 0));
  if ((row.communityId ?? row.community_id) != null && !isAdmin) {
    if (communityHidden) return false;
    if (communityVisibility === 'private' && !member) return false;
    if (!communityVisibility) return false;
  }
  if ((Number(row.isHidden) || Number(row.authorBanned)) && !isOwner && !isAdmin) return false;
  if (Number(row.authorProtected) && !isOwner && !isAdmin && !isApprovedFollower) return false;
  if (!isOwner && isContentHiddenByRelation({ isMuted, isBlockedEither, isAdmin })) return false;
  return true;
}

// --- Social interactions / protected accounts (pure, unit-tested) ---

// Who may see a protected account's content (posts, replies, media,
// profile details): the owner, the admin, and approved followers only.
export function canViewAuthorContent({ isProtected = false, isOwner = false, isAdmin = false, isApprovedFollower = false } = {}) {
  if (!isProtected) return true;
  return Boolean(isOwner || isAdmin || isApprovedFollower);
}

// Following a public account is approved immediately; following a
// protected account only creates a pending request.
export function followStatusForTarget(isProtected) {
  return isProtected ? 'pending' : 'approved';
}

export function followStateFor({ isSelf = false, status = null } = {}) {
  if (isSelf) return 'self';
  if (status === 'approved') return 'following';
  if (status === 'pending') return 'pending';
  return 'none';
}

// --- Mute / block / reply control / bookmarks (pure, unit-tested) ---

export const REPLY_POLICIES = ['everyone', 'following', 'followers', 'none'];

// Missing value defaults to 'everyone' (old clients); an explicit unknown
// value is invalid (null) so a typo cannot silently widen who may reply.
export function validateReplyPolicy(value) {
  if (value === undefined || value === null || value === '') return 'everyone';
  return REPLY_POLICIES.includes(value) ? value : null;
}

// Who may reply to a post, from the post author's point of view:
// 'following' = people the author follows, 'followers' = the author's
// approved followers, 'none' = nobody else. The author and the admin can
// always reply. The policy is stored on every post/reply/quote and the
// direct parent's policy governs each reply (nested replies follow their
// own parent, not the thread root).
export function canReplyUnderPolicy(policy, {
  isOwner = false, isAdmin = false,
  authorFollowsReplier = false, replierFollowsAuthor = false
} = {}) {
  if (isOwner || isAdmin) return true;
  switch (policy) {
    case 'following': return Boolean(authorFollowsReplier);
    case 'followers': return Boolean(replierFollowsAuthor);
    case 'none': return false;
    default: return true;
  }
}

export function replyPolicyLabel(policy) {
  return {
    everyone: 'الكل',
    following: 'من أتابعهم',
    followers: 'متابعوني المعتمدون',
    none: 'لا أحد'
  }[policy] || 'الكل';
}

// Mute hides the muted author's content from the muter only; block hides
// each side from the other. Neither applies to the admin, who sees all.
export function isContentHiddenByRelation({ isMuted = false, isBlockedEither = false, isAdmin = false } = {}) {
  if (isAdmin) return false;
  return Boolean(isMuted || isBlockedEither);
}

export function validateBookmarkFolderName(value) {
  const name = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (!name || [...name].length > 60) return null;
  return name;
}

// --- Hashtags / mentions / search / notifications (pure, unit-tested) ---

export const MAX_HASHTAGS_PER_POST = 10;
export const MAX_HASHTAG_LENGTH = 50;
export const MAX_MENTIONS_PER_POST = 10;
export const TRENDING_WINDOW_DAYS = 7;

// Hashtag normalization: Latin case folds, Arabic diacritics (harakat),
// tatweel and Latin combining accents are stripped, and alef variants
// unify to plain alef, so #الإسلام and #الاسلام are the same tag.
// A tag must contain at least one letter; digits/underscore alone
// (#123, #___) are not tags.
const HASHTAG_BODY_PATTERN = /^[a-z0-9_\u0621-\u064a\u0660-\u0669\u066e-\u06d3]+$/;
const HASHTAG_LETTER_PATTERN = /[a-z\u0621-\u064a\u066e-\u06d3]/;

export function normalizeHashtag(value) {
  const raw = String(value ?? '').trim().replace(/^#+/, '');
  const normalized = raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f\u064b-\u065f\u0670\u0640]/g, '')
    .replace(/[\u0622\u0623\u0625\u0671]/g, '\u0627')
    .toLowerCase()
    .replace(/^_+|_+$/g, '');
  if (!normalized || [...normalized].length > MAX_HASHTAG_LENGTH) return null;
  if (!HASHTAG_BODY_PATTERN.test(normalized)) return null;
  if (!HASHTAG_LETTER_PATTERN.test(normalized)) return null;
  return normalized;
}

const HASHTAG_TOKEN_PATTERN = /#([A-Za-z0-9_\u0621-\u064a\u0660-\u0669\u066e-\u06d3\u064b-\u065f\u0670\u0640]+)/g;
const MENTION_TOKEN_PATTERN = /@([A-Za-z0-9_]+)/g;

// A # or @ glued to a word character, another #/@, or & (HTML entity /
// URL fragment) is not a tag/mention: "a#b", "##x", "mail@host" stay plain.
function isTokenBoundary(text, index) {
  if (index === 0) return true;
  const before = text[index - 1];
  if (/[\p{L}\p{N}_#@&]/u.test(before)) return false;
  // URL fragment (example.com/#frag) is not a hashtag/mention.
  if (before === '/' && index >= 2 && /[\p{L}\p{N}.]/u.test(text[index - 2])) return false;
  return true;
}

// Normalized, de-duplicated hashtags in first-appearance order, capped
// at MAX_HASHTAGS_PER_POST so one post cannot flood tag pages/trending.
export function extractHashtags(content, limit = MAX_HASHTAGS_PER_POST) {
  const text = String(content ?? '');
  const tags = [];
  const seen = new Set();
  for (const match of text.matchAll(HASHTAG_TOKEN_PATTERN)) {
    if (tags.length >= limit) break;
    if (!isTokenBoundary(text, match.index)) continue;
    const tag = normalizeHashtag(match[1]);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
  }
  return tags;
}

// Mentioned usernames (lowercase, de-duplicated, capped). A mention
// longer than the 30-char username limit is not truncated into a
// different user; it simply does not count.
export function extractMentions(content, limit = MAX_MENTIONS_PER_POST) {
  const text = String(content ?? '');
  const usernames = [];
  const seen = new Set();
  for (const match of text.matchAll(MENTION_TOKEN_PATTERN)) {
    if (usernames.length >= limit) break;
    if (!isTokenBoundary(text, match.index)) continue;
    const username = match[1].toLowerCase();
    if (!USERNAME_PATTERN.test(username) || seen.has(username)) continue;
    seen.add(username);
    usernames.push(username);
  }
  return usernames;
}

export const NOTIFICATION_TYPES = [
  'like', 'reply', 'repost', 'quote', 'follow', 'follow_request',
  'follow_approved', 'mention', 'direct_message'
];

// Who gets notified: never oneself, never someone who muted or blocked
// the actor (either block direction), never a banned recipient/actor.
// A null actor is the blog itself (admin post/reply/mention).
export function shouldNotify({
  recipientId, actorId = null,
  recipientMutedActor = false, blockedEither = false,
  recipientBanned = false, actorBanned = false
} = {}) {
  if (!recipientId || recipientBanned || actorBanned) return false;
  if (actorId != null && String(recipientId) === String(actorId)) return false;
  if (actorId != null && (recipientMutedActor || blockedEither)) return false;
  return true;
}

export function notificationTargetPath(notification) {
  if (!notification) return '/notifications';
  const { type, postId, actorUsername } = notification;
  if (['like', 'reply', 'repost', 'quote', 'mention'].includes(type) && /^\d{1,20}$/.test(String(postId || ''))) {
    return `/p/${postId}`;
  }
  if (type === 'follow_request') return '/settings';
  if (['follow', 'follow_approved'].includes(type) && actorUsername) {
    return `/u/${encodeURIComponent(actorUsername)}`;
  }
  if (type === 'direct_message') return actorUsername ? `/messages/${encodeURIComponent(actorUsername)}` : '/messages';
  return '/notifications';
}

export function notificationText(type, actorName) {
  const name = actorName || 'مدونة 3bot';
  return {
    like: `أعجب ${name} بمنشورك`,
    reply: `ردّ ${name} على منشورك`,
    repost: `أعاد ${name} نشر منشورك`,
    quote: `اقتبس ${name} منشورك`,
    follow: `بدأ ${name} متابعتك`,
    follow_request: `طلب ${name} متابعتك`,
    follow_approved: `وافق ${name} على طلب متابعتك`,
    mention: `ذكرك ${name} في منشور`,
    direct_message: `أرسل لك ${name} رسالة خاصة`
  }[type] || `لديك إشعار جديد من ${name}`;
}


// --- Direct messages / communities (pure, unit-tested) ---

export const MAX_DIRECT_MESSAGE_LENGTH = 10000;
export const COMMUNITY_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{2,29}$/;
export const RESERVED_COMMUNITY_SLUGS = new Set([
  'admin', 'api', 'auth', 'login', 'register', 'settings', 'bookmarks',
  'search', 'tag', 'tags', 'trending', 'explore', 'notifications',
  'messages', 'communities', 'c', 'u', 'p', 'privacy', 'about', 'help',
  'support', '3bot', 'blog', 'new', 'create'
]);

export function validateCommunitySlug(value) {
  const slug = String(value ?? '').trim().toLowerCase();
  if (!COMMUNITY_SLUG_PATTERN.test(slug) || RESERVED_COMMUNITY_SLUGS.has(slug)) return null;
  return slug;
}

export function validateCommunityInput({ name, slug, description, visibility } = {}) {
  const cleanName = String(name ?? '').trim().replace(/\s+/g, ' ');
  if (!cleanName || [...cleanName].length > 60) return { error: 'اكتب اسم مجتمع لا يتجاوز 60 حرفًا.' };
  const cleanSlug = validateCommunitySlug(slug);
  if (!cleanSlug) return { error: 'معرّف المجتمع يجب أن يكون 3 إلى 30 حرفًا إنجليزيًا صغيرًا أو رقمًا أو شرطة، وألا يكون محجوزًا.' };
  const cleanDescription = String(description ?? '').trim();
  if ([...cleanDescription].length > 500) return { error: 'وصف المجتمع يجب ألا يتجاوز 500 حرف.' };
  if (!['public', 'private'].includes(visibility)) return { error: 'اختر خصوصية المجتمع: عام أو خاص.' };
  return { name: cleanName, slug: cleanSlug, description: cleanDescription, visibility };
}

// Returns null when sending is allowed, else a stable reason code. A mute
// never blocks sending (it only silences the recipient's notifications and
// unread counter); a block in either direction, a ban on either side, and
// a protected recipient who neither approved the sender as a follower nor
// follows the sender all block it.
export function directMessageBlockReason({
  isSelf = false, senderBanned = false, recipientBanned = false,
  blockedBySender = false, blockedByRecipient = false,
  recipientProtected = false, senderApprovedFollower = false,
  recipientFollowsSender = false
} = {}) {
  if (isSelf) return 'self';
  if (senderBanned) return 'sender_banned';
  if (recipientBanned) return 'recipient_banned';
  if (blockedBySender) return 'blocked_by_sender';
  if (blockedByRecipient) return 'blocked_by_recipient';
  if (recipientProtected && !senderApprovedFollower && !recipientFollowsSender) return 'protected';
  return null;
}

export function validateDirectMessage(content, mediaType = null) {
  const text = String(content ?? '').trim();
  if (mediaType != null && !['image', 'video'].includes(mediaType)) return 'نوع وسائط الرسالة غير صالح.';
  if (!text && !mediaType) return 'اكتب رسالة أو أرفق صورة أو فيديو أولًا.';
  if ([...text].length > MAX_DIRECT_MESSAGE_LENGTH) {
    return `الرسالة أطول من الحد المسموح (${MAX_DIRECT_MESSAGE_LENGTH} حرف). اختصرها ثم حاول مجددًا.`;
  }
  return null;
}

// Who may read a community's posts and member list. Public communities are
// readable by anyone; private ones only by approved members and the admin.
// An admin-hidden community is readable by the admin alone.
export function canViewCommunity({ visibility, isHidden = false, isMember = false, isAdmin = false } = {}) {
  if (isAdmin) return true;
  if (isHidden) return false;
  if (visibility === 'public') return true;
  return visibility === 'private' && Boolean(isMember);
}

export const COMMUNITY_ROLES = ['owner', 'moderator', 'member'];

// Moderation hierarchy: the owner manages everyone; a moderator manages
// plain members and join requests, never the owner or fellow moderators.
export function canModerateCommunityMember(actorRole, targetRole) {
  if (actorRole === 'owner') return targetRole !== 'owner';
  if (actorRole === 'moderator') return targetRole === 'member';
  return false;
}

export function communityRoleLabel(role) {
  return { owner: 'المالك', moderator: 'مشرف', member: 'عضو' }[role] || 'عضو';
}

// Escape LIKE wildcards so a search for "100%" or "a_b" stays literal.
export function escapeLikePattern(value) {
  return String(value ?? '').replace(/[%_\\]/g, '\\$&');
}

export const MAX_SEARCH_QUERY_LENGTH = 100;

// A query starting with # is a hashtag search (normalized, one tag);
// anything else is free text over post content and user name/username.
// Returns null for empty/overlong/invalid queries.
export function parseSearchQuery(value) {
  const query = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (!query || [...query].length > MAX_SEARCH_QUERY_LENGTH) return null;
  if (query.startsWith('#')) {
    const tag = normalizeHashtag(query.slice(1).split(' ')[0]);
    if (!tag) return null;
    return { kind: 'hashtag', query, tag };
  }
  if ([...query].length < 2) return null;
  return { kind: 'text', query, tag: null };
}

// Repost/quote decision: a protected author's post can never be reposted
// or quoted, by anyone (owner and approved followers included), so
// protected content cannot be carried into public feeds. Existing
// reposts/quotes of a post whose author later protects the account are
// filtered out / replaced with an unavailable placeholder at read time.
export function canRepostOrQuote(row) {
  if (!row) return false;
  if (Number(row.isHidden) || Number(row.authorBanned)) return false;
  if (Number(row.authorProtected)) return false;
  // Community posts (public or private) are exclusive to their community:
  // never reposted or quoted anywhere, so they cannot be carried into the
  // home feed, a profile, or another community.
  if ((row.communityId ?? row.community_id) != null) return false;
  if ((row.parentPostId ?? row.parent_post_id) != null) return false;
  return true;
}

export function validateQuoteContent(content) {
  const text = String(content || '').trim();
  if (!text) return 'اكتب تعليقك على الاقتباس أولًا.';
  if (text.length > MAX_CONTENT_LENGTH) return 'النص أطول من الحد المسموح. اختصر التعليق ثم حاول مجددًا.';
  return null;
}

// Replies are posts with a parent. A reply is only as visible as its whole
// ancestor chain: hiding or banning an ancestor hides the branch below it
// from everyone except the admin and that ancestor's own author.
export function isReplyPost(row) {
  return Boolean(row && (row.parentPostId ?? row.parent_post_id) != null);
}

export function isPostChainVisibleTo(chain, { isAdmin = false, ignoreMute = false } = {}) {
  if (!Array.isArray(chain) || !chain.length) return false;
  return chain.every((row) => isPostVisibleTo(row, {
    isOwner: Boolean(row.isOwner),
    isAdmin,
    isApprovedFollower: Boolean(row.isApprovedFollower),
    isMuted: ignoreMute ? false : Boolean(Number(row.authorMutedByViewer || 0)),
    isBlockedEither: Boolean(Number(row.authorBlockedEither || 0)),
    isCommunityMember: Boolean(Number(row.viewerIsCommunityMember || 0))
  }));
}

// Shared creation validation. Replies accept text and/or one image/video,
// never a poll; top-level posts keep the existing rules.
export function validatePostCreation(type, content, { isReply = false } = {}) {
  const allowed = isReply ? ['text', 'image', 'video'] : ['text', 'image', 'video', 'poll'];
  if (!allowed.includes(type)) return isReply ? 'الرد يكون بنص أو صورة أو فيديو فقط.' : 'نوع المشاركة غير صالح.';
  if (String(content || '').length > MAX_CONTENT_LENGTH) return 'النص أطول من الحد المسموح. اختصر المنشور ثم حاول مجددًا.';
  if (type === 'text' && !String(content || '').trim()) return isReply ? 'اكتب نص الرد أولًا.' : 'اكتب نص المشاركة أولًا.';
  if (type === 'poll' && !String(content || '').trim()) return 'اكتب نص المشاركة أولًا.';
  return null;
}

// --- Multi-media posts + image editor (pure, unit-tested) ---
// A post/reply/quote may carry up to 8 images/videos. posts.post_type and
// posts.media_url/media_public_id mirror the first item so legacy readers,
// filters and deletion keep working; post_media holds the full ordered set.
export const MAX_POST_MEDIA = 8;
export const MAX_MEDIA_BYTES = maxMediaBytes;

export function normalizePostMediaInput(body, legacyType = null) {
  const raw = body?.media;
  if (raw === undefined || raw === null) {
    const url = String(body?.mediaUrl || '').trim();
    const publicId = String(body?.mediaPublicId || '').trim();
    if (!url && !publicId) return { items: [], error: null };
    if (!['image', 'video'].includes(legacyType)) {
      return { items: [], error: 'نوع الوسائط غير صالح.' };
    }
    if (!url || !publicId) return { items: [], error: 'اختر ملف الوسائط المطلوب.' };
    return { items: [{ type: legacyType, url, publicId, position: 0 }], error: null };
  }
  if (!Array.isArray(raw)) return { items: [], error: 'قائمة الوسائط غير صالحة.' };
  if (raw.length > MAX_POST_MEDIA) {
    return { items: [], error: `يمكنك إرفاق ${MAX_POST_MEDIA} ملفات وسائط كحد أقصى في المنشور الواحد.` };
  }
  const items = [];
  const seen = new Set();
  for (const entry of raw) {
    const type = String(entry?.type || '');
    const url = String(entry?.url || entry?.mediaUrl || '').trim();
    const publicId = String(entry?.publicId || entry?.mediaPublicId || '').trim();
    if (!['image', 'video'].includes(type)) return { items: [], error: 'نوع أحد ملفات الوسائط غير صالح.' };
    if (!url || url.length > 512 || !publicId || publicId.length > 255) {
      return { items: [], error: 'بيانات أحد ملفات الوسائط غير صالحة. ارفع الملف مجددًا.' };
    }
    if (seen.has(publicId)) return { items: [], error: 'لا يمكن إرفاق الملف نفسه أكثر من مرة.' };
    seen.add(publicId);
    items.push({ type, url, publicId, position: items.length });
  }
  return { items, error: null };
}

// Reorder helper shared by the composer UI logic (move one item by delta).
export function moveMediaItem(items, index, delta) {
  const list = Array.isArray(items) ? [...items] : [];
  const target = index + delta;
  if (index < 0 || index >= list.length || target < 0 || target >= list.length) return list;
  [list[index], list[target]] = [list[target], list[index]];
  return list;
}

// Image-editor pure logic (mirrored by the browser editor): filter presets,
// CSS/canvas filter strings, rotation dimensions and crop rectangles.
// Crop rects are normalized {x,y,w,h} in 0..1 of the rotated image.
export const IMAGE_FILTER_PRESETS = {
  none: '',
  bw: 'grayscale(1)',
  warm: 'sepia(0.35) saturate(1.2) hue-rotate(-10deg)',
  cold: 'hue-rotate(15deg) saturate(0.9) brightness(1.05)',
  vintage: 'sepia(0.6) contrast(0.9) brightness(1.05)'
};

export function buildImageFilter({ preset = 'none', brightness = 100, contrast = 100, saturate = 100 } = {}) {
  const clamp = (v) => Math.min(200, Math.max(0, Number.isFinite(Number(v)) ? Number(v) : 100));
  const parts = [
    `brightness(${clamp(brightness) / 100})`,
    `contrast(${clamp(contrast) / 100})`,
    `saturate(${clamp(saturate) / 100})`
  ];
  const presetFilter = IMAGE_FILTER_PRESETS[preset] || '';
  if (presetFilter) parts.push(presetFilter);
  return parts.join(' ');
}

export function rotatedDimensions(width, height, rotation = 0) {
  const quarter = ((Math.round(Number(rotation) / 90) % 4) + 4) % 4;
  return quarter % 2 === 1 ? { width: height, height: width } : { width, height };
}

export function clampCropRect(rect) {
  const num = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
  let w = Math.min(1, Math.max(0.05, num(rect?.w, 1)));
  let h = Math.min(1, Math.max(0.05, num(rect?.h, 1)));
  const x = Math.min(1 - w, Math.max(0, num(rect?.x, 0)));
  const y = Math.min(1 - h, Math.max(0, num(rect?.y, 0)));
  return { x, y, w, h };
}

// Largest centered crop of the given aspect ratio (w/h) inside the image.
export function cropRectForRatio(imageWidth, imageHeight, ratio) {
  if (!imageWidth || !imageHeight || !ratio || ratio <= 0) return { x: 0, y: 0, w: 1, h: 1 };
  const imageRatio = imageWidth / imageHeight;
  if (imageRatio > ratio) {
    const w = ratio / imageRatio;
    return { x: (1 - w) / 2, y: 0, w, h: 1 };
  }
  const h = imageRatio / ratio;
  return { x: 0, y: (1 - h) / 2, w: 1, h };
}

export function postPageMeta(post, origin = SITE_ORIGIN) {
  const authorName = post?.author?.displayName || post?.author?.username || 'مدونة 3bot';
  const kind = { text: 'منشور', image: 'صورة', video: 'فيديو', poll: 'استطلاع رأي' }[post?.type] || 'منشور';
  const excerpt = String(post?.content || '').replace(/\s+/g, ' ').trim();
  const titleText = excerpt ? [...excerpt].slice(0, 70).join('') : `${kind} من ${authorName}`;
  const description = excerpt
    ? [...excerpt].slice(0, 200).join('')
    : `${kind} من ${authorName} في مدونة 3bot.`;
  return {
    title: `${titleText} — مدونة 3bot`,
    description,
    url: `${origin}${postPath(post?.id) || '/'}`,
    image: absoluteMediaUrl(
      (Array.isArray(post?.media) ? post.media.find((item) => item?.type === 'image' && item?.url)?.url : null)
      || (post?.type === 'image' && post?.mediaUrl ? post.mediaUrl : null), origin)
      || `${origin}/icons/icon-512.png`,
    type: post?.type === 'video' ? 'video.other' : 'article'
  };
}

export function injectPostMeta(html, meta) {
  const set = (pattern, value) => { html = html.replace(pattern, value); };
  set(/<title>[^<]*<\/title>/, `<title>${escapeXml(meta.title)}</title>`);
  set(/(<meta name="description" content=")[^"]*(")/, `$1${escapeXml(meta.description)}$2`);
  set(/(<link rel="canonical" href=")[^"]*(")/, `$1${escapeXml(meta.url)}$2`);
  set(/(<meta property="og:type" content=")[^"]*(")/, `$1${escapeXml(meta.type)}$2`);
  set(/(<meta property="og:title" content=")[^"]*(")/, `$1${escapeXml(meta.title)}$2`);
  set(/(<meta property="og:description" content=")[^"]*(")/, `$1${escapeXml(meta.description)}$2`);
  set(/(<meta property="og:url" content=")[^"]*(")/, `$1${escapeXml(meta.url)}$2`);
  set(/(<meta property="og:image" content=")[^"]*(")/, `$1${escapeXml(meta.image)}$2`);
  set(/(<meta name="twitter:card" content=")[^"]*(")/, `$1summary_large_image$2`);
  set(/(<meta name="twitter:title" content=")[^"]*(")/, `$1${escapeXml(meta.title)}$2`);
  set(/(<meta name="twitter:description" content=")[^"]*(")/, `$1${escapeXml(meta.description)}$2`);
  set(/(<meta name="twitter:image" content=")[^"]*(")/, `$1${escapeXml(meta.image)}$2`);
  return html;
}

export function baseSitemapEntries() {
  return [{ path: '/' }, { path: '/privacy.html' }];
}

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
  'ADMIN_TOTP_SECRET',
  'R2_ACCOUNT_ID',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_BUCKET',
  'R2_PUBLIC_URL'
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

async function initializeSchema(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS users (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    username VARCHAR(30) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    display_name VARCHAR(60) NOT NULL,
    bio VARCHAR(300) NULL,
    avatar_url VARCHAR(512) NULL,
    avatar_public_id VARCHAR(255) NULL,
    password_hash VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    recovery_code_hash VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
    session_version INT UNSIGNED NOT NULL DEFAULT 0,
    is_protected TINYINT(1) NOT NULL DEFAULT 0,
    is_banned TINYINT(1) NOT NULL DEFAULT 0,
    banned_at TIMESTAMP NULL DEFAULT NULL,
    ban_reason VARCHAR(300) NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_users_username (username)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await db.query(`CREATE TABLE IF NOT EXISTS posts (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    author_id BIGINT UNSIGNED NULL,
    parent_post_id BIGINT UNSIGNED NULL,
    quoted_post_id BIGINT UNSIGNED NULL,
    reply_policy ENUM('everyone','following','followers','none') NOT NULL DEFAULT 'everyone',
    post_type ENUM('text','image','video','poll') NOT NULL,
    content MEDIUMTEXT NOT NULL,
    media_url VARCHAR(512) NULL,
    is_hidden TINYINT(1) NOT NULL DEFAULT 0,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_posts_created_at (created_at),
    INDEX idx_posts_author_created (author_id, created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await db.query(`CREATE TABLE IF NOT EXISTS poll_options (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    post_id BIGINT UNSIGNED NOT NULL,
    option_label VARCHAR(100) NOT NULL,
    votes_count INT UNSIGNED NOT NULL DEFAULT 0,
    INDEX idx_poll_options_post (post_id),
    CONSTRAINT fk_poll_options_post FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await db.query(`CREATE TABLE IF NOT EXISTS poll_votes (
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
  await db.query(`CREATE TABLE IF NOT EXISTS media_uploads (
    public_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL PRIMARY KEY,
    owner_key VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    resource_type ENUM('image','video') NOT NULL,
    status ENUM('pending','attached') NOT NULL DEFAULT 'pending',
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    attached_at TIMESTAMP NULL DEFAULT NULL,
    INDEX idx_media_uploads_owner_status (owner_key, status),
    INDEX idx_media_uploads_status_created (status, created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  // Multi-media: ordered attachments per post. Additive; legacy posts keep
  // only posts.media_url and are synthesized as a one-item list at read
  // time. FK cascade removes rows with the post; remote assets are
  // released by the delete paths under the shared-asset rule.
  await db.query(`CREATE TABLE IF NOT EXISTS post_media (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    post_id BIGINT UNSIGNED NOT NULL,
    position TINYINT UNSIGNED NOT NULL,
    media_type ENUM('image','video') NOT NULL,
    media_url VARCHAR(512) NOT NULL,
    media_public_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_post_media_position (post_id, position),
    INDEX idx_post_media_public_id (media_public_id),
    CONSTRAINT fk_post_media_post FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await db.query(`CREATE TABLE IF NOT EXISTS rate_limits (
    rate_key VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
    window_start BIGINT NOT NULL,
    hit_count INT UNSIGNED NOT NULL DEFAULT 0,
    INDEX idx_rate_limits_window (window_start)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await db.query(`CREATE TABLE IF NOT EXISTS post_reports (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    post_id BIGINT UNSIGNED NOT NULL,
    reporter_user_id BIGINT UNSIGNED NULL,
    reporter_key VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    reason VARCHAR(500) NULL,
    status ENUM('open','resolved','dismissed') NOT NULL DEFAULT 'open',
    open_flag TINYINT(1) NULL DEFAULT 1,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    resolved_at TIMESTAMP NULL DEFAULT NULL,
    UNIQUE KEY uq_report_open (post_id, reporter_key, open_flag),
    INDEX idx_reports_status_created (status, created_at),
    INDEX idx_reports_post (post_id),
    CONSTRAINT fk_reports_post FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await db.query(`CREATE TABLE IF NOT EXISTS audit_log (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    actor VARCHAR(64) NOT NULL,
    action VARCHAR(64) NOT NULL,
    target_type VARCHAR(32) NULL,
    target_id VARCHAR(64) NULL,
    reason VARCHAR(300) NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_audit_created (created_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  // Social interactions. Foreign keys cascade so deleting a post or an
  // account removes its likes/reposts/follows with it. quoted_post_id has
  // deliberately no FK: a quote survives its original as an unavailable
  // placeholder instead of being deleted or silently unlinked.
  await db.query(`CREATE TABLE IF NOT EXISTS post_likes (
    post_id BIGINT UNSIGNED NOT NULL,
    user_id BIGINT UNSIGNED NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (post_id, user_id),
    INDEX idx_post_likes_user (user_id, created_at),
    CONSTRAINT fk_post_likes_post FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE,
    CONSTRAINT fk_post_likes_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await db.query(`CREATE TABLE IF NOT EXISTS post_reposts (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    post_id BIGINT UNSIGNED NOT NULL,
    user_id BIGINT UNSIGNED NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_post_reposts_user_post (user_id, post_id),
    INDEX idx_post_reposts_post (post_id),
    INDEX idx_post_reposts_user_created (user_id, created_at, id),
    INDEX idx_post_reposts_created (created_at, id),
    CONSTRAINT fk_post_reposts_post FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE,
    CONSTRAINT fk_post_reposts_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await db.query(`CREATE TABLE IF NOT EXISTS follows (
    follower_id BIGINT UNSIGNED NOT NULL,
    following_id BIGINT UNSIGNED NOT NULL,
    status ENUM('pending','approved') NOT NULL DEFAULT 'approved',
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (follower_id, following_id),
    INDEX idx_follows_following_status (following_id, status, created_at),
    INDEX idx_follows_follower_status (follower_id, status, created_at),
    CONSTRAINT fk_follows_follower FOREIGN KEY (follower_id) REFERENCES users(id) ON DELETE CASCADE,
    CONSTRAINT fk_follows_following FOREIGN KEY (following_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  // Mute/block/bookmarks/account reports. All additive; foreign keys
  // cascade with accounts/posts, and deleting a bookmark folder only
  // unfiles its bookmarks (ON DELETE SET NULL), never deletes them.
  await db.query(`CREATE TABLE IF NOT EXISTS user_mutes (
    muter_id BIGINT UNSIGNED NOT NULL,
    muted_id BIGINT UNSIGNED NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (muter_id, muted_id),
    INDEX idx_user_mutes_muted (muted_id),
    CONSTRAINT fk_user_mutes_muter FOREIGN KEY (muter_id) REFERENCES users(id) ON DELETE CASCADE,
    CONSTRAINT fk_user_mutes_muted FOREIGN KEY (muted_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await db.query(`CREATE TABLE IF NOT EXISTS user_blocks (
    blocker_id BIGINT UNSIGNED NOT NULL,
    blocked_id BIGINT UNSIGNED NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (blocker_id, blocked_id),
    INDEX idx_user_blocks_blocked (blocked_id),
    CONSTRAINT fk_user_blocks_blocker FOREIGN KEY (blocker_id) REFERENCES users(id) ON DELETE CASCADE,
    CONSTRAINT fk_user_blocks_blocked FOREIGN KEY (blocked_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await db.query(`CREATE TABLE IF NOT EXISTS account_reports (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    reported_user_id BIGINT UNSIGNED NOT NULL,
    reporter_user_id BIGINT UNSIGNED NOT NULL,
    reporter_key VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    reason VARCHAR(500) NULL,
    status ENUM('open','resolved','dismissed') NOT NULL DEFAULT 'open',
    open_flag TINYINT(1) NULL DEFAULT 1,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    resolved_at TIMESTAMP NULL DEFAULT NULL,
    UNIQUE KEY uq_account_report_open (reported_user_id, reporter_key, open_flag),
    INDEX idx_account_reports_status_created (status, created_at),
    CONSTRAINT fk_account_reports_reported FOREIGN KEY (reported_user_id) REFERENCES users(id) ON DELETE CASCADE,
    CONSTRAINT fk_account_reports_reporter FOREIGN KEY (reporter_user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await db.query(`CREATE TABLE IF NOT EXISTS bookmark_folders (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    user_id BIGINT UNSIGNED NOT NULL,
    name VARCHAR(60) NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_bookmark_folders_user_name (user_id, name),
    CONSTRAINT fk_bookmark_folders_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await db.query(`CREATE TABLE IF NOT EXISTS post_bookmarks (
    user_id BIGINT UNSIGNED NOT NULL,
    post_id BIGINT UNSIGNED NOT NULL,
    folder_id BIGINT UNSIGNED NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, post_id),
    INDEX idx_post_bookmarks_user_created (user_id, created_at, post_id),
    INDEX idx_post_bookmarks_folder (folder_id),
    CONSTRAINT fk_post_bookmarks_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    CONSTRAINT fk_post_bookmarks_post FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE,
    CONSTRAINT fk_post_bookmarks_folder FOREIGN KEY (folder_id) REFERENCES bookmark_folders(id) ON DELETE SET NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  // Hashtags/search/notifications. Additive only; tags are extracted at
  // creation time (no retroactive backfill of older posts) and
  // notifications only ever record actions after this batch. Foreign
  // keys cascade, so deleting a post or an account cleans its tag links
  // and notifications. actor_id is nullable for blog (admin) actions.
  await db.query(`CREATE TABLE IF NOT EXISTS hashtags (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    tag VARCHAR(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_hashtags_tag (tag)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await db.query(`CREATE TABLE IF NOT EXISTS post_hashtags (
    post_id BIGINT UNSIGNED NOT NULL,
    hashtag_id BIGINT UNSIGNED NOT NULL,
    PRIMARY KEY (post_id, hashtag_id),
    INDEX idx_post_hashtags_tag_post (hashtag_id, post_id),
    CONSTRAINT fk_post_hashtags_post FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE,
    CONSTRAINT fk_post_hashtags_tag FOREIGN KEY (hashtag_id) REFERENCES hashtags(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await db.query(`CREATE TABLE IF NOT EXISTS notifications (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    recipient_id BIGINT UNSIGNED NOT NULL,
    actor_id BIGINT UNSIGNED NULL,
    type ENUM('like','reply','repost','quote','follow','follow_request','follow_approved','mention','direct_message') NOT NULL,
    post_id BIGINT UNSIGNED NULL,
    read_at TIMESTAMP NULL DEFAULT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_notifications_recipient_created (recipient_id, created_at, id),
    INDEX idx_notifications_recipient_unread (recipient_id, read_at),
    INDEX idx_notifications_actor (actor_id),
    INDEX idx_notifications_post (post_id),
    CONSTRAINT fk_notifications_recipient FOREIGN KEY (recipient_id) REFERENCES users(id) ON DELETE CASCADE,
    CONSTRAINT fk_notifications_actor FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE CASCADE,
    CONSTRAINT fk_notifications_post FOREIGN KEY (post_id) REFERENCES posts(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  // Direct messages + communities. Additive only. A conversation is the
  // pair of users on direct_messages (no separate table); deleting either
  // account cascades its messages. posts.community_id is added by
  // ensureCommunityIdColumn without a foreign key (TiDB-safe on existing
  // tables); membership/ownership cleanup is enforced in the routes, and
  // deleting a community deletes its posts first.
  await db.query(`CREATE TABLE IF NOT EXISTS direct_messages (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    sender_id BIGINT UNSIGNED NOT NULL,
    recipient_id BIGINT UNSIGNED NOT NULL,
    content MEDIUMTEXT NOT NULL,
    media_type ENUM('image','video') NULL,
    media_url VARCHAR(512) NULL,
    media_public_id VARCHAR(255) NULL,
    read_at TIMESTAMP NULL DEFAULT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_dm_sender_created (sender_id, created_at, id),
    INDEX idx_dm_recipient_unread (recipient_id, read_at, sender_id),
    INDEX idx_dm_pair (sender_id, recipient_id, id),
    CONSTRAINT fk_dm_sender FOREIGN KEY (sender_id) REFERENCES users(id) ON DELETE CASCADE,
    CONSTRAINT fk_dm_recipient FOREIGN KEY (recipient_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await db.query(`CREATE TABLE IF NOT EXISTS communities (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    slug VARCHAR(30) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    name VARCHAR(60) NOT NULL,
    description VARCHAR(500) NULL,
    visibility ENUM('public','private') NOT NULL DEFAULT 'public',
    owner_id BIGINT UNSIGNED NOT NULL,
    is_hidden TINYINT(1) NOT NULL DEFAULT 0,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_communities_slug (slug),
    INDEX idx_communities_owner (owner_id),
    INDEX idx_communities_visibility_created (visibility, is_hidden, created_at),
    CONSTRAINT fk_communities_owner FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await db.query(`CREATE TABLE IF NOT EXISTS community_members (
    community_id BIGINT UNSIGNED NOT NULL,
    user_id BIGINT UNSIGNED NOT NULL,
    role ENUM('owner','moderator','member') NOT NULL DEFAULT 'member',
    status ENUM('pending','approved','invited','banned') NOT NULL DEFAULT 'approved',
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (community_id, user_id),
    INDEX idx_community_members_user (user_id, status),
    INDEX idx_community_members_status (community_id, status, created_at),
    CONSTRAINT fk_community_members_community FOREIGN KEY (community_id) REFERENCES communities(id) ON DELETE CASCADE,
    CONSTRAINT fk_community_members_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await ensureCommunityIdColumn(db);
  await ensureReplyPolicyColumn(db);
  await ensureMediaPublicIdColumn(db);
  await ensureIsHiddenColumn(db);
  await ensureAuthorIdColumn(db);
  await ensureParentPostIdColumn(db);
  await ensureQuotedPostIdColumn(db);
  await ensureUserProfileColumns(db);
  await ensureContentColumnType(db);
  await ensurePostIndexes(db);
}

async function ensureCommunityIdColumn(db) {
  const [rows] = await db.query(
    `SELECT COUNT(*) AS count
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'posts'
       AND COLUMN_NAME = 'community_id'`
  );
  if (Number(rows[0]?.count || 0) === 0) {
    await db.query('ALTER TABLE posts ADD COLUMN community_id BIGINT UNSIGNED NULL');
  }
  const [indexRows] = await db.query(
    `SELECT COUNT(*) AS count
     FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'posts'
       AND INDEX_NAME = 'idx_posts_community_created'`
  );
  if (Number(indexRows[0]?.count || 0) === 0) {
    await db.query('ALTER TABLE posts ADD INDEX idx_posts_community_created (community_id, created_at, id)');
  }
}

async function ensureReplyPolicyColumn(db) {
  const [rows] = await db.query(
    `SELECT COUNT(*) AS count
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'posts'
       AND COLUMN_NAME = 'reply_policy'`
  );
  if (Number(rows[0]?.count || 0) === 0) {
    await db.query("ALTER TABLE posts ADD COLUMN reply_policy ENUM('everyone','following','followers','none') NOT NULL DEFAULT 'everyone'");
  }
}

async function ensureParentPostIdColumn(db) {
  const [rows] = await db.query(
    `SELECT COUNT(*) AS count
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'posts'
       AND COLUMN_NAME = 'parent_post_id'`
  );
  if (Number(rows[0]?.count || 0) === 0) {
    await db.query('ALTER TABLE posts ADD COLUMN parent_post_id BIGINT UNSIGNED NULL');
  }
}

async function ensureQuotedPostIdColumn(db) {
  const [rows] = await db.query(
    `SELECT COUNT(*) AS count
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'posts'
       AND COLUMN_NAME = 'quoted_post_id'`
  );
  if (Number(rows[0]?.count || 0) === 0) {
    await db.query('ALTER TABLE posts ADD COLUMN quoted_post_id BIGINT UNSIGNED NULL');
  }
}

async function ensurePostIndexes(db) {
  const indexes = [
    ['idx_posts_visible_created', '(is_hidden, created_at, id)'],
    ['idx_posts_author_created_id', '(author_id, created_at, id)'],
    ['idx_posts_parent_created_id', '(parent_post_id, created_at, id)'],
    ['idx_posts_quoted', '(quoted_post_id)']
  ];
  for (const [name, columns] of indexes) {
    const [rows] = await db.query(
      `SELECT COUNT(*) AS count
       FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'posts'
         AND INDEX_NAME = ?`,
      [name]
    );
    if (Number(rows[0]?.count || 0) === 0) {
      await db.query(`ALTER TABLE posts ADD INDEX ${name} ${columns}`);
    }
  }
}

async function ensureMediaPublicIdColumn(db) {
  const [rows] = await db.query(
    `SELECT COUNT(*) AS count
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'posts'
       AND COLUMN_NAME = 'media_public_id'`
  );
  if (Number(rows[0]?.count || 0) === 0) {
    await db.query('ALTER TABLE posts ADD COLUMN media_public_id VARCHAR(255) NULL');
  }
}

async function ensureIsHiddenColumn(db) {
  const [rows] = await db.query(
    `SELECT COUNT(*) AS count
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'posts'
       AND COLUMN_NAME = 'is_hidden'`
  );
  if (Number(rows[0]?.count || 0) === 0) {
    await db.query('ALTER TABLE posts ADD COLUMN is_hidden TINYINT(1) NOT NULL DEFAULT 0');
  }
}

async function ensureAuthorIdColumn(db) {
  const [rows] = await db.query(
    `SELECT COUNT(*) AS count
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'posts'
       AND COLUMN_NAME = 'author_id'`
  );
  if (Number(rows[0]?.count || 0) === 0) {
    // Separate statements: TiDB rejects multi-clause ALTER TABLE here.
    await db.query('ALTER TABLE posts ADD COLUMN author_id BIGINT UNSIGNED NULL');
  }
  const [indexRows] = await db.query(
    `SELECT COUNT(*) AS count
     FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'posts'
       AND INDEX_NAME = 'idx_posts_author_created'`
  );
  if (Number(indexRows[0]?.count || 0) === 0) {
    await db.query('ALTER TABLE posts ADD INDEX idx_posts_author_created (author_id, created_at)');
  }
}

async function ensureUserProfileColumns(db) {
  const columns = [
    ['bio', 'VARCHAR(300) NULL'],
    ['avatar_url', 'VARCHAR(512) NULL'],
    ['avatar_public_id', 'VARCHAR(255) NULL'],
    ['recovery_code_hash', 'VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL'],
    ['session_version', 'INT UNSIGNED NOT NULL DEFAULT 0'],
    ['is_protected', 'TINYINT(1) NOT NULL DEFAULT 0'],
    ['is_banned', 'TINYINT(1) NOT NULL DEFAULT 0'],
    ['banned_at', 'TIMESTAMP NULL DEFAULT NULL'],
    ['ban_reason', 'VARCHAR(300) NULL']
  ];
  for (const [name, definition] of columns) {
    const [rows] = await db.query(
      `SELECT COUNT(*) AS count
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'users'
         AND COLUMN_NAME = ?`,
      [name]
    );
    if (Number(rows[0]?.count || 0) === 0) {
      await db.query(`ALTER TABLE users ADD COLUMN ${name} ${definition}`);
    }
  }
}

async function ensureContentColumnType(db) {
  const [rows] = await db.query(
    `SELECT DATA_TYPE AS dataType
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND TABLE_NAME = 'posts'
       AND COLUMN_NAME = 'content'`
  );
  const dataType = String(rows[0]?.dataType || rows[0]?.DATA_TYPE || '').toLowerCase();
  if (dataType === 'mediumtext' || dataType === 'longtext') return;
  await db.query(
    'ALTER TABLE posts MODIFY COLUMN content MEDIUMTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL'
  );
}

let schemaPromise = null;
// Single-flight inside the process plus a MySQL advisory lock across
// serverless instances, so concurrent cold starts cannot race the
// check-then-ALTER migrations. Failure stays closed: callers surface the
// existing Arabic 503 and the next request retries.
async function initializeSchemaWithLock() {
  const connection = await pool.getConnection();
  try {
    const [[lockRow]] = await connection.query("SELECT GET_LOCK('3bot_blog_schema', 15) AS locked");
    if (Number(lockRow?.locked) !== 1) throw new Error('schema_lock_unavailable');
    try {
      await initializeSchema(connection);
    } finally {
      await connection.query("SELECT RELEASE_LOCK('3bot_blog_schema')").catch(() => {});
    }
  } finally {
    connection.release();
  }
}

export async function ensureSchema() {
  if (!pool) throw new Error('database_configuration_missing');
  if (!schemaPromise) schemaPromise = initializeSchemaWithLock();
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


// --- Cloudflare R2 media storage (optional; Cloudinary remains fallback) ---
// When the four R2_* credential variables are set, R2 is the default upload
// provider. R2_PUBLIC_URL is optional legacy configuration: display goes
// through the media gateway with short-lived signed GETs, so the bucket's
// public read access can (and should) be switched off in Cloudflare and
// R2_PUBLIC_URL removed without breaking uploads or display. Legacy
// Cloudinary assets keep working for display, verification of any
// still-pending upload, and deletion. R2 object ids are stored in the same
// media_uploads/posts/users columns with an "r2:" prefix, and new R2 rows
// store the canonical "r2://<key>" form instead of a public URL.

export const R2_ENV_VARS = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET', 'R2_PUBLIC_URL'];
export const R2_REQUIRED_ENV_VARS = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET'];

export function isR2Configured(env = process.env) {
  return R2_REQUIRED_ENV_VARS.every((name) => String(env?.[name] || '').trim());
}

export function mediaProvider(env = process.env) {
  if (isR2Configured(env)) return 'r2';
  if (env?.CLOUDINARY_CLOUD_NAME && env?.CLOUDINARY_API_KEY && env?.CLOUDINARY_API_SECRET) return 'cloudinary';
  return null;
}

export const R2_CONTENT_TYPES = {
  image: { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' },
  video: { 'video/mp4': 'mp4', 'video/webm': 'webm' }
};

export function r2ExtensionFor(contentType, resourceType) {
  return R2_CONTENT_TYPES[resourceType]?.[String(contentType || '').toLowerCase()] || null;
}

export function r2ObjectKey(ownerKey, resourceType, contentType, uuid = crypto.randomUUID()) {
  const ext = r2ExtensionFor(contentType, resourceType);
  if (!ext || !ownerKey) return null;
  const owner = String(ownerKey).replace(':', '-').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!owner) return null;
  return `posts/${owner}/${uuid}.${ext}`;
}

export function r2PublicUrl(key, env = process.env) {
  const base = String(env?.R2_PUBLIC_URL || '').replace(/\/+$/, '');
  if (!base || !key) return null;
  return `${base}/${key.split('/').map(encodeURIComponent).join('/')}`;
}

export function r2StoredUrl(key) {
  return key ? `r2://${key}` : null;
}

export function isOwnedR2Asset(url, publicId, expectedType, env = process.env) {
  if (!isR2Configured(env) || !url || !String(publicId || '').startsWith('r2:')) return false;
  const key = String(publicId).slice(3);
  const pattern = expectedType === 'video'
    ? /^posts\/[a-zA-Z0-9_-]+\/[0-9a-f-]{36}\.(mp4|webm)$/i
    : /^posts\/[a-zA-Z0-9_-]+\/[0-9a-f-]{36}\.(jpg|png|webp|gif)$/i;
  if (!pattern.test(key)) return false;
  return String(url) === r2StoredUrl(key) || String(url) === r2PublicUrl(key, env);
}

// Object key behind any stored R2 form: canonical r2://, the configured
// public base, or an r2.dev public-read host. Null for anything else, so
// the gateway never signs a GET for a foreign object.
export function r2KeyFromStoredUrl(storedUrl, env = process.env) {
  const value = String(storedUrl || '');
  const keyPattern = /^posts\/[a-zA-Z0-9_-]+\/[0-9a-f-]{36}\.(jpg|png|webp|gif|mp4|webm)$/i;
  if (value.startsWith('r2://')) {
    const key = value.slice('r2://'.length);
    return keyPattern.test(key) ? key : null;
  }
  let parsed;
  try { parsed = new URL(value); } catch { return null; }
  if (parsed.protocol !== 'https:') return null;
  const publicBase = String(env?.R2_PUBLIC_URL || '').replace(/\/+$/, '');
  let key = null;
  if (publicBase && value.startsWith(`${publicBase}/`)) {
    key = value.slice(publicBase.length + 1);
  } else if (parsed.hostname.endsWith('.r2.dev')) {
    key = parsed.pathname.replace(/^\//, '');
  } else {
    return null;
  }
  try { key = decodeURIComponent(key); } catch { return null; }
  return keyPattern.test(key) ? key : null;
}

function sha256Hex(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function hmac(key, value) { return crypto.createHmac('sha256', key).update(value).digest(); }

function r2SigningKey(secret, dateStamp) {
  let key = hmac(`AWS4${secret}`, dateStamp);
  key = hmac(key, 'auto');
  key = hmac(key, 's3');
  return hmac(key, 'aws4_request');
}

function encodeR2Path(bucket, key) {
  return `/${[bucket, ...key.split('/')].map((part) => encodeURIComponent(part)).join('/')}`;
}

// Presigned PUT URL (SigV4, query-string auth) for direct browser upload.
// Only the host header is signed, as R2 guides recommend; the browser still
// sends Content-Type so it is stored, and the server verifies type and size
// with a signed HEAD before attaching the object to a post.
function r2PresignedUrl(method, { key, contentType = null, expiresSec = 600, now = new Date(), env = process.env }) {
  if (!isR2Configured(env) || !key || (method === 'PUT' && !contentType)) return null;
  const host = `${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/auto/s3/aws4_request`;
  const params = new URLSearchParams({
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${env.R2_ACCESS_KEY_ID}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expiresSec),
    'X-Amz-SignedHeaders': 'host'
  });
  const canonicalQuery = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  const canonicalRequest = [
    method, encodeR2Path(env.R2_BUCKET, key), canonicalQuery,
    `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'
  ].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signature = crypto.createHmac('sha256', r2SigningKey(env.R2_SECRET_ACCESS_KEY, dateStamp))
    .update(stringToSign).digest('hex');
  return `https://${host}${encodeR2Path(env.R2_BUCKET, key)}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

export function r2PresignedPutUrl(options) {
  return r2PresignedUrl('PUT', options);
}

// Short-lived signed GET issued by the media gateway only after the
// viewer's permission was checked; the link dies with its expiry even if
// it is copied elsewhere.
export function r2PresignedGetUrl({ key, expiresSec = 120, now = new Date(), env = process.env }) {
  return r2PresignedUrl('GET', { key, expiresSec, now, env });
}

// Signed HEAD/DELETE request headers (SigV4, Authorization header auth).
export function r2SignedRequest({ method, key, now = new Date(), env = process.env }) {
  if (!isR2Configured(env) || !key) return null;
  const host = `${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/auto/s3/aws4_request`;
  const canonicalRequest = [
    method, encodeR2Path(env.R2_BUCKET, key), '',
    `host:${host}\nx-amz-content-sha256:UNSIGNED-PAYLOAD\nx-amz-date:${amzDate}\n`,
    'host;x-amz-content-sha256;x-amz-date', 'UNSIGNED-PAYLOAD'
  ].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signature = crypto.createHmac('sha256', r2SigningKey(env.R2_SECRET_ACCESS_KEY, dateStamp))
    .update(stringToSign).digest('hex');
  return {
    url: `https://${host}${encodeR2Path(env.R2_BUCKET, key)}`,
    headers: {
      Authorization: `AWS4-HMAC-SHA256 Credential=${env.R2_ACCESS_KEY_ID}/${scope}, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${signature}`,
      'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
      'x-amz-date': amzDate
    }
  };
}

export function evaluateR2Head(head, expectedType, maxBytes = maxMediaBytes, allocatedKey = null) {
  if (!head || typeof head !== 'object') return { ok: false, reason: 'missing' };
  const raw = head.contentLength;
  if (!(typeof raw === 'number' || (typeof raw === 'string' && /^\d+$/.test(raw)))) {
    return { ok: false, reason: 'missing' };
  }
  const bytes = Number(raw);
  if (!Number.isSafeInteger(bytes) || bytes <= 0) return { ok: false, reason: 'missing' };
  const extension = r2ExtensionFor(head.contentType, expectedType);
  if (!extension || (allocatedKey && !String(allocatedKey).toLowerCase().endsWith(`.${extension}`))) {
    return { ok: false, reason: 'format' };
  }
  if (bytes > maxBytes) return { ok: false, reason: 'too_large' };
  return { ok: true, reason: null };
}

function isOwnedMediaAsset(url, publicId, expectedType) {
  return isOwnedCloudinaryAsset(url, publicId, expectedType)
    || isOwnedR2Asset(url, publicId, expectedType);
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

// Display-name impersonation guard. Normalization strips Arabic diacritics and
// tatweel, unifies common letter variants, and drops spaces/punctuation so
// lookalikes such as «مدونة 3bot!» or «الإدارة» cannot slip through.
export function normalizeDisplayName(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[إأآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

const RESERVED_DISPLAY_NAMES = new Set([
  '3bot', '3botblog', 'blog3bot', 'مدونه3bot', 'مدونه', 'المدونه',
  'admin', 'administrator', 'الاداره', 'اداره', 'الادمن', 'ادمن',
  'المشرف', 'مشرف', 'المشرفالعام', 'صاحبالمدونه', 'مالكالمدونه',
  'فريق3bot', 'فريقالمدونه', 'الدعم', 'دعم', 'support', 'official',
  'الحسابالرسمي', 'رسمي', 'النظام', 'system', 'root'
].map(normalizeDisplayName));

export function isReservedDisplayName(value) {
  const normalized = normalizeDisplayName(value);
  if (!normalized) return false;
  if (RESERVED_DISPLAY_NAMES.has(normalized)) return true;
  // The blog's own brand embedded anywhere reads as impersonation.
  return normalized.includes('مدونه3bot') || normalized.includes('3botblog');
}

export function isBannedUserRow(row) {
  return Boolean(row && Number(row.isBanned ?? row.is_banned ?? 0) === 1);
}

// Reporter identity for duplicate-report prevention. Only a hash is stored.
export function reporterKeyFor({ userId = null, voterId = null } = {}) {
  const raw = userId ? `user:${userId}` : (voterId ? `voter:${voterId}` : null);
  if (!raw) return null;
  return crypto.createHash('sha256').update(`post-report:${raw}`).digest('hex');
}

export function validateReportReason(value) {
  const reason = String(value ?? '').trim().replace(/\s+/g, ' ');
  if ([...reason].length > 500) return null;
  return reason || null;
}

export const ACCOUNT_DELETE_CONFIRMATION = 'حذف حسابي';

export function isAccountDeleteConfirmed(value) {
  return String(value || '').trim() === ACCOUNT_DELETE_CONFIRMATION;
}

// Audit entries never carry secrets or post bodies; reasons are clipped.
export function buildAuditEntry({ actor, action, targetType, targetId, reason = null }) {
  const clip = (value, max) => String(value ?? '').trim().slice(0, max) || null;
  return {
    actor: clip(actor, 64) || 'admin',
    action: clip(action, 64),
    targetType: clip(targetType, 32),
    targetId: clip(targetId, 64),
    reason: clip(reason, 300)
  };
}

function isoOrNull(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.valueOf()) ? null : date.toISOString();
}

// Shape of the self-service data export. Password/recovery hashes and other
// users' data are deliberately excluded.
export function buildAccountExport({ user, posts = [], votes = [], social = {}, exportedAt = new Date() }) {
  const shapePost = (post) => ({
    id: String(post.id),
    parentPostId: (post.parentPostId ?? post.parent_post_id) != null
      ? String(post.parentPostId ?? post.parent_post_id)
      : null,
    quotedPostId: (post.quotedPostId ?? post.quoted_post_id) != null
      ? String(post.quotedPostId ?? post.quoted_post_id)
      : null,
    type: post.type ?? post.post_type,
    content: post.content,
    mediaUrl: absoluteMediaUrl(post.mediaUrl ?? post.media_url ?? null),
    media: Array.isArray(post.media) && post.media.length
      ? post.media.map((item, index) => ({
          type: item.type, url: absoluteMediaUrl(item.url), position: Number(item.position ?? index)
        }))
      : ((post.mediaUrl ?? post.media_url)
        ? [{ type: post.type ?? post.post_type, url: absoluteMediaUrl(post.mediaUrl ?? post.media_url), position: 0 }]
        : []),
    isHidden: Boolean(Number(post.isHidden ?? post.is_hidden ?? 0)),
    replyPolicy: validateReplyPolicy(post.replyPolicy ?? post.reply_policy) || 'everyone',
    community: post.community
      ? { slug: post.community.slug, name: post.community.name, visibility: post.community.visibility }
      : ((post.communityId ?? post.community_id) != null
        ? { id: String(post.communityId ?? post.community_id) }
        : null),
    hashtags: Array.isArray(post.hashtags) ? post.hashtags : [],
    createdAt: isoOrNull(post.createdAt ?? post.created_at),
    options: (post.options || []).map((option) => ({
      id: String(option.id),
      label: option.label ?? option.option_label,
      votes: Number(option.votes ?? option.votes_count ?? 0)
    }))
  });
  return {
    exportedAt: isoOrNull(exportedAt),
    account: {
      id: String(user.id),
      username: user.username,
      displayName: user.displayName ?? user.display_name,
      bio: user.bio || '',
      avatarUrl: absoluteMediaUrl(user.avatarUrl ?? user.avatar_url ?? null),
      isProtected: Boolean(Number(user.isProtected ?? user.is_protected ?? 0)),
      createdAt: isoOrNull(user.createdAt ?? user.created_at)
    },
    posts: posts.filter((post) => !isReplyPost(post)).map(shapePost),
    replies: posts.filter((post) => isReplyPost(post)).map(shapePost),
    votesCast: votes.map((vote) => ({
      postId: String(vote.postId ?? vote.post_id),
      optionId: String(vote.optionId ?? vote.option_id),
      createdAt: isoOrNull(vote.createdAt ?? vote.created_at)
    })),
    likes: (social.likes || []).map((row) => ({
      postId: String(row.postId ?? row.post_id),
      createdAt: isoOrNull(row.createdAt ?? row.created_at)
    })),
    reposts: (social.reposts || []).map((row) => ({
      postId: String(row.postId ?? row.post_id),
      createdAt: isoOrNull(row.createdAt ?? row.created_at)
    })),
    following: (social.following || []).map((row) => ({
      username: row.username,
      status: row.status,
      createdAt: isoOrNull(row.createdAt ?? row.created_at)
    })),
    followers: (social.followers || []).map((row) => ({
      username: row.username,
      status: row.status,
      createdAt: isoOrNull(row.createdAt ?? row.created_at)
    })),
    muted: (social.muted || []).map((row) => ({
      username: row.username,
      createdAt: isoOrNull(row.createdAt ?? row.created_at)
    })),
    blocked: (social.blocked || []).map((row) => ({
      username: row.username,
      createdAt: isoOrNull(row.createdAt ?? row.created_at)
    })),
    bookmarkFolders: (social.bookmarkFolders || []).map((row) => ({
      id: String(row.id),
      name: row.name,
      createdAt: isoOrNull(row.createdAt ?? row.created_at)
    })),
    bookmarks: (social.bookmarks || []).map((row) => ({
      postId: String(row.postId ?? row.post_id),
      folderId: (row.folderId ?? row.folder_id) != null ? String(row.folderId ?? row.folder_id) : null,
      createdAt: isoOrNull(row.createdAt ?? row.created_at)
    })),
    directMessages: (social.directMessages || []).map((row) => ({
      id: String(row.id),
      direction: row.direction,
      otherUsername: row.otherUsername ?? row.other_username ?? null,
      content: row.content,
      mediaType: row.mediaType ?? row.media_type ?? null,
      mediaUrl: absoluteMediaUrl(row.mediaUrl ?? row.media_url ?? null),
      readAt: isoOrNull(row.readAt ?? row.read_at),
      createdAt: isoOrNull(row.createdAt ?? row.created_at)
    })),
    communities: (social.communities || []).map((row) => ({
      slug: row.slug,
      name: row.name,
      visibility: row.visibility,
      role: row.role,
      status: row.status,
      createdAt: isoOrNull(row.createdAt ?? row.created_at)
    })),
    notifications: (social.notifications || []).map((row) => ({
      id: String(row.id),
      type: row.type,
      actorUsername: row.actorUsername ?? row.actor_username ?? null,
      postId: (row.postId ?? row.post_id) != null ? String(row.postId ?? row.post_id) : null,
      readAt: isoOrNull(row.readAt ?? row.read_at),
      createdAt: isoOrNull(row.createdAt ?? row.created_at)
    }))
  };
}

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = await scryptAsync(String(password), salt, 64);
  return `scrypt$${salt.toString('base64url')}$${Buffer.from(derived).toString('base64url')}`;
}

export async function verifyPassword(password, stored) {
  if (typeof password !== 'string' || !password || password.length > 128) return false;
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
    ...avatarGatewayUrls(row.avatarUrl ?? row.avatar_url ?? null),
    isProtected: Boolean(Number(row.isProtected ?? row.is_protected ?? 0)),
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

export function shouldSecureCookie(req, env = process.env) {
  // Express req.secure honors the configured trust proxy policy; do not read
  // an untrusted forwarding header directly. Production cookies are always Secure.
  return isProductionEnv(env) || Boolean(req.secure);
}

function cookieOptions(req, token, maxAgeSec, cookieName = SESSION_COOKIE) {
  const parts = [
    `${cookieName}=${token}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Strict',
    `Max-Age=${maxAgeSec}`
  ];
  if (shouldSecureCookie(req)) parts.push('Secure');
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
    'SELECT id, username, display_name AS displayName, bio, avatar_url AS avatarUrl, is_protected AS isProtected, session_version AS sessionVersion, is_banned AS isBanned, created_at AS createdAt FROM users WHERE id = ?',
    [String(session.sub)]
  );
  if (!rows.length) return null;
  if (!isSessionVersionCurrent(session.sv, rows[0].sessionVersion)) return null;
  // Banning also bumps session_version; this is defence in depth so a banned
  // account can never act through a still-valid-looking token.
  if (isBannedUserRow(rows[0])) return null;
  return publicUser(rows[0]);
}

// Raw session row (including ban state) for routes that must distinguish a
// banned signed-in user from an anonymous visitor, e.g. voting.
async function loadSessionBanState(req) {
  const session = readUserSession(req);
  if (!session) return null;
  const [rows] = await pool.execute(
    'SELECT id, is_banned AS isBanned, session_version AS sessionVersion FROM users WHERE id = ?',
    [String(session.sub)]
  );
  if (!rows.length) return null;
  // Ban state is reported even when the token version is stale: banning bumps
  // session_version, so requiring a version match would hide the ban.
  return rows[0];
}

// Viewer identity for visibility decisions: the signed-in user (if any)
// plus the separate admin session.
async function loadViewer(req) {
  const user = isUserAuthEnabled() ? await loadCurrentUser(req).catch(() => null) : null;
  return { user, userId: user?.id || null, isAdmin: Boolean(readAdminSession(req)) };
}

// SQL fragment: rows whose author (userAlias) is public, is the viewer, or
// has approved the viewer as a follower. Null for the admin (sees all).
// Callers must append params in the order the fragment appears in the SQL.
function protectedVisibleSql(userAlias, viewer) {
  if (viewer?.isAdmin) return null;
  const viewerId = viewer?.userId || null;
  return {
    sql: `(COALESCE(${userAlias}.is_protected, 0) = 0 OR ${userAlias}.id = ?
      OR EXISTS (SELECT 1 FROM follows vf WHERE vf.follower_id = ? AND vf.following_id = ${userAlias}.id AND vf.status = 'approved'))`,
    params: [viewerId, viewerId]
  };
}

// SQL fragment hiding content by author relation: muted by the viewer
// (mute=true) and/or blocked in either direction (block=true). Null for
// the admin (sees all) and anonymous viewers (no relations). authorExpr
// is the author id expression, e.g. 'u.id' or 'rp.author_id'.
function relationHiddenSql(authorExpr, viewer, { mute = true, block = true } = {}) {
  if (viewer?.isAdmin || !viewer?.userId) return null;
  const viewerId = viewer.userId;
  const parts = [];
  const params = [];
  if (mute) {
    parts.push(`NOT EXISTS (SELECT 1 FROM user_mutes vm WHERE vm.muter_id = ? AND vm.muted_id = ${authorExpr})`);
    params.push(viewerId);
  }
  if (block) {
    parts.push(`NOT EXISTS (SELECT 1 FROM user_blocks vb WHERE (vb.blocker_id = ? AND vb.blocked_id = ${authorExpr}) OR (vb.blocker_id = ${authorExpr} AND vb.blocked_id = ?))`);
    params.push(viewerId, viewerId);
  }
  if (!parts.length) return null;
  return { sql: `(${authorExpr} IS NULL OR (${parts.join(' AND ')}))`, params };
}

async function relationState(viewerId, otherId) {
  if (!viewerId || !otherId || String(viewerId) === String(otherId)) {
    return { isMuted: false, blockedByViewer: false, blocksViewer: false };
  }
  const [[row]] = await pool.execute(
    `SELECT
       EXISTS (SELECT 1 FROM user_mutes WHERE muter_id = ? AND muted_id = ?) AS isMuted,
       EXISTS (SELECT 1 FROM user_blocks WHERE blocker_id = ? AND blocked_id = ?) AS blockedByViewer,
       EXISTS (SELECT 1 FROM user_blocks WHERE blocker_id = ? AND blocked_id = ?) AS blocksViewer`,
    [String(viewerId), String(otherId), String(viewerId), String(otherId), String(otherId), String(viewerId)]
  );
  return {
    isMuted: Boolean(Number(row?.isMuted || 0)),
    blockedByViewer: Boolean(Number(row?.blockedByViewer || 0)),
    blocksViewer: Boolean(Number(row?.blocksViewer || 0))
  };
}

async function approvedFollowerOf(viewerId, authorId) {
  if (!viewerId || !authorId) return false;
  if (String(viewerId) === String(authorId)) return true;
  const [rows] = await pool.execute(
    "SELECT 1 AS ok FROM follows WHERE follower_id = ? AND following_id = ? AND status = 'approved'",
    [String(viewerId), String(authorId)]
  );
  return rows.length > 0;
}

// Insert one notification, enforcing shouldNotify in SQL so a mute,
// block, ban, or self-action that lands concurrently still wins.
// Returns true when a row was created. Callers that must also guarantee
// the recipient can view the target post (reply/quote/mention of
// protected content) check visibility before calling.
async function insertNotification(executor, { recipientId, actorId = null, type, postId = null }) {
  if (!recipientId || !NOTIFICATION_TYPES.includes(type)) return false;
  if (actorId != null && String(recipientId) === String(actorId)) return false;
  if (actorId == null) {
    const [result] = await executor.execute(
      `INSERT INTO notifications (recipient_id, actor_id, type, post_id)
       SELECT id, NULL, ?, ? FROM users WHERE id = ? AND is_banned = 0`,
      [type, postId, String(recipientId)]
    );
    return result.affectedRows === 1;
  }
  const [result] = await executor.execute(
    `INSERT INTO notifications (recipient_id, actor_id, type, post_id)
     SELECT r.id, a.id, ?, ?
     FROM users r JOIN users a ON a.id = ?
     WHERE r.id = ? AND r.is_banned = 0 AND a.is_banned = 0 AND r.id <> a.id
       AND NOT EXISTS (SELECT 1 FROM user_mutes m WHERE m.muter_id = r.id AND m.muted_id = a.id)
       AND NOT EXISTS (SELECT 1 FROM user_blocks b
         WHERE (b.blocker_id = r.id AND b.blocked_id = a.id)
            OR (b.blocker_id = a.id AND b.blocked_id = r.id))`,
    [type, postId, String(actorId), String(recipientId)]
  );
  return result.affectedRows === 1;
}

// Read-time visibility for notifications (aliases: n, actor a, post p,
// post author pu). A notification disappears while its actor is banned,
// muted, or blocked by the recipient, or while its post (or any ancestor
// of a reply) is hidden, banned-authored, or protected from the
// recipient — so later protection/hiding never leaks through the list
// or the unread badge. Unhiding/unmuting restores it.
function notificationVisibleSql(recipientId) {
  const ancestorFilter = ancestorVisibleSql({ userId: recipientId, isAdmin: false }, {
    sql: `SELECT sp.id, sp.parent_post_id, 1 FROM posts sp
          JOIN notifications sn ON sn.post_id = sp.id
          WHERE sn.recipient_id = ? AND sp.parent_post_id IS NOT NULL`,
    params: [String(recipientId)]
  });
  const sql = `(
      (a.id IS NULL OR COALESCE(a.is_banned, 0) = 0)
      AND NOT EXISTS (SELECT 1 FROM user_mutes nm WHERE nm.muter_id = ? AND nm.muted_id = a.id)
      AND NOT EXISTS (SELECT 1 FROM user_blocks nb
        WHERE (nb.blocker_id = ? AND nb.blocked_id = a.id)
           OR (nb.blocker_id = a.id AND nb.blocked_id = ?))
      AND (n.post_id IS NULL OR (
        p.id IS NOT NULL AND p.is_hidden = 0
        AND (p.author_id IS NULL OR COALESCE(pu.is_banned, 0) = 0 OR p.author_id = ?)
        AND (p.author_id IS NULL OR COALESCE(pu.is_protected, 0) = 0 OR p.author_id = ?
             OR EXISTS (SELECT 1 FROM follows nf
               WHERE nf.follower_id = ? AND nf.following_id = p.author_id AND nf.status = 'approved'))
        AND NOT EXISTS (SELECT 1 FROM user_mutes npm WHERE npm.muter_id = ? AND npm.muted_id = p.author_id)
        AND NOT EXISTS (SELECT 1 FROM user_blocks npb
          WHERE (npb.blocker_id = ? AND npb.blocked_id = p.author_id)
             OR (npb.blocker_id = p.author_id AND npb.blocked_id = ?))
        AND (p.community_id IS NULL OR EXISTS (
          SELECT 1 FROM communities nc WHERE nc.id = p.community_id AND nc.is_hidden = 0
            AND (nc.visibility = 'public' OR EXISTS (
              SELECT 1 FROM community_members ncm
              WHERE ncm.community_id = nc.id AND ncm.user_id = ? AND ncm.status = 'approved'))))
        ${ancestorFilter ? `AND ${ancestorFilter.condition}` : ''}
      ))
    )`;
  const params = [
    recipientId, recipientId, recipientId,
    recipientId, recipientId, recipientId,
    recipientId, recipientId, recipientId, recipientId,
    ...(ancestorFilter ? ancestorFilter.params : [])
  ];
  return { cte: ancestorFilter?.cte || null, cteParams: ancestorFilter?.cteParams || [], sql, params };
}

async function unreadNotificationCountFor(recipientId) {
  const visible = notificationVisibleSql(String(recipientId));
  const [[row]] = await pool.query(
    `${visible.cte ? `${visible.cte} ` : ''}SELECT COUNT(*) AS count
     FROM notifications n
     LEFT JOIN users a ON a.id = n.actor_id
     LEFT JOIN posts p ON p.id = n.post_id
     LEFT JOIN users pu ON pu.id = p.author_id
     WHERE n.recipient_id = ? AND n.read_at IS NULL AND ${visible.sql}`,
    [...visible.cteParams, String(recipientId), ...visible.params]
  );
  return Number(row?.count || 0);
}

// Unread direct messages for the header badge. Messages from muted
// senders are delivered but never counted (and never notified); blocked
// or banned senders cannot send, and their older unread rows stop
// counting while the block/ban stands.
async function unreadMessageCountFor(recipientId) {
  const [[row]] = await pool.execute(
    `SELECT COUNT(*) AS count FROM direct_messages dm
     JOIN users su ON su.id = dm.sender_id
     WHERE dm.recipient_id = ? AND dm.read_at IS NULL AND su.is_banned = 0
       AND NOT EXISTS (SELECT 1 FROM user_mutes mm WHERE mm.muter_id = ? AND mm.muted_id = dm.sender_id)
       AND NOT EXISTS (SELECT 1 FROM user_blocks mb
         WHERE (mb.blocker_id = ? AND mb.blocked_id = dm.sender_id)
            OR (mb.blocker_id = dm.sender_id AND mb.blocked_id = ?))`,
    [String(recipientId), String(recipientId), String(recipientId), String(recipientId)]
  );
  return Number(row?.count || 0);
}

// Notifications are secondary to the action that caused them: a failure
// after that action committed is logged (code only) and never turns a
// successful post/follow into an error response.
async function notifyBestEffort(entry) {
  try {
    return await insertNotification(pool, entry);
  } catch (error) {
    console.error('Notification insert failed:', error?.code || 'unknown');
    return false;
  }
}

// Reply/quote/mention notifications after a post commits. Each
// recipient must actually be able to open the new post (protected
// author, hidden/protected ancestors, mute, and block all answer no),
// so a notification never reveals content its recipient cannot see.
// The primary recipient (parent/original author) is notified once,
// even when also mentioned.
async function notifyPostCreated(req, { postId, content, actorId = null, primaryRecipientId = null, primaryType = null }) {
  const notified = new Set();
  const tryNotify = async (recipientId, type) => {
    if (!recipientId || notified.has(String(recipientId))) return;
    notified.add(String(recipientId));
    if (actorId && String(recipientId) === String(actorId)) return;
    const loaded = await loadSinglePost(req, String(postId), {
      user: null, userId: String(recipientId), isAdmin: false
    }).catch(() => null);
    if (!loaded) return;
    if (loaded.post.isHidden && String(loaded.post.author?.id || '') !== String(recipientId)) return;
    await notifyBestEffort({ recipientId, actorId, type, postId: String(postId) });
  };
  if (primaryRecipientId && primaryType) await tryNotify(primaryRecipientId, primaryType);
  const mentioned = await resolveMentionUsers(content).catch(() => []);
  for (const user of mentioned) await tryNotify(user.id, 'mention');
}

// Undoing an action (unlike, unrepost, unfollow, rejected request)
// removes its notification, matching the visible state.
async function deleteNotification(executor, { recipientId, actorId, type, postId = null }) {
  if (!recipientId || !actorId) return;
  await executor.execute(
    `DELETE FROM notifications
     WHERE recipient_id = ? AND actor_id = ? AND type = ?
       AND ((post_id IS NULL AND ? IS NULL) OR post_id = ?)`,
    [String(recipientId), String(actorId), type, postId, postId]
  );
}

// Link a new post/reply/quote to its hashtags inside the creation
// transaction, so a post never exists without its tags (or vice versa).
async function attachHashtags(connection, postId, content) {
  const tags = extractHashtags(content);
  for (const tag of tags) {
    await connection.execute('INSERT IGNORE INTO hashtags (tag) VALUES (?)', [tag]);
    // FOR UPDATE is a current read: a tag another transaction just
    // committed is visible even inside this transaction's snapshot.
    const [[row]] = await connection.execute('SELECT id FROM hashtags WHERE tag = ? FOR UPDATE', [tag]);
    if (row) {
      await connection.execute(
        'INSERT IGNORE INTO post_hashtags (post_id, hashtag_id) VALUES (?, ?)',
        [String(postId), String(row.id)]
      );
    }
  }
  return tags;
}

// Existing, non-banned users named by @mentions in a text. Used both to
// notify and to decide which mentions render as profile links.
async function resolveMentionUsers(content) {
  const usernames = extractMentions(content);
  if (!usernames.length) return [];
  const [rows] = await pool.query(
    'SELECT id, username FROM users WHERE username IN (?) AND is_banned = 0',
    [usernames]
  );
  const byUsername = new Map(rows.map((row) => [row.username, row]));
  return usernames.map((username) => byUsername.get(username)).filter(Boolean);
}

async function insertAudit(executor, entry) {
  const row = buildAuditEntry(entry);
  await executor.execute(
    'INSERT INTO audit_log (actor, action, target_type, target_id, reason) VALUES (?, ?, ?, ?, ?)',
    [row.actor, row.action, row.targetType, row.targetId, row.reason]
  );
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
    "font-src 'self' https://fonts.gstatic.com", "img-src 'self' data: blob: https://res.cloudinary.com https://*.r2.dev https://*.r2.cloudflarestorage.com",
    "media-src 'self' blob: https://res.cloudinary.com https://*.r2.dev https://*.r2.cloudflarestorage.com", "connect-src 'self' https://api.cloudinary.com https://challenges.cloudflare.com https://*.r2.dev https://*.r2.cloudflarestorage.com",
    "frame-src https://challenges.cloudflare.com",
    "base-uri 'none'", "object-src 'none'", "frame-ancestors 'none'", "form-action 'self'"
  ].join('; '));
  res.setHeader('Strict-Transport-Security', HSTS_HEADER_VALUE);
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  next();
});
function allowsUnsafeApiRequest(req) {
  const site = req.get('Sec-Fetch-Site');
  if (site && site !== 'same-origin' && site !== 'none') return false;
  let expectedOrigin;
  try {
    expectedOrigin = new URL(`${req.protocol}://${req.get('host')}`).origin;
  } catch {
    return false;
  }
  // Origin is authoritative if present. Older browsers may send only Referer;
  // modern same-origin fetch metadata is also a positive browser signal.
  const origin = req.get('Origin');
  if (origin !== undefined) return origin === expectedOrigin;
  const referer = req.get('Referer');
  if (referer !== undefined) {
    try { return new URL(referer).origin === expectedOrigin; } catch { return false; }
  }
  return site === 'same-origin';
}

app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.on('finish', () => {
    if (req.method === 'GET' || !req.route?.path) return;
    if (req.route.path.startsWith('/api/admin/') || req.route.path.startsWith('/api/auth/')) {
      console.info(JSON.stringify({ event: 'account-action', route: req.route.path, status: res.statusCode }));
    }
  });
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !allowsUnsafeApiRequest(req)) {
    return res.status(403).json({ error: 'الطلب غير مسموح من هذا الموقع.' });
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
  if (skipDatabasePaths.has(req.path) || (req.path !== '/_health' && !req.path.startsWith('/api/') && !req.path.startsWith('/media/'))) return next();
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
const createReplyLimiter = dbRateLimit({
  scope: 'create-reply',
  windowMs: 15 * 60 * 1000,
  limit: 20,
  message: 'وصلت إلى حد الردود المؤقت. حاول مجددًا بعد قليل.',
  keysFor: (req) => [
    `ip:${requestIp(req)}`,
    ownerKeyForPublisher(req.publisher) ? `owner:${ownerKeyForPublisher(req.publisher)}` : null,
    `ip:${requestIp(req)}:post:${String(req.params.id || '')}`
  ]
});
const uploadSignLimiter = dbRateLimit({
  scope: 'upload-sign',
  windowMs: 15 * 60 * 1000,
  // Up to 8 files per post/reply/quote, so the per-file sign budget must
  // cover several multi-media posts inside the window.
  limit: 80,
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
const reportLimiter = dbRateLimit({
  scope: 'post-report',
  windowMs: 15 * 60 * 1000,
  limit: 20,
  message: 'بلاغات كثيرة خلال فترة قصيرة. حاول مجددًا بعد قليل.',
  keysFor: (req) => [`ip:${requestIp(req)}`]
});
const reportPostLimiter = dbRateLimit({
  scope: 'post-report-post',
  windowMs: 15 * 60 * 1000,
  limit: 5,
  message: 'بلاغات كثيرة على هذا المنشور خلال فترة قصيرة. حاول مجددًا بعد قليل.',
  keysFor: (req) => [`ip:${requestIp(req)}:post:${String(req.params.id || '')}`]
});
const accountReportLimiter = dbRateLimit({
  scope: 'account-report',
  windowMs: 15 * 60 * 1000,
  limit: 10,
  message: 'بلاغات كثيرة خلال فترة قصيرة. حاول مجددًا بعد قليل.',
  keysFor: (req) => [`ip:${requestIp(req)}`, req.currentUser ? `user:${req.currentUser.id}` : null]
});
const accountExportLimiter = dbRateLimit({
  scope: 'account-export',
  windowMs: 60 * 60 * 1000,
  limit: 5,
  message: 'طلبات تصدير كثيرة. حاول مجددًا بعد ساعة.',
  keysFor: (req) => [`ip:${requestIp(req)}`, req.currentUser ? `user:${req.currentUser.id}` : null]
});
const credentialVerificationLimiter = dbRateLimit({
  scope: 'credential-verification',
  windowMs: 15 * 60 * 1000,
  limit: 5,
  skipSuccessfulRequests: true,
  message: 'محاولات تحقق كثيرة. حاول مجددًا بعد 15 دقيقة.',
  keysFor: (req) => [`ip:${requestIp(req)}`, req.currentUser ? `user:${req.currentUser.id}` : null]
});
const accountDeleteLimiter = dbRateLimit({
  scope: 'account-delete',
  windowMs: 15 * 60 * 1000,
  limit: 5,
  skipSuccessfulRequests: true,
  message: 'محاولات كثيرة لحذف الحساب. حاول مجددًا بعد 15 دقيقة.',
  keysFor: (req) => [`ip:${requestIp(req)}`, req.currentUser ? `user:${req.currentUser.id}` : null]
});
const socialActionLimiter = dbRateLimit({
  scope: 'social-action',
  windowMs: 15 * 60 * 1000,
  limit: 120,
  message: 'إجراءات كثيرة خلال فترة قصيرة. حاول مجددًا بعد قليل.',
  keysFor: (req) => [`ip:${requestIp(req)}`, req.currentUser ? `user:${req.currentUser.id}` : null]
});
const quoteLimiter = dbRateLimit({
  scope: 'create-quote',
  windowMs: 15 * 60 * 1000,
  limit: 12,
  message: 'وصلت إلى حد الاقتباس المؤقت. حاول مجددًا بعد قليل.',
  keysFor: (req) => [`ip:${requestIp(req)}`, req.currentUser ? `user:${req.currentUser.id}` : null]
});
// Search/tag/trending scan post text, so they get their own ceiling on
// top of the general API limiter.
const directMessageLimiter = dbRateLimit({
  scope: 'direct-message',
  windowMs: 15 * 60 * 1000,
  limit: 60,
  message: 'رسائل كثيرة خلال فترة قصيرة. حاول مجددًا بعد قليل.',
  keysFor: (req) => [`ip:${requestIp(req)}`, req.currentUser ? `user:${req.currentUser.id}` : null]
});
const communityCreateLimiter = dbRateLimit({
  scope: 'community-create',
  windowMs: 60 * 60 * 1000,
  limit: 5,
  message: 'أنشأت مجتمعات كثيرة خلال فترة قصيرة. حاول مجددًا بعد ساعة.',
  keysFor: (req) => [`ip:${requestIp(req)}`, req.currentUser ? `user:${req.currentUser.id}` : null]
});
const searchLimiter = dbRateLimit({
  scope: 'search',
  windowMs: 15 * 60 * 1000,
  limit: 60,
  message: 'عمليات بحث كثيرة خلال فترة قصيرة. حاول مجددًا بعد قليل.',
  keysFor: (req) => [`ip:${requestIp(req)}`]
});
app.use('/api/', apiLimiter);

// Media gateway loads are page assets, not API calls: a feed page can
// request dozens of images plus video range requests, so they get their
// own generous budget instead of draining the API limiter.
const mediaLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 1200,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: 'طلبات وسائط كثيرة خلال فترة قصيرة. حاول مجددًا بعد قليل.'
});

// Media uploads go straight from the browser to Cloudinary with a signed
// request; the server never receives file bodies, so there is no multipart
// endpoint (the old Multer path was unused by the client and is removed).

app.get('/_health', async (_req, res) => {
  try {
    if (!pool) throw new Error('database_configuration_missing');
    await pool.query('SELECT 1');
    res.status(200).json({ ok: true });
  } catch {
    res.status(503).json({ ok: false });
  }
});

function mapPost(post, optionsByPost, { excerpt = true } = {}) {
  const fullContent = post.content;
  const { text, truncated } = excerpt
    ? excerptContent(fullContent)
    : { text: fullContent, truncated: false };
  const type = post.type;
  return {
    id: String(post.id),
    parentPostId: post.parentPostId != null ? String(post.parentPostId) : null,
    quotedPostId: post.quotedPostId != null ? String(post.quotedPostId) : null,
    quotedPost: post.quotedPost || null,
    community: post.communityId != null
      ? {
          id: String(post.communityId),
          slug: post.communitySlug || null,
          name: post.communityName || null,
          visibility: post.communityVisibility || null
        }
      : null,
    isReply: post.parentPostId != null,
    replyCount: Number(post.replyCount || 0),
    likeCount: Number(post.likeCount || 0),
    likedByViewer: Boolean(Number(post.likedByViewer || 0)),
    repostCount: Number(post.repostCount || 0),
    repostedByViewer: Boolean(Number(post.repostedByViewer || 0)),
    quoteCount: Number(post.quoteCount || 0),
    replyPolicy: validateReplyPolicy(post.replyPolicy) || 'everyone',
    replyPolicyLabel: replyPolicyLabel(post.replyPolicy),
    canViewerReply: Boolean(post.canViewerReply),
    bookmarkedByViewer: Boolean(Number(post.bookmarkedByViewer || 0)),
    repostedBy: post.repostedBy || null,
    repostedAt: post.repostedAt instanceof Date ? post.repostedAt.toISOString() : (post.repostedAt || null),
    type,
    content: text,
    contentTruncated: truncated,
    hashtags: Array.isArray(post.hashtags) ? post.hashtags : [],
    mentions: Array.isArray(post.mentions) ? post.mentions : [],
    media: (() => {
      const rawItems = Array.isArray(post.mediaItems) && post.mediaItems.length
        ? post.mediaItems
        : (post.mediaUrl && (type === 'image' || type === 'video')
          ? [{ type, url: post.mediaUrl, position: 0 }]
          : []);
      return rawItems.map((item, index) => ({
        type: item.type,
        url: mediaGatewayUrl(item.url, 'orig'),
        displayUrl: mediaDisplayGatewayUrl(item.url, item.type),
        posterUrl: item.type === 'video' ? mediaPosterGatewayUrl(item.url) : null,
        alt: item.type === 'image'
          ? shortAltText(fullContent) + (rawItems.length > 1 ? ` (${index + 1}/${rawItems.length})` : '')
          : null,
        position: Number(item.position ?? index)
      }));
    })(),
    mediaUrl: post.mediaUrl ? mediaGatewayUrl(post.mediaUrl, 'orig') : null,
    mediaDisplayUrl: mediaDisplayGatewayUrl(post.mediaUrl, type),
    mediaPosterUrl: type === 'video' ? mediaPosterGatewayUrl(post.mediaUrl) : null,
    mediaAlt: type === 'image' ? shortAltText(fullContent) : null,
    createdAt: post.createdAt instanceof Date ? post.createdAt.toISOString() : post.createdAt,
    isHidden: Boolean(Number(post.isHidden)),
    author: post.authorUsername
      ? {
          id: String(post.authorId),
          username: post.authorUsername,
          displayName: post.authorDisplayName,
          ...avatarGatewayUrls(post.authorAvatarUrl || null, true),
          isProtected: Boolean(Number(post.authorProtected || 0)),
          isMutedByViewer: Boolean(Number(post.authorMutedByViewer || 0)),
          isBlockedByViewer: Boolean(Number(post.authorBlockedByViewer || 0))
        }
      : null,
    options: optionsByPost.get(String(post.id)) || []
  };
}

// Columns every post row carries, including social counters and the
// viewer's own like/repost state. Count subqueries that could leak the
// existence of protected replies/quotes are viewer-filtered; plain
// like/repost totals reveal nothing about who acted.
function postSelectSql(viewer, { countAllReplies = false } = {}) {
  const params = [];
  const viewerId = viewer?.userId || null;
  const replyProtected = countAllReplies ? null : protectedVisibleSql('rru', viewer);
  const quoteProtected = protectedVisibleSql('qqu', viewer);
  // Reply/quote counts exclude muted/blocked authors so the numbers match
  // what the viewer can actually open (admin counts everything).
  const replyRelation = countAllReplies ? null : relationHiddenSql('rp.author_id', viewer);
  const quoteRelation = relationHiddenSql('qp2.author_id', viewer);
  const replyCountSql = countAllReplies
    ? '(SELECT COUNT(*) FROM posts rp WHERE rp.parent_post_id = p.id)'
    : `(SELECT COUNT(*) FROM posts rp
        LEFT JOIN users rru ON rru.id = rp.author_id
        WHERE rp.parent_post_id = p.id AND rp.is_hidden = 0
          AND (rp.author_id IS NULL OR COALESCE(rru.is_banned, 0) = 0)
          ${replyProtected ? `AND (rp.author_id IS NULL OR ${replyProtected.sql})` : ''}
          ${replyRelation ? `AND ${replyRelation.sql}` : ''})`;
  if (replyProtected) params.push(...replyProtected.params);
  if (replyRelation) params.push(...replyRelation.params);
  const quoteCountSql = `(SELECT COUNT(*) FROM posts qp2
        LEFT JOIN users qqu ON qqu.id = qp2.author_id
        WHERE qp2.quoted_post_id = p.id AND qp2.is_hidden = 0
          AND (qp2.author_id IS NULL OR COALESCE(qqu.is_banned, 0) = 0)
          ${quoteProtected ? `AND (qp2.author_id IS NULL OR ${quoteProtected.sql})` : ''}
          ${quoteRelation ? `AND ${quoteRelation.sql}` : ''})`;
  if (quoteProtected) params.push(...quoteProtected.params);
  if (quoteRelation) params.push(...quoteRelation.params);
  params.push(viewerId, viewerId, viewerId, viewerId, viewerId, viewerId, viewerId, viewerId, viewerId, viewerId);
  const sql = `p.id, p.parent_post_id AS parentPostId, p.quoted_post_id AS quotedPostId,
            p.reply_policy AS replyPolicy,
            p.post_type AS type, p.content, p.media_url AS mediaUrl,
            p.created_at AS createdAt, p.is_hidden AS isHidden,
            p.author_id AS authorId, u.username AS authorUsername,
            u.display_name AS authorDisplayName, u.avatar_url AS authorAvatarUrl,
            COALESCE(u.is_banned, 0) AS authorBanned,
            COALESCE(u.is_protected, 0) AS authorProtected,
            ${replyCountSql} AS replyCount,
            (SELECT COUNT(*) FROM post_likes pl WHERE pl.post_id = p.id) AS likeCount,
            (SELECT COUNT(*) FROM post_reposts pr WHERE pr.post_id = p.id) AS repostCount,
            ${quoteCountSql} AS quoteCount,
            EXISTS (SELECT 1 FROM post_likes plv WHERE plv.post_id = p.id AND plv.user_id = ?) AS likedByViewer,
            EXISTS (SELECT 1 FROM post_reposts prv WHERE prv.post_id = p.id AND prv.user_id = ?) AS repostedByViewer,
            EXISTS (SELECT 1 FROM post_bookmarks pbv WHERE pbv.post_id = p.id AND pbv.user_id = ?) AS bookmarkedByViewer,
            EXISTS (SELECT 1 FROM user_mutes umv WHERE umv.muter_id = ? AND umv.muted_id = p.author_id) AS authorMutedByViewer,
            EXISTS (SELECT 1 FROM user_blocks ubv WHERE ubv.blocker_id = ? AND ubv.blocked_id = p.author_id) AS authorBlockedByViewer,
            EXISTS (SELECT 1 FROM user_blocks ube WHERE ube.blocker_id = p.author_id AND ube.blocked_id = ?) AS authorBlocksViewer,
            EXISTS (SELECT 1 FROM follows afv WHERE afv.follower_id = p.author_id AND afv.following_id = ? AND afv.status = 'approved') AS authorFollowsViewer,
            EXISTS (SELECT 1 FROM follows vfa WHERE vfa.follower_id = ? AND vfa.following_id = p.author_id AND vfa.status = 'approved') AS viewerFollowsAuthor,
            (p.author_id IS NOT NULL AND p.author_id = ?) AS viewerIsAuthor,
            p.community_id AS communityId,
            (SELECT c.slug FROM communities c WHERE c.id = p.community_id) AS communitySlug,
            (SELECT c.name FROM communities c WHERE c.id = p.community_id) AS communityName,
            (SELECT c.visibility FROM communities c WHERE c.id = p.community_id) AS communityVisibility,
            (SELECT c.is_hidden FROM communities c WHERE c.id = p.community_id) AS communityHidden,
            EXISTS (SELECT 1 FROM community_members cmv
              WHERE cmv.community_id = p.community_id AND cmv.user_id = ? AND cmv.status = 'approved') AS viewerIsCommunityMember`;
  return { sql, params };
}

// Attach poll options and the embedded quoted post (or an unavailable
// placeholder when the original is deleted, hidden, banned, or its author
// has since protected the account and the viewer is not approved).
async function enrichPosts(rows, viewer, { excerpt = true } = {}) {
  if (!rows.length) return [];
  const quotedIds = [...new Set(rows.map((post) => post.quotedPostId).filter((id) => id != null).map(String))];
  const ids = [...new Set([...rows.map((post) => String(post.id)), ...quotedIds])];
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
  const quotedById = new Map();
  const visibleQuotedRows = [];
  if (quotedIds.length) {
    const select = postSelectSql(viewer);
    const [quotedRows] = await pool.query(
      `SELECT ${select.sql} FROM posts p LEFT JOIN users u ON u.id = p.author_id WHERE p.id IN (?)`,
      [...select.params, quotedIds]
    );
    for (const row of quotedRows) {
      const isOwner = Boolean(viewer?.userId && row.authorId != null && String(viewer.userId) === String(row.authorId));
      const approved = row.authorProtected && !isOwner && !viewer?.isAdmin
        ? await approvedFollowerOf(viewer?.userId, row.authorId)
        : false;
      if (!isPostVisibleTo(row, {
        isOwner, isAdmin: Boolean(viewer?.isAdmin), isApprovedFollower: approved,
        isMuted: Boolean(Number(row.authorMutedByViewer || 0)),
        isBlockedEither: Boolean(Number(row.authorBlockedByViewer || 0) || Number(row.authorBlocksViewer || 0)),
        isCommunityMember: Boolean(Number(row.viewerIsCommunityMember || 0))
      })) continue;
      row.canViewerReply = canReplyUnderPolicy(row.replyPolicy, {
        isOwner, isAdmin: Boolean(viewer?.isAdmin),
        authorFollowsReplier: Boolean(Number(row.authorFollowsViewer || 0)),
        replierFollowsAuthor: Boolean(Number(row.viewerFollowsAuthor || 0))
      });
      visibleQuotedRows.push(row);
    }
  }
  // Ordered multi-media attachments for every row (quoted included).
  // Visibility was already decided per post above, so media never leaks
  // for protected/private/muted/blocked authors beyond their post itself.
  const [mediaRows] = await pool.query(
    `SELECT post_id AS postId, position, media_type AS type, media_url AS url
     FROM post_media WHERE post_id IN (?) ORDER BY post_id, position`,
    [ids]
  );
  const mediaByPost = new Map();
  for (const row of mediaRows) {
    const key = String(row.postId);
    if (!mediaByPost.has(key)) mediaByPost.set(key, []);
    mediaByPost.get(key).push({ type: row.type, url: row.url, position: Number(row.position) });
  }
  for (const post of [...rows, ...visibleQuotedRows]) {
    post.mediaItems = mediaByPost.get(String(post.id)) || [];
  }
  // Hashtags come from the link table (creation-time extraction, capped);
  // mentions are re-derived from the text and kept only for existing,
  // non-banned users, so the client links exactly those.
  const allRows = [...rows, ...visibleQuotedRows];
  const allIds = [...new Set(allRows.map((post) => String(post.id)))];
  const [tagRows] = await pool.query(
    `SELECT ph.post_id AS postId, h.tag
     FROM post_hashtags ph JOIN hashtags h ON h.id = ph.hashtag_id
     WHERE ph.post_id IN (?) ORDER BY ph.post_id, h.id`,
    [allIds]
  );
  const tagsByPost = new Map();
  for (const row of tagRows) {
    const key = String(row.postId);
    if (!tagsByPost.has(key)) tagsByPost.set(key, []);
    tagsByPost.get(key).push(row.tag);
  }
  const mentionedUsernames = [...new Set(allRows.flatMap((post) => extractMentions(post.content)))];
  let existingMentions = new Set();
  if (mentionedUsernames.length) {
    const [mentionRows] = await pool.query(
      'SELECT username FROM users WHERE username IN (?) AND is_banned = 0',
      [mentionedUsernames]
    );
    existingMentions = new Set(mentionRows.map((row) => row.username));
  }
  for (const post of allRows) {
    post.hashtags = tagsByPost.get(String(post.id)) || [];
    post.mentions = extractMentions(post.content).filter((username) => existingMentions.has(username));
  }
  for (const row of visibleQuotedRows) {
    const embedded = mapPost(row, optionsByPost, { excerpt: true });
    embedded.quotedPost = null;
    quotedById.set(String(row.id), embedded);
  }
  return rows.map((post) => {
    post.canViewerReply = canReplyUnderPolicy(post.replyPolicy, {
      isOwner: Boolean(Number(post.viewerIsAuthor || 0)),
      isAdmin: Boolean(viewer?.isAdmin),
      authorFollowsReplier: Boolean(Number(post.authorFollowsViewer || 0)),
      replierFollowsAuthor: Boolean(Number(post.viewerFollowsAuthor || 0))
    });
    const mapped = mapPost(post, optionsByPost, { excerpt });
    if (post.quotedPostId != null) {
      mapped.quotedPost = quotedById.get(String(post.quotedPostId)) || { unavailable: true };
    }
    return mapped;
  });
}

// Post lists. By default only top-level posts are returned, so replies
// never appear in the home feed or on a profile as standalone posts.
// parentId lists one post's direct replies (oldest first); includeReplies
// is for the admin list and the account export. Protected authors' posts
// are filtered for viewers who are not the owner/admin/approved follower.
// Discovery lists (search/tag/trending) include replies, and a reply is
// only as visible as its whole ancestor chain. This recursive CTE walks
// every candidate's ancestors and the condition rejects a post when any
// ancestor is hidden, banned-authored, protected without approval, or
// muted/blocked for the viewer (the ancestor's own author excepted).
// The condition references the candidate as `p`. Null for the admin.
function ancestorVisibleSql(viewer, seed = null) {
  if (viewer?.isAdmin) return null;
  const viewerId = viewer?.userId || null;
  // Callers pass a seed restricting recursion to candidate replies
  // (tagged/search-matching/notified posts); default walks every reply.
  const seedSql = seed?.sql || 'SELECT id, parent_post_id, 1 FROM posts WHERE parent_post_id IS NOT NULL';
  const cte = `WITH RECURSIVE ancestors(root_id, ancestor_id, depth) AS (
      ${seedSql}
      UNION ALL
      SELECT a.root_id, p2.parent_post_id, a.depth + 1
      FROM ancestors a JOIN posts p2 ON p2.id = a.ancestor_id
      WHERE p2.parent_post_id IS NOT NULL AND a.depth < 100
    )`;
  const condition = `NOT EXISTS (
      SELECT 1 FROM ancestors anc
      JOIN posts ap ON ap.id = anc.ancestor_id
      LEFT JOIN users au ON au.id = ap.author_id
      WHERE anc.root_id = p.id AND (
        (ap.is_hidden = 1 AND COALESCE(ap.author_id = ?, 0) = 0)
        OR (COALESCE(au.is_banned, 0) = 1 AND COALESCE(ap.author_id = ?, 0) = 0)
        OR (COALESCE(au.is_protected, 0) = 1 AND COALESCE(ap.author_id = ?, 0) = 0
            AND NOT EXISTS (SELECT 1 FROM follows af
              WHERE af.follower_id = ? AND af.following_id = ap.author_id AND af.status = 'approved'))
        OR EXISTS (SELECT 1 FROM user_mutes am WHERE am.muter_id = ? AND am.muted_id = ap.author_id)
        OR EXISTS (SELECT 1 FROM user_blocks ab
          WHERE (ab.blocker_id = ? AND ab.blocked_id = ap.author_id)
             OR (ab.blocker_id = ap.author_id AND ab.blocked_id = ?))
        OR (ap.community_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM communities ac WHERE ac.id = ap.community_id AND ac.is_hidden = 0
            AND (ac.visibility = 'public' OR EXISTS (
              SELECT 1 FROM community_members acm
              WHERE acm.community_id = ac.id AND acm.user_id = ? AND acm.status = 'approved'))))
      )
    )`;
  return {
    cte,
    cteParams: seed?.params || [],
    condition,
    params: [viewerId, viewerId, viewerId, viewerId, viewerId, viewerId, viewerId, viewerId]
  };
}

async function loadPostsWithOptions(limit, {
  includeHidden = false,
  authorId = null,
  cursor = null,
  excerpt = true,
  parentId = null,
  includeReplies = false,
  ascending = false,
  countAllReplies = false,
  filterRelations = true,
  hashtagTag = null,
  searchText = null,
  discovery = false,
  // Community scope: 'member' (discovery default) shows community posts
  // only to approved members of that community; 'specific' restricts to
  // communityId (the community page, already visibility-checked);
  // 'all' is for the admin list, the owner's export, and reply lists
  // whose parent was already visibility-checked.
  communityScope = 'member',
  communityId = null,
  viewer = { userId: null, isAdmin: false }
} = {}) {
  const conditions = [];
  const params = [];
  if (!includeHidden) {
    conditions.push('p.is_hidden = 0');
    // A banned author's posts disappear from public views but stay for admin.
    conditions.push('(p.author_id IS NULL OR COALESCE(u.is_banned, 0) = 0)');
  }
  const protectedFilter = protectedVisibleSql('u', viewer);
  if (protectedFilter && !includeHidden) {
    conditions.push(`(p.author_id IS NULL OR ${protectedFilter.sql})`);
    params.push(...protectedFilter.params);
  } else if (protectedFilter && includeHidden && !viewer.isAdmin) {
    // Owner/admin profile and export views: the owner passes the filter
    // for their own posts; anyone else's protected posts stay out.
    conditions.push(`(p.author_id IS NULL OR ${protectedFilter.sql})`);
    params.push(...protectedFilter.params);
  }
  if (filterRelations && !viewer.isAdmin) {
    // Muted/blocked authors vanish from reply lists and other lists for
    // this viewer only. Admin and the deliberate profile view opt out of
    // the mute half via loadFeedWithReposts; export lists own posts only.
    const relation = relationHiddenSql('p.author_id', viewer);
    if (relation) {
      conditions.push(relation.sql);
      params.push(...relation.params);
    }
  }
  if (parentId != null) {
    conditions.push('p.parent_post_id = ?');
    params.push(String(parentId));
  } else if (!includeReplies && !discovery) {
    conditions.push('p.parent_post_id IS NULL');
  }
  if (authorId != null) {
    conditions.push('p.author_id = ?');
    params.push(String(authorId));
  }
  if (communityScope === 'specific') {
    conditions.push('p.community_id = ?');
    params.push(String(communityId));
  } else if (communityScope === 'member' && !viewer.isAdmin) {
    // Community posts never leak into discovery for non-members, public
    // communities included; members see them tagged with the community.
    // An admin-hidden community's posts are excluded for everyone else.
    conditions.push(`(p.community_id IS NULL OR EXISTS (
      SELECT 1 FROM communities dc WHERE dc.id = p.community_id AND dc.is_hidden = 0
        AND EXISTS (SELECT 1 FROM community_members dcm
          WHERE dcm.community_id = dc.id AND dcm.user_id = ? AND dcm.status = 'approved')))`);
    params.push(viewer.userId || null);
  }
  if (hashtagTag != null) {
    conditions.push('h.tag = ?');
    params.push(hashtagTag);
  }
  if (searchText != null) {
    conditions.push("p.content LIKE ? ESCAPE '\\\\'");
    params.push(`%${escapeLikePattern(searchText)}%`);
  }
  const discoverySeed = hashtagTag != null
    ? {
      sql: `SELECT sp.id, sp.parent_post_id, 1 FROM posts sp
            JOIN post_hashtags sph ON sph.post_id = sp.id
            JOIN hashtags sh ON sh.id = sph.hashtag_id
            WHERE sp.parent_post_id IS NOT NULL AND sh.tag = ?`,
      params: [hashtagTag]
    }
    : searchText != null
      ? {
        sql: `SELECT sp.id, sp.parent_post_id, 1 FROM posts sp
              WHERE sp.parent_post_id IS NOT NULL AND sp.content LIKE ? ESCAPE '\\\\'`,
        params: [`%${escapeLikePattern(searchText)}%`]
      }
      : null;
  const ancestorFilter = discovery ? ancestorVisibleSql(viewer, discoverySeed) : null;
  if (ancestorFilter) {
    conditions.push(ancestorFilter.condition);
    params.push(...ancestorFilter.params);
  }
  if (cursor) {
    const op = ascending ? '>' : '<';
    conditions.push(`(p.created_at ${op} ? OR (p.created_at = ? AND p.id ${op} ?))`);
    const cursorDate = new Date(cursor.createdAtMs);
    params.push(cursorDate, cursorDate, cursor.id);
  }
  const whereSql = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const direction = ascending ? 'ASC' : 'DESC';
  const select = postSelectSql(viewer, { countAllReplies });
  const hashtagJoin = hashtagTag != null
    ? 'JOIN post_hashtags ph ON ph.post_id = p.id JOIN hashtags h ON h.id = ph.hashtag_id'
    : '';
  const [rows] = await pool.query(
    `${ancestorFilter ? `${ancestorFilter.cte} ` : ''}SELECT ${select.sql}
     FROM posts p
     LEFT JOIN users u ON u.id = p.author_id
     ${hashtagJoin}
     ${whereSql}
     ORDER BY p.created_at ${direction}, p.id ${direction} LIMIT ?`,
    [...(ancestorFilter?.cteParams || []), ...select.params, ...params, limit + 1]
  );
  const hasMore = rows.length > limit;
  const posts = hasMore ? rows.slice(0, limit) : rows;
  const last = posts[posts.length - 1];
  const nextCursor = hasMore && last ? encodePostCursor(last.createdAt, last.id) : null;
  if (!posts.length) return { posts: [], nextCursor: null };
  return { posts: await enrichPosts(posts, viewer, { excerpt }), nextCursor };
}

// Home/profile feed: top-level posts merged with reposts, newest activity
// first. authorId restricts to one profile (their posts and their
// reposts). A repost whose original author has since protected the
// account (or been banned/hidden) is filtered for unapproved viewers, so
// reposts can never leak protected content.
async function loadFeedWithReposts(limit, { cursor = null, authorId = null, viewer = { userId: null, isAdmin: false }, includeHiddenPosts = false, muteFilter = true } = {}) {
  const fetchLimit = limit + 1;
  const cursorRank = cursor?.kind === 'repost' ? 1 : 0;
  const cursorDate = cursor ? new Date(cursor.createdAtMs) : null;

  const postConditions = ['p.parent_post_id IS NULL', 'p.community_id IS NULL'];
  if (!includeHiddenPosts) {
    postConditions.push('p.is_hidden = 0', '(p.author_id IS NULL OR COALESCE(u.is_banned, 0) = 0)');
  }
  const postParams = [];
  const postProtected = protectedVisibleSql('u', viewer);
  if (postProtected) {
    postConditions.push(`(p.author_id IS NULL OR ${postProtected.sql})`);
    postParams.push(...postProtected.params);
  }
  const postRelation = relationHiddenSql('p.author_id', viewer, { mute: muteFilter, block: true });
  if (postRelation) {
    postConditions.push(postRelation.sql);
    postParams.push(...postRelation.params);
  }
  if (authorId != null) {
    postConditions.push('p.author_id = ?');
    postParams.push(String(authorId));
  }
  if (cursor) {
    // Posts rank below reposts at the same timestamp.
    if (cursorRank === 1) {
      postConditions.push('(p.created_at < ? OR p.created_at = ?)');
      postParams.push(cursorDate, cursorDate);
    } else {
      postConditions.push('(p.created_at < ? OR (p.created_at = ? AND p.id < ?))');
      postParams.push(cursorDate, cursorDate, cursor.id);
    }
  }
  const postSelect = postSelectSql(viewer);
  const [postRows] = await pool.query(
    `SELECT ${postSelect.sql}
     FROM posts p LEFT JOIN users u ON u.id = p.author_id
     WHERE ${postConditions.join(' AND ')}
     ORDER BY p.created_at DESC, p.id DESC LIMIT ?`,
    [...postSelect.params, ...postParams, fetchLimit]
  );

  const repostConditions = ['p.is_hidden = 0', 'p.parent_post_id IS NULL', 'p.community_id IS NULL',
    '(p.author_id IS NULL OR COALESCE(u.is_banned, 0) = 0)',
    'COALESCE(ru.is_banned, 0) = 0'];
  const repostParams = [];
  const originalProtected = protectedVisibleSql('u', viewer);
  if (originalProtected) {
    repostConditions.push(`(p.author_id IS NULL OR ${originalProtected.sql})`);
    repostParams.push(...originalProtected.params);
  }
  const reposterProtected = protectedVisibleSql('ru', viewer);
  if (reposterProtected) {
    repostConditions.push(reposterProtected.sql);
    repostParams.push(...reposterProtected.params);
  }
  // A repost is hidden when either the original author or the reposter is
  // muted (home feed) or blocked in either direction.
  const originalRelation = relationHiddenSql('p.author_id', viewer, { mute: muteFilter, block: true });
  if (originalRelation) {
    repostConditions.push(originalRelation.sql);
    repostParams.push(...originalRelation.params);
  }
  const reposterRelation = relationHiddenSql('r.user_id', viewer, { mute: muteFilter, block: true });
  if (reposterRelation) {
    repostConditions.push(reposterRelation.sql);
    repostParams.push(...reposterRelation.params);
  }
  if (authorId != null) {
    repostConditions.push('r.user_id = ?');
    repostParams.push(String(authorId));
  }
  if (cursor) {
    if (cursorRank === 1) {
      repostConditions.push('(r.created_at < ? OR (r.created_at = ? AND r.id < ?))');
      repostParams.push(cursorDate, cursorDate, cursor.id);
    } else {
      repostConditions.push('r.created_at < ?');
      repostParams.push(cursorDate);
    }
  }
  const repostSelect = postSelectSql(viewer);
  const [repostRows] = await pool.query(
    `SELECT ${repostSelect.sql},
            r.id AS repostRowId, r.created_at AS repostedAt,
            ru.id AS reposterId, ru.username AS reposterUsername,
            ru.display_name AS reposterDisplayName, ru.avatar_url AS reposterAvatarUrl,
            COALESCE(ru.is_protected, 0) AS reposterProtected
     FROM post_reposts r
     JOIN posts p ON p.id = r.post_id
     LEFT JOIN users u ON u.id = p.author_id
     JOIN users ru ON ru.id = r.user_id
     WHERE ${repostConditions.join(' AND ')}
     ORDER BY r.created_at DESC, r.id DESC LIMIT ?`,
    [...repostSelect.params, ...repostParams, fetchLimit]
  );

  const items = [
    ...postRows.map((row) => ({ row, kind: 'post', at: new Date(row.createdAt).getTime(), sortId: Number(row.id) })),
    ...repostRows.map((row) => ({
      row: {
        ...row,
        repostedBy: {
          id: String(row.reposterId),
          username: row.reposterUsername,
          displayName: row.reposterDisplayName,
          ...avatarGatewayUrls(row.reposterAvatarUrl || null, true),
          isProtected: Boolean(Number(row.reposterProtected || 0))
        }
      },
      kind: 'repost',
      at: new Date(row.repostedAt).getTime(),
      sortId: Number(row.repostRowId)
    }))
  ].sort((a, b) => (b.at - a.at)
    || ((b.kind === 'repost' ? 1 : 0) - (a.kind === 'repost' ? 1 : 0))
    || (b.sortId - a.sortId));

  const page = items.slice(0, limit);
  const hasMore = items.length > limit;
  const last = page[page.length - 1];
  const nextCursor = hasMore && last
    ? encodePostCursor(new Date(last.at), last.sortId, last.kind)
    : null;
  const posts = await enrichPosts(page.map((item) => item.row), viewer, { excerpt: true });
  return { posts, nextCursor };
}

// Visible-post counts per hashtag for one viewer: hidden, banned,
// protected-without-approval, muted/blocked, and reply-under-invisible-
// ancestor content never counts, so counts cannot leak protected tags.
// Exactly one of tag / tagLike / sinceDays narrows the set.
async function visibleHashtagCounts(viewer, { tag = null, tagLike = null, sinceDays = null, limit = 10 } = {}) {
  const conditions = ['p.is_hidden = 0', '(p.author_id IS NULL OR COALESCE(u.is_banned, 0) = 0)'];
  const params = [];
  const protectedFilter = protectedVisibleSql('u', viewer);
  if (protectedFilter) {
    conditions.push(`(p.author_id IS NULL OR ${protectedFilter.sql})`);
    params.push(...protectedFilter.params);
  }
  const relation = relationHiddenSql('p.author_id', viewer);
  if (relation) {
    conditions.push(relation.sql);
    params.push(...relation.params);
  }
  if (!viewer.isAdmin) {
    conditions.push(`(p.community_id IS NULL OR EXISTS (
      SELECT 1 FROM communities hc WHERE hc.id = p.community_id AND hc.is_hidden = 0
        AND EXISTS (SELECT 1 FROM community_members hcm
          WHERE hcm.community_id = hc.id AND hcm.user_id = ? AND hcm.status = 'approved')))`);
    params.push(viewer.userId || null);
  }
  const seedConditions = ['sp.parent_post_id IS NOT NULL'];
  const seedParams = [];
  if (tag != null) { seedConditions.push('sh.tag = ?'); seedParams.push(tag); }
  if (tagLike != null) {
    seedConditions.push("sh.tag LIKE ? ESCAPE '\\\\'");
    seedParams.push(`%${escapeLikePattern(tagLike)}%`);
  }
  if (sinceDays != null) {
    seedConditions.push('sp.created_at >= NOW() - INTERVAL ? DAY');
    seedParams.push(sinceDays);
  }
  const ancestorFilter = ancestorVisibleSql(viewer, {
    sql: `SELECT sp.id, sp.parent_post_id, 1 FROM posts sp
          JOIN post_hashtags sph ON sph.post_id = sp.id
          JOIN hashtags sh ON sh.id = sph.hashtag_id
          WHERE ${seedConditions.join(' AND ')}`,
    params: seedParams
  });
  if (ancestorFilter) {
    conditions.push(ancestorFilter.condition);
    params.push(...ancestorFilter.params);
  }
  if (tag != null) {
    conditions.push('h.tag = ?');
    params.push(tag);
  }
  if (tagLike != null) {
    conditions.push("h.tag LIKE ? ESCAPE '\\\\'");
    params.push(`%${escapeLikePattern(tagLike)}%`);
  }
  if (sinceDays != null) {
    conditions.push('p.created_at >= NOW() - INTERVAL ? DAY');
    params.push(sinceDays);
  }
  const [rows] = await pool.query(
    `${ancestorFilter ? `${ancestorFilter.cte} ` : ''}SELECT h.tag, COUNT(DISTINCT p.id) AS count
     FROM hashtags h
     JOIN post_hashtags ph ON ph.hashtag_id = h.id
     JOIN posts p ON p.id = ph.post_id
     LEFT JOIN users u ON u.id = p.author_id
     WHERE ${conditions.join(' AND ')}
     GROUP BY h.tag
     ORDER BY count DESC, h.tag ASC
     LIMIT ?`,
    [...(ancestorFilter?.cteParams || []), ...params, limit]
  );
  return rows.map((row) => ({ tag: row.tag, count: Number(row.count || 0) }));
}

// Shared ?limit=&cursor= parsing for post lists. Defaults keep the previous
// first-page sizes, so existing callers without parameters see the same
// first page plus a nextCursor field.
function parsePostPageParams(req, defaultLimit, maxLimit) {
  const limit = parsePageLimit(req.query?.limit, defaultLimit, maxLimit);
  if (limit === null) return null;
  let cursor = null;
  if (req.query?.cursor) {
    cursor = decodePostCursor(String(req.query.cursor));
    if (!cursor) return null;
  }
  return { limit, cursor };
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
  if (isReservedDisplayName(displayName)) {
    return res.status(400).json({ error: 'هذا الاسم الظاهر محجوز لإدارة المدونة. اختر اسمًا آخر.' });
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
    const user = { id: String(result.insertId), username, displayName, bio: '', avatarUrl: null, isProtected: false };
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
      'SELECT id, username, display_name AS displayName, bio, avatar_url AS avatarUrl, is_protected AS isProtected, password_hash AS passwordHash, session_version AS sessionVersion, is_banned AS isBanned, created_at AS createdAt FROM users WHERE username = ?',
      [username]
    );
    const row = rows[0] || null;
    const passwordOk = await verifyPassword(password, row?.passwordHash || DUMMY_PASSWORD_HASH);
    if (!row || !passwordOk) {
      return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة.' });
    }
    if (isBannedUserRow(row)) {
      return res.status(403).json({ error: 'هذا الحساب محظور من إدارة المدونة ولا يمكن تسجيل الدخول به.' });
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
    const unreadNotificationCount = user ? await unreadNotificationCountFor(user.id) : 0;
    const unreadMessageCount = user ? await unreadMessageCountFor(user.id) : 0;
    res.json({ user, admin: Boolean(readAdminSession(req)), accountsEnabled: isUserAuthEnabled(), turnstileSiteKey: evaluateTurnstileConfig().siteKey, unreadNotificationCount, unreadMessageCount });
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
      'SELECT id, username, display_name AS displayName, bio, avatar_url AS avatarUrl, recovery_code_hash AS recoveryCodeHash, session_version AS sessionVersion, is_banned AS isBanned, created_at AS createdAt FROM users WHERE username = ?',
      [username]
    );
    const row = rows[0] || null;
    const codeOk = await verifyPassword(recoveryCode, row?.recoveryCodeHash || DUMMY_PASSWORD_HASH);
    if (!row || !row.recoveryCodeHash || !codeOk) {
      return res.status(401).json({ error: 'اسم المستخدم أو رمز الاستعادة غير صحيح.' });
    }
    if (isBannedUserRow(row)) {
      return res.status(403).json({ error: 'هذا الحساب محظور من إدارة المدونة ولا يمكن استعادته.' });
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

app.post('/api/auth/password', requireUser, credentialVerificationLimiter, async (req, res) => {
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

app.post('/api/auth/recovery-code', requireUser, credentialVerificationLimiter, async (req, res) => {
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
  // Existing display names are grandfathered; only a change to a reserved
  // name is rejected.
  if (displayName !== req.currentUser.displayName && isReservedDisplayName(displayName)) {
    return res.status(400).json({ error: 'هذا الاسم الظاهر محجوز لإدارة المدونة. اختر اسمًا آخر.' });
  }
  if ([...bio].length > 300) {
    return res.status(400).json({ error: 'النبذة يجب ألا تتجاوز 300 حرف.' });
  }
  const hasAvatarField = Object.prototype.hasOwnProperty.call(req.body || {}, 'avatarUrl');
  const hasProtectedField = Object.prototype.hasOwnProperty.call(req.body || {}, 'isProtected');
  if (hasProtectedField && typeof req.body.isProtected !== 'boolean') {
    return res.status(400).json({ error: 'قيمة حماية الحساب غير صالحة.' });
  }
  const isProtected = hasProtectedField ? req.body.isProtected : Boolean(req.currentUser.isProtected);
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
      if (!mediaProvider() || !isOwnedMediaAsset(avatarUrl, avatarPublicId, 'image')) {
        return res.status(400).json({ error: 'رابط الصورة الشخصية غير صالح أو لا ينتمي إلى حساب التخزين.' });
      }
      const prepared = await prepareSignedAttachment(avatarPublicId, ownerKey, 'image')
        .catch(() => ({ ok: false, status: 500, error: 'تعذر التحقق من الصورة الآن. حاول مجددًا.' }));
      if (!prepared.ok) return res.status(prepared.status).json({ error: prepared.error });
    }
  }
  let connection;
  let approvedFollowerIds = [];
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
        'UPDATE users SET display_name = ?, bio = ?, avatar_url = ?, avatar_public_id = ?, is_protected = ? WHERE id = ?',
        [displayName, bio || null, avatarUrl, avatarPublicId, isProtected ? 1 : 0, req.currentUser.id]
      );
    } else {
      await connection.execute(
        'UPDATE users SET display_name = ?, bio = ?, is_protected = ? WHERE id = ?',
        [displayName, bio || null, isProtected ? 1 : 0, req.currentUser.id]
      );
      avatarUrl = previous.avatarUrl || null;
    }
    if (!isProtected) {
      // Turning protection off approves every pending follow request;
      // turning it on leaves existing approved followers untouched.
      const [pending] = await connection.execute(
        "SELECT follower_id AS followerId FROM follows WHERE following_id = ? AND status = 'pending'",
        [req.currentUser.id]
      );
      approvedFollowerIds = pending.map((row) => String(row.followerId));
      await connection.execute(
        "UPDATE follows SET status = 'approved' WHERE following_id = ? AND status = 'pending'",
        [req.currentUser.id]
      );
    }
    await connection.commit();
    connection.release();
    connection = null;
    for (const followerId of approvedFollowerIds) {
      await notifyBestEffort({
        recipientId: followerId, actorId: req.currentUser.id, type: 'follow_approved'
      });
    }
    if (hasAvatarField && previous.avatarPublicId && previous.avatarPublicId !== avatarPublicId) {
      await releaseMediaAsset(previous.avatarPublicId, 'image');
    }
    res.json({
      user: { ...req.currentUser, displayName, bio, ...avatarGatewayUrls(avatarUrl || null), isProtected }
    });
  } catch {
    if (connection) await connection.rollback().catch(() => {});
    res.status(500).json({ error: 'تعذر حفظ صفحتك الآن. حاول مجددًا.' });
  } finally {
    connection?.release();
  }
});

app.get('/api/auth/export', requireUser, accountExportLimiter, async (req, res) => {
  try {
    const [userRows] = await pool.execute(
      'SELECT id, username, display_name AS displayName, bio, avatar_url AS avatarUrl, is_protected AS isProtected, created_at AS createdAt FROM users WHERE id = ?',
      [req.currentUser.id]
    );
    if (!userRows.length) return res.status(404).json({ error: 'الحساب غير موجود.' });
    const { posts } = await loadPostsWithOptions(1000, {
      authorId: req.currentUser.id, includeHidden: true, excerpt: false, includeReplies: true,
      communityScope: 'all',
      viewer: { userId: req.currentUser.id, isAdmin: false }
    });
    const [likes] = await pool.execute(
      'SELECT post_id AS postId, created_at AS createdAt FROM post_likes WHERE user_id = ? ORDER BY created_at DESC LIMIT 1000',
      [req.currentUser.id]
    );
    const [reposts] = await pool.execute(
      'SELECT post_id AS postId, created_at AS createdAt FROM post_reposts WHERE user_id = ? ORDER BY created_at DESC LIMIT 1000',
      [req.currentUser.id]
    );
    const [following] = await pool.execute(
      `SELECT u.username, f.status, f.created_at AS createdAt FROM follows f
       JOIN users u ON u.id = f.following_id WHERE f.follower_id = ? ORDER BY f.created_at DESC LIMIT 1000`,
      [req.currentUser.id]
    );
    const [followers] = await pool.execute(
      `SELECT u.username, f.status, f.created_at AS createdAt FROM follows f
       JOIN users u ON u.id = f.follower_id WHERE f.following_id = ? ORDER BY f.created_at DESC LIMIT 1000`,
      [req.currentUser.id]
    );
    // Votes are keyed by the signed voter cookie, not the account; include
    // this browser's votes when the cookie is present.
    const voterId = verifyVoterCookie(parseCookies(req)[VOTER_COOKIE]);
    let votes = [];
    if (voterId) {
      const [voteRows] = await pool.execute(
        'SELECT post_id AS postId, option_id AS optionId, created_at AS createdAt FROM poll_votes WHERE voter_id = ? ORDER BY created_at DESC LIMIT 1000',
        [voterId]
      );
      votes = voteRows;
    }
    const [muted] = await pool.execute(
      `SELECT u.username, m.created_at AS createdAt FROM user_mutes m
       JOIN users u ON u.id = m.muted_id WHERE m.muter_id = ? ORDER BY m.created_at DESC LIMIT 1000`,
      [req.currentUser.id]
    );
    const [blocked] = await pool.execute(
      `SELECT u.username, b.created_at AS createdAt FROM user_blocks b
       JOIN users u ON u.id = b.blocked_id WHERE b.blocker_id = ? ORDER BY b.created_at DESC LIMIT 1000`,
      [req.currentUser.id]
    );
    const [bookmarkFolders] = await pool.execute(
      'SELECT id, name, created_at AS createdAt FROM bookmark_folders WHERE user_id = ? ORDER BY created_at ASC LIMIT 1000',
      [req.currentUser.id]
    );
    const [bookmarks] = await pool.execute(
      'SELECT post_id AS postId, folder_id AS folderId, created_at AS createdAt FROM post_bookmarks WHERE user_id = ? ORDER BY created_at DESC LIMIT 1000',
      [req.currentUser.id]
    );
    const [notifications] = await pool.execute(
      `SELECT n.id, n.type, n.post_id AS postId, n.read_at AS readAt, n.created_at AS createdAt,
              a.username AS actorUsername
       FROM notifications n LEFT JOIN users a ON a.id = n.actor_id
       WHERE n.recipient_id = ? ORDER BY n.created_at DESC, n.id DESC LIMIT 1000`,
      [req.currentUser.id]
    );
    const [directMessages] = await pool.execute(
      `SELECT dm.id, dm.content, dm.media_type AS mediaType, dm.media_url AS mediaUrl,
              dm.read_at AS readAt, dm.created_at AS createdAt,
              CASE WHEN dm.sender_id = ? THEN 'sent' ELSE 'received' END AS direction,
              ou.username AS otherUsername
       FROM direct_messages dm
       JOIN users ou ON ou.id = CASE WHEN dm.sender_id = ? THEN dm.recipient_id ELSE dm.sender_id END
       WHERE dm.sender_id = ? OR dm.recipient_id = ?
       ORDER BY dm.created_at DESC, dm.id DESC LIMIT 1000`,
      [req.currentUser.id, req.currentUser.id, req.currentUser.id, req.currentUser.id]
    );
    const [communities] = await pool.execute(
      `SELECT c.slug, c.name, c.visibility, cm.role, cm.status, cm.created_at AS createdAt
       FROM community_members cm JOIN communities c ON c.id = cm.community_id
       WHERE cm.user_id = ? ORDER BY cm.created_at DESC LIMIT 1000`,
      [req.currentUser.id]
    );
    const payload = buildAccountExport({
      user: userRows[0], posts, votes,
      social: { likes, reposts, following, followers, muted, blocked, bookmarkFolders, bookmarks, notifications, directMessages, communities }
    });
    res.setHeader('Content-Disposition', `attachment; filename="3bot-blog-${req.currentUser.username}-export.json"`);
    res.type('application/json').send(JSON.stringify(payload, null, 2));
  } catch {
    res.status(500).json({ error: 'تعذر تصدير بياناتك الآن. حاول مجددًا.' });
  }
});

app.post('/api/auth/delete-account', requireUser, accountDeleteLimiter, async (req, res) => {
  const password = String(req.body?.password || '');
  if (!isAccountDeleteConfirmed(req.body?.confirmation)) {
    return res.status(400).json({ error: `اكتب «${ACCOUNT_DELETE_CONFIRMATION}» للتأكيد. حذف الحساب نهائي ولا يمكن التراجع عنه.` });
  }
  let connection;
  const mediaToRelease = [];
  try {
    const [rows] = await pool.execute(
      'SELECT id, username, avatar_public_id AS avatarPublicId, password_hash AS passwordHash FROM users WHERE id = ?',
      [req.currentUser.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'الحساب غير موجود.' });
    if (!await verifyPassword(password, rows[0].passwordHash)) {
      return res.status(401).json({ error: 'كلمة المرور غير صحيحة.' });
    }
    const voterId = verifyVoterCookie(parseCookies(req)[VOTER_COOKIE]);
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [locked] = await connection.execute('SELECT id FROM users WHERE id = ? FOR UPDATE', [req.currentUser.id]);
    if (!locked.length) {
      await connection.rollback();
      return res.status(404).json({ error: 'الحساب غير موجود.' });
    }
    // Collect owned media before rows disappear; remote assets are released
    // after commit under the H1 reference rules (shared assets survive).
    // Communities this account owns are deleted with it (including other
    // members' posts inside them); memberships elsewhere cascade, and
    // direct messages cascade with the account row. Media from all of
    // these is collected for release after commit.
    const [ownedCommunities] = await connection.execute(
      'SELECT id FROM communities WHERE owner_id = ?',
      [req.currentUser.id]
    );
    let communityPostIds = [];
    if (ownedCommunities.length) {
      const placeholders = ownedCommunities.map(() => '?').join(',');
      const [communityPosts] = await connection.query(
        `SELECT id FROM posts WHERE community_id IN (${placeholders})`,
        ownedCommunities.map((row) => String(row.id))
      );
      communityPostIds = communityPosts.map((row) => row.id);
    }
    const [dmMedia] = await connection.execute(
      'SELECT media_public_id AS publicId, media_type AS mediaType FROM direct_messages WHERE sender_id = ? AND media_public_id IS NOT NULL',
      [req.currentUser.id]
    );
    const [ownPosts] = await connection.execute(
      'SELECT id FROM posts WHERE author_id = ?',
      [req.currentUser.id]
    );
    // Replies by other users under this account's posts go with them, so
    // their media is collected for release too.
    const subtree = await collectPostSubtree(connection,
      [...ownPosts.map((row) => row.id), ...communityPostIds]);
    const postMedia = subtree.flatMap((row) => row.mediaList || []);
    const [ownedMedia] = await connection.execute(
      'SELECT public_id AS publicId, resource_type AS resourceType FROM media_uploads WHERE owner_key = ?',
      [`user:${req.currentUser.id}`]
    );
    const seen = new Set();
    for (const item of [
      ...postMedia,
      ...ownedMedia.map((row) => ({ publicId: row.publicId, type: row.resourceType })),
      ...dmMedia.map((row) => ({ publicId: row.publicId, type: row.mediaType })),
      ...(rows[0].avatarPublicId ? [{ publicId: rows[0].avatarPublicId, type: 'image' }] : [])
    ]) {
      if (item.publicId && !seen.has(item.publicId)) {
        seen.add(item.publicId);
        mediaToRelease.push(item);
      }
    }
    // This browser's votes on other people's polls: unwind the counters,
    // then remove the vote rows. Votes on own polls cascade with the posts.
    if (voterId) {
      const [castVotes] = await connection.execute(
        `SELECT pv.option_id AS optionId FROM poll_votes pv
         JOIN posts p ON p.id = pv.post_id
         WHERE pv.voter_id = ? AND (p.author_id IS NULL OR p.author_id <> ?)`,
        [voterId, req.currentUser.id]
      );
      for (const vote of castVotes) {
        await connection.execute(
          'UPDATE poll_options SET votes_count = GREATEST(votes_count - 1, 0) WHERE id = ?',
          [String(vote.optionId)]
        );
      }
      await connection.execute('DELETE FROM poll_votes WHERE voter_id = ?', [voterId]);
    }
    await connection.execute('DELETE FROM post_reports WHERE reporter_user_id = ?', [req.currentUser.id]);
    // Posts cascade to poll options, votes on them, and reports about them.
    // The subtree covers this account's posts and replies plus other users'
    // replies nested under them.
    await deletePostSubtree(connection,
      [...ownPosts.map((row) => row.id), ...communityPostIds]);
    if (ownedCommunities.length) {
      const placeholders = ownedCommunities.map(() => '?').join(',');
      await connection.query(
        `DELETE FROM communities WHERE id IN (${placeholders})`,
        ownedCommunities.map((row) => String(row.id))
      );
    }
    await connection.execute('DELETE FROM users WHERE id = ?', [req.currentUser.id]);
    await insertAudit(connection, {
      actor: `user:${req.currentUser.id}`,
      action: 'account.delete',
      targetType: 'user',
      targetId: req.currentUser.id
    });
    await connection.commit();
    connection.release();
    connection = null;
    clearUserSessionCookie(req, res);
    for (const item of mediaToRelease) {
      await releaseMediaAsset(item.publicId, item.type);
    }
    res.json({ ok: true });
  } catch {
    if (connection) await connection.rollback().catch(() => {});
    res.status(500).json({ error: 'تعذر حذف الحساب الآن. لم يُحذف شيء، حاول مجددًا.' });
  } finally {
    connection?.release();
  }
});

async function loadProfileTarget(username) {
  if (!USERNAME_PATTERN.test(username)) return null;
  const [rows] = await pool.execute(
    'SELECT id, username, display_name AS displayName, bio, avatar_url AS avatarUrl, is_protected AS isProtected, is_banned AS isBanned, created_at AS createdAt FROM users WHERE username = ?',
    [username]
  );
  return rows[0] || null;
}

async function followCounts(userId) {
  const [[row]] = await pool.execute(
    `SELECT
       (SELECT COUNT(*) FROM follows f JOIN users u ON u.id = f.follower_id
        WHERE f.following_id = ? AND f.status = 'approved' AND u.is_banned = 0) AS followerCount,
       (SELECT COUNT(*) FROM follows f JOIN users u ON u.id = f.following_id
        WHERE f.follower_id = ? AND f.status = 'approved' AND u.is_banned = 0) AS followingCount`,
    [String(userId), String(userId)]
  );
  return {
    followerCount: Number(row?.followerCount || 0),
    followingCount: Number(row?.followingCount || 0)
  };
}

app.get('/api/users/:username', async (req, res) => {
  const username = normalizeUsername(req.params.username);
  try {
    const row = await loadProfileTarget(username);
    if (!row) return res.status(404).json({ error: 'هذا المستخدم غير موجود.' });
    const viewer = await loadViewer(req);
    const isOwner = Boolean(viewer.userId && String(viewer.userId) === String(row.id));
    if (isBannedUserRow(row) && !viewer.isAdmin) {
      return res.status(404).json({ error: 'هذا المستخدم غير موجود.' });
    }
    // Block is mutual hiding: if they blocked the viewer the profile is
    // indistinguishable from a missing one; if the viewer blocked them a
    // minimal identity shell remains so the block can be undone here.
    // Mute does not hide a deliberately visited profile.
    const relation = viewer.isAdmin
      ? { isMuted: false, blockedByViewer: false, blocksViewer: false }
      : await relationState(viewer.userId, row.id);
    if (relation.blocksViewer) {
      return res.status(404).json({ error: 'هذا المستخدم غير موجود.' });
    }
    if (relation.blockedByViewer) {
      const shell = publicUser(row);
      return res.json({
        user: { ...shell, bio: '', createdAt: null },
        posts: [], nextCursor: null, postCount: 0,
        followerCount: null, followingCount: null,
        followState: 'none', canViewContent: false, isOwner: false,
        isMuted: relation.isMuted, isBlocked: true,
        viewer: viewer.user, admin: viewer.isAdmin
      });
    }
    let followStatus = null;
    if (viewer.userId && !isOwner) {
      const [followRows] = await pool.execute(
        'SELECT status FROM follows WHERE follower_id = ? AND following_id = ?',
        [viewer.userId, String(row.id)]
      );
      followStatus = followRows[0]?.status || null;
    }
    const canViewContent = canViewAuthorContent({
      isProtected: Boolean(Number(row.isProtected)),
      isOwner,
      isAdmin: viewer.isAdmin,
      isApprovedFollower: followStatus === 'approved'
    });
    const profile = publicUser(row);
    const counts = await followCounts(row.id);
    if (!canViewContent) {
      // Protected profile for everyone else: identity and lock only. No
      // bio, join date, posts, counts, or lists leak.
      return res.json({
        user: { ...profile, bio: '', createdAt: null },
        posts: [],
        nextCursor: null,
        postCount: 0,
        followerCount: null,
        followingCount: null,
        followState: followStateFor({ isSelf: isOwner, status: followStatus }),
        canViewContent: false,
        isMuted: relation.isMuted, isBlocked: false,
        isOwner,
        viewer: viewer.user,
        admin: viewer.isAdmin
      });
    }
    const page = parsePostPageParams(req, 100, 100);
    if (!page) return res.status(400).json({ error: 'معاملات الترقيم غير صالحة.' });
    const { posts, nextCursor } = await loadFeedWithReposts(page.limit, {
      authorId: String(row.id),
      cursor: page.cursor,
      viewer,
      includeHiddenPosts: isOwner || viewer.isAdmin,
      // Deliberately visiting a muted profile still shows it (so the mute
      // can be reviewed/undone); block filtering stays on.
      muteFilter: false
    });
    const [[countRow]] = await pool.execute(
      'SELECT COUNT(*) AS count FROM posts WHERE author_id = ? AND is_hidden = 0 AND parent_post_id IS NULL AND community_id IS NULL',
      [String(row.id)]
    );
    res.json({
      user: profile,
      posts,
      nextCursor,
      postCount: Number(countRow?.count || 0),
      followerCount: counts.followerCount,
      followingCount: counts.followingCount,
      followState: followStateFor({ isSelf: isOwner, status: followStatus }),
      canViewContent: true,
      isMuted: relation.isMuted, isBlocked: false,
      isOwner,
      viewer: viewer.user,
      admin: viewer.isAdmin
    });
  } catch {
    res.status(500).json({ error: 'تعذر تحميل صفحة المستخدم الآن.' });
  }
});

// Follow / unfollow / cancel-request toggle. Following a protected
// account creates a pending request instead of an approved follow.
app.post('/api/users/:username/follow', requireUser, socialActionLimiter, async (req, res) => {
  const username = normalizeUsername(req.params.username);
  try {
    const target = await loadProfileTarget(username);
    if (!target || isBannedUserRow(target)) {
      return res.status(404).json({ error: 'هذا المستخدم غير موجود.' });
    }
    if (String(target.id) === String(req.currentUser.id)) {
      return res.status(400).json({ error: 'لا يمكنك متابعة نفسك.' });
    }
    const relation = await relationState(req.currentUser.id, target.id);
    if (relation.blocksViewer) {
      return res.status(404).json({ error: 'هذا المستخدم غير موجود.' });
    }
    if (relation.blockedByViewer) {
      return res.status(403).json({ error: 'أنت حاظر هذا الحساب. ألغِ الحظر أولًا إن أردت متابعته.' });
    }
    const [existing] = await pool.execute(
      'SELECT status FROM follows WHERE follower_id = ? AND following_id = ?',
      [req.currentUser.id, String(target.id)]
    );
    let status = null;
    if (existing.length) {
      await pool.execute(
        'DELETE FROM follows WHERE follower_id = ? AND following_id = ?',
        [req.currentUser.id, String(target.id)]
      );
      // Unfollowing/cancelling withdraws its notification too.
      await deleteNotification(pool, {
        recipientId: target.id, actorId: req.currentUser.id, type: 'follow'
      }).catch(() => {});
      await deleteNotification(pool, {
        recipientId: target.id, actorId: req.currentUser.id, type: 'follow_request'
      }).catch(() => {});
    } else {
      status = followStatusForTarget(Boolean(Number(target.isProtected)));
      let created = true;
      try {
        await pool.execute(
          'INSERT INTO follows (follower_id, following_id, status) VALUES (?, ?, ?)',
          [req.currentUser.id, String(target.id), status]
        );
      } catch (error) {
        if (error?.code !== 'ER_DUP_ENTRY') throw error;
        created = false;
        const [rows] = await pool.execute(
          'SELECT status FROM follows WHERE follower_id = ? AND following_id = ?',
          [req.currentUser.id, String(target.id)]
        );
        status = rows[0]?.status || status;
      }
      if (created) {
        await notifyBestEffort({
          recipientId: target.id,
          actorId: req.currentUser.id,
          type: status === 'pending' ? 'follow_request' : 'follow'
        });
      }
    }
    const counts = await followCounts(target.id);
    const canViewContent = canViewAuthorContent({
      isProtected: Boolean(Number(target.isProtected)),
      isApprovedFollower: status === 'approved'
    });
    res.json({
      followState: followStateFor({ status }),
      followerCount: canViewContent ? counts.followerCount : null,
      followingCount: canViewContent ? counts.followingCount : null
    });
  } catch {
    res.status(500).json({ error: 'تعذر تحديث المتابعة الآن.' });
  }
});

// Mute toggle: hides the muted author's posts/replies/reposts/quotes
// from the muter only. The muted user is never notified and loses
// nothing. Body may pin the desired state ({ muted: boolean }).
app.post('/api/users/:username/mute', requireUser, socialActionLimiter, async (req, res) => {
  const username = normalizeUsername(req.params.username);
  if (req.body?.muted !== undefined && typeof req.body.muted !== 'boolean') {
    return res.status(400).json({ error: 'قيمة الكتم غير صالحة.' });
  }
  try {
    const target = await loadProfileTarget(username);
    if (!target || isBannedUserRow(target)) {
      return res.status(404).json({ error: 'هذا المستخدم غير موجود.' });
    }
    if (String(target.id) === String(req.currentUser.id)) {
      return res.status(400).json({ error: 'لا يمكنك كتم نفسك.' });
    }
    const relation = await relationState(req.currentUser.id, target.id);
    if (relation.blocksViewer) {
      return res.status(404).json({ error: 'هذا المستخدم غير موجود.' });
    }
    const muted = req.body?.muted !== undefined ? req.body.muted : !relation.isMuted;
    if (muted) {
      await pool.execute(
        'INSERT IGNORE INTO user_mutes (muter_id, muted_id) VALUES (?, ?)',
        [req.currentUser.id, String(target.id)]
      );
    } else {
      await pool.execute(
        'DELETE FROM user_mutes WHERE muter_id = ? AND muted_id = ?',
        [req.currentUser.id, String(target.id)]
      );
    }
    res.json({ muted, username: target.username });
  } catch {
    res.status(500).json({ error: 'تعذر تحديث الكتم الآن.' });
  }
});

// Block toggle: mutual hiding plus interaction ban. Creating a block
// removes follows and pending requests in both directions in the same
// transaction. Unblocking does not restore follows.
app.post('/api/users/:username/block', requireUser, socialActionLimiter, async (req, res) => {
  const username = normalizeUsername(req.params.username);
  if (req.body?.blocked !== undefined && typeof req.body.blocked !== 'boolean') {
    return res.status(400).json({ error: 'قيمة الحظر غير صالحة.' });
  }
  let connection;
  try {
    const target = await loadProfileTarget(username);
    if (!target || isBannedUserRow(target)) {
      return res.status(404).json({ error: 'هذا المستخدم غير موجود.' });
    }
    if (String(target.id) === String(req.currentUser.id)) {
      return res.status(400).json({ error: 'لا يمكنك حظر نفسك.' });
    }
    const relation = await relationState(req.currentUser.id, target.id);
    // A user who was blocked cannot block back through the API (they
    // cannot even see the profile); unblocking own block always works.
    if (relation.blocksViewer && !relation.blockedByViewer) {
      return res.status(404).json({ error: 'هذا المستخدم غير موجود.' });
    }
    const blocked = req.body?.blocked !== undefined ? req.body.blocked : !relation.blockedByViewer;
    connection = await pool.getConnection();
    await connection.beginTransaction();
    if (blocked) {
      await connection.execute(
        'INSERT IGNORE INTO user_blocks (blocker_id, blocked_id) VALUES (?, ?)',
        [req.currentUser.id, String(target.id)]
      );
      await connection.execute(
        `DELETE FROM follows
         WHERE (follower_id = ? AND following_id = ?)
            OR (follower_id = ? AND following_id = ?)`,
        [req.currentUser.id, String(target.id), String(target.id), req.currentUser.id]
      );
    } else {
      await connection.execute(
        'DELETE FROM user_blocks WHERE blocker_id = ? AND blocked_id = ?',
        [req.currentUser.id, String(target.id)]
      );
    }
    await connection.commit();
    res.json({ blocked, username: target.username });
  } catch {
    if (connection) await connection.rollback().catch(() => {});
    res.status(500).json({ error: 'تعذر تحديث الحظر الآن.' });
  } finally {
    connection?.release();
  }
});

// Report an account (signed-in users only). One open report per reporter
// per account; lands in the admin reports list marked as an account
// report. Blocking/muting either way does not prevent reporting.
app.post('/api/users/:username/report', requireUser, accountReportLimiter, async (req, res) => {
  const username = normalizeUsername(req.params.username);
  const reason = validateReportReason(req.body?.reason);
  if (reason === null && String(req.body?.reason || '').trim()) {
    return res.status(400).json({ error: 'سبب البلاغ طويل جدًا. اختصره إلى 500 حرف أو أقل.' });
  }
  try {
    const target = await loadProfileTarget(username);
    if (!target || isBannedUserRow(target)) {
      return res.status(404).json({ error: 'هذا المستخدم غير موجود.' });
    }
    if (String(target.id) === String(req.currentUser.id)) {
      return res.status(400).json({ error: 'لا يمكنك الإبلاغ عن حسابك.' });
    }
    const reporterKey = reporterKeyFor({ userId: req.currentUser.id });
    try {
      await pool.execute(
        'INSERT INTO account_reports (reported_user_id, reporter_user_id, reporter_key, reason) VALUES (?, ?, ?, ?)',
        [String(target.id), req.currentUser.id, reporterKey, reason]
      );
    } catch (error) {
      if (error?.code === 'ER_DUP_ENTRY') {
        return res.status(409).json({ error: 'سبق أن بلّغت عن هذا الحساب، وبلاغك قيد المراجعة.' });
      }
      throw error;
    }
    res.status(201).json({ ok: true });
  } catch {
    res.status(500).json({ error: 'تعذر إرسال البلاغ الآن. حاول مجددًا.' });
  }
});

// Settings lists: muted and blocked accounts (identity only).
async function relationList(req, res, table, actorColumn, targetColumn) {
  try {
    const [rows] = await pool.query(
      `SELECT u.id, u.username, u.display_name AS displayName, u.avatar_url AS avatarUrl,
              u.is_protected AS isProtected, r.created_at AS since
       FROM ${table} r JOIN users u ON u.id = r.${targetColumn}
       WHERE r.${actorColumn} = ? AND u.is_banned = 0
       ORDER BY r.created_at DESC LIMIT 500`,
      [req.currentUser.id]
    );
    res.json({
      users: rows.map((row) => ({
        ...publicUser(row),
        since: row.since instanceof Date ? row.since.toISOString() : row.since
      }))
    });
  } catch {
    res.status(500).json({ error: 'تعذر تحميل القائمة الآن.' });
  }
}

app.get('/api/auth/mutes', requireUser, (req, res) => relationList(req, res, 'user_mutes', 'muter_id', 'muted_id'));
app.get('/api/auth/blocks', requireUser, (req, res) => relationList(req, res, 'user_blocks', 'blocker_id', 'blocked_id'));

// Follower/following lists. For a protected account the lists are profile
// details: only the owner, admin, and approved followers may read them.
// Entries are identity-only (name, username, avatar, lock), which is the
// part that stays public for protected accounts.
async function followList(req, res, direction) {
  const username = normalizeUsername(req.params.username);
  try {
    const target = await loadProfileTarget(username);
    if (!target) return res.status(404).json({ error: 'هذا المستخدم غير موجود.' });
    const viewer = await loadViewer(req);
    const isOwner = Boolean(viewer.userId && String(viewer.userId) === String(target.id));
    if (isBannedUserRow(target) && !viewer.isAdmin) {
      return res.status(404).json({ error: 'هذا المستخدم غير موجود.' });
    }
    const relation = viewer.isAdmin
      ? { blockedByViewer: false, blocksViewer: false }
      : await relationState(viewer.userId, target.id);
    if (relation.blocksViewer) {
      return res.status(404).json({ error: 'هذا المستخدم غير موجود.' });
    }
    if (relation.blockedByViewer) {
      return res.status(403).json({ error: 'أنت حاظر هذا الحساب، فلا تظهر قوائمه.' });
    }
    const isApprovedFollower = await approvedFollowerOf(viewer.userId, target.id);
    if (!canViewAuthorContent({
      isProtected: Boolean(Number(target.isProtected)),
      isOwner,
      isAdmin: viewer.isAdmin,
      isApprovedFollower
    })) {
      return res.status(403).json({ error: 'هذا حساب محمي. قوائم المتابِعين والمتابَعين متاحة للمتابعين المعتمدين فقط.' });
    }
    const limit = parsePageLimit(req.query?.limit, 100, 200);
    if (limit === null) return res.status(400).json({ error: 'معاملات الترقيم غير صالحة.' });
    const joinColumn = direction === 'followers' ? 'f.follower_id' : 'f.following_id';
    const whereColumn = direction === 'followers' ? 'f.following_id' : 'f.follower_id';
    const [rows] = await pool.query(
      `SELECT u.id, u.username, u.display_name AS displayName, u.avatar_url AS avatarUrl,
              u.is_protected AS isProtected
       FROM follows f JOIN users u ON u.id = ${joinColumn}
       WHERE ${whereColumn} = ? AND f.status = 'approved' AND u.is_banned = 0
         AND NOT EXISTS (SELECT 1 FROM user_blocks vb
           WHERE (vb.blocker_id = ? AND vb.blocked_id = u.id)
              OR (vb.blocker_id = u.id AND vb.blocked_id = ?))
       ORDER BY f.created_at DESC, u.id DESC LIMIT ?`,
      [String(target.id), viewer.userId, viewer.userId, limit]
    );
    res.json({ users: rows.map((row) => publicUser(row)) });
  } catch {
    res.status(500).json({ error: 'تعذر تحميل القائمة الآن.' });
  }
}

app.get('/api/users/:username/followers', (req, res) => followList(req, res, 'followers'));
app.get('/api/users/:username/following', (req, res) => followList(req, res, 'following'));

// Pending follow requests for the signed-in (protected) account owner.
app.get('/api/auth/follow-requests', requireUser, async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT u.id, u.username, u.display_name AS displayName, u.avatar_url AS avatarUrl,
              u.is_protected AS isProtected, f.created_at AS requestedAt
       FROM follows f JOIN users u ON u.id = f.follower_id
       WHERE f.following_id = ? AND f.status = 'pending' AND u.is_banned = 0
         AND NOT EXISTS (SELECT 1 FROM user_blocks vb
           WHERE (vb.blocker_id = ? AND vb.blocked_id = u.id)
              OR (vb.blocker_id = u.id AND vb.blocked_id = ?))
       ORDER BY f.created_at ASC LIMIT 200`,
      [req.currentUser.id, req.currentUser.id, req.currentUser.id]
    );
    res.json({
      requests: rows.map((row) => ({
        user: publicUser(row),
        requestedAt: row.requestedAt instanceof Date ? row.requestedAt.toISOString() : row.requestedAt
      }))
    });
  } catch {
    res.status(500).json({ error: 'تعذر تحميل طلبات المتابعة الآن.' });
  }
});

app.post('/api/auth/follow-requests/:userId/approve', requireUser, socialActionLimiter, async (req, res) => {
  const followerId = String(req.params.userId);
  if (!/^\d{1,20}$/.test(followerId)) return res.status(400).json({ error: 'معرّف المستخدم غير صالح.' });
  try {
    const relation = await relationState(req.currentUser.id, followerId);
    if (relation.blockedByViewer || relation.blocksViewer) {
      await pool.execute(
        'DELETE FROM follows WHERE follower_id = ? AND following_id = ?',
        [followerId, req.currentUser.id]
      );
      return res.status(403).json({ error: 'لا يمكن قبول طلب متابعة مع وجود حظر بين الحسابين.' });
    }
    const [updated] = await pool.execute(
      "UPDATE follows SET status = 'approved' WHERE follower_id = ? AND following_id = ? AND status = 'pending'",
      [followerId, req.currentUser.id]
    );
    if (!updated.affectedRows) return res.status(404).json({ error: 'طلب المتابعة غير موجود.' });
    await notifyBestEffort({
      recipientId: followerId, actorId: req.currentUser.id, type: 'follow_approved'
    });
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'تعذر قبول طلب المتابعة الآن.' });
  }
});

app.post('/api/auth/follow-requests/:userId/reject', requireUser, socialActionLimiter, async (req, res) => {
  const followerId = String(req.params.userId);
  if (!/^\d{1,20}$/.test(followerId)) return res.status(400).json({ error: 'معرّف المستخدم غير صالح.' });
  try {
    const [deleted] = await pool.execute(
      "DELETE FROM follows WHERE follower_id = ? AND following_id = ? AND status = 'pending'",
      [followerId, req.currentUser.id]
    );
    if (!deleted.affectedRows) return res.status(404).json({ error: 'طلب المتابعة غير موجود.' });
    await deleteNotification(pool, {
      recipientId: req.currentUser.id, actorId: followerId, type: 'follow_request'
    }).catch(() => {});
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'تعذر رفض طلب المتابعة الآن.' });
  }
});

app.get('/api/posts', async (req, res) => {
  const page = parsePostPageParams(req, 60, 100);
  if (!page) return res.status(400).json({ error: 'معاملات الترقيم غير صالحة.' });
  try {
    const viewer = await loadViewer(req);
    const { posts, nextCursor } = await loadFeedWithReposts(page.limit, { cursor: page.cursor, viewer });
    res.json({ posts, nextCursor });
  } catch {
    res.status(500).json({ error: 'تعذر تحميل المشاركات الآن.' });
  }
});

// Unified search: posts (text, or exact hashtag for #tag queries),
// users (display name / username), and hashtags with visible counts.
// Every section applies the viewer's protection/mute/block/ban/hidden
// filters, so nothing protected leaks through search. Posts paginate
// by cursor; users/hashtags return on the first page only.
app.get('/api/search', searchLimiter, async (req, res) => {
  const parsed = parseSearchQuery(req.query?.q);
  if (!parsed) {
    return res.status(400).json({ error: 'اكتب كلمة بحث من حرفين على الأقل، أو وسمًا مثل #تقنية.' });
  }
  const page = parsePostPageParams(req, 20, 50);
  if (!page) return res.status(400).json({ error: 'معاملات الترقيم غير صالحة.' });
  try {
    const viewer = await loadViewer(req);
    const { posts, nextCursor } = await loadPostsWithOptions(page.limit, {
      cursor: page.cursor,
      discovery: true,
      hashtagTag: parsed.kind === 'hashtag' ? parsed.tag : null,
      searchText: parsed.kind === 'text' ? parsed.query : null,
      viewer
    });
    let users = [];
    let hashtags = [];
    let communities = [];
    if (!page.cursor) {
      const like = `%${escapeLikePattern(parsed.kind === 'hashtag' ? parsed.tag : parsed.query.replace(/^@/, ''))}%`;
      const viewerId = viewer.userId || null;
      const [userRows] = await pool.query(
        `SELECT u.id, u.username, u.display_name AS displayName, u.avatar_url AS avatarUrl,
                u.is_protected AS isProtected
         FROM users u
         WHERE u.is_banned = 0
           AND (u.username LIKE ? ESCAPE '\\\\' OR u.display_name LIKE ? ESCAPE '\\\\')
           AND NOT EXISTS (SELECT 1 FROM user_mutes sm WHERE sm.muter_id = ? AND sm.muted_id = u.id)
           AND NOT EXISTS (SELECT 1 FROM user_blocks sb
             WHERE (sb.blocker_id = ? AND sb.blocked_id = u.id)
                OR (sb.blocker_id = u.id AND sb.blocked_id = ?))
         ORDER BY (u.username = ?) DESC, u.display_name ASC, u.id ASC
         LIMIT 20`,
        [like, like, viewerId, viewerId, viewerId,
          parsed.kind === 'text' ? parsed.query.replace(/^@/, '').toLowerCase() : parsed.tag]
      );
      users = userRows.map((row) => publicUser(row));
      hashtags = await visibleHashtagCounts(viewer, {
        tagLike: parsed.kind === 'hashtag' ? parsed.tag : parsed.query.replace(/^#/, ''),
        limit: 20
      });
      if (parsed.kind === 'text') {
        communities = await searchCommunities(viewer, parsed.query.replace(/^@/, ''), 20);
      }
    }
    res.json({ query: parsed.query, kind: parsed.kind, tag: parsed.tag, posts, nextCursor, users, hashtags, communities });
  } catch {
    res.status(500).json({ error: 'تعذر تنفيذ البحث الآن. حاول مجددًا.' });
  }
});

// One hashtag page: every visible post/reply/quote carrying the tag,
// newest first. A tag with nothing visible to this viewer is simply
// empty — its existence elsewhere is not revealed.
app.get('/api/tags/:tag', searchLimiter, async (req, res) => {
  let rawTag = '';
  try { rawTag = decodeURIComponent(String(req.params.tag || '')); } catch { rawTag = ''; }
  const tag = normalizeHashtag(rawTag);
  if (!tag) return res.status(400).json({ error: 'هذا الوسم غير صالح.' });
  const page = parsePostPageParams(req, 20, 50);
  if (!page) return res.status(400).json({ error: 'معاملات الترقيم غير صالحة.' });
  try {
    const viewer = await loadViewer(req);
    const { posts, nextCursor } = await loadPostsWithOptions(page.limit, {
      cursor: page.cursor, discovery: true, hashtagTag: tag, viewer
    });
    const counts = await visibleHashtagCounts(viewer, { tag, limit: 1 });
    res.json({ tag, posts, nextCursor, postCount: counts[0]?.count || 0 });
  } catch {
    res.status(500).json({ error: 'تعذر تحميل صفحة الوسم الآن.' });
  }
});

// Trending topics: hashtag counts over the last 7 days, visible
// content only, computed for this viewer.
app.get('/api/trending', searchLimiter, async (req, res) => {
  const limit = parsePageLimit(req.query?.limit, 10, 20);
  if (limit === null) return res.status(400).json({ error: 'معاملات الترقيم غير صالحة.' });
  try {
    const viewer = await loadViewer(req);
    const tags = await visibleHashtagCounts(viewer, { sinceDays: TRENDING_WINDOW_DAYS, limit });
    res.json({ tags, windowDays: TRENDING_WINDOW_DAYS });
  } catch {
    res.status(500).json({ error: 'تعذر تحميل الموضوعات الرائجة الآن.' });
  }
});

// Notifications for the signed-in user, newest first, visibility
// filtered at read time (see notificationVisibleSql).
app.get('/api/notifications', requireUser, async (req, res) => {
  const page = parsePostPageParams(req, 20, 50);
  if (!page) return res.status(400).json({ error: 'معاملات الترقيم غير صالحة.' });
  try {
    const visible = notificationVisibleSql(req.currentUser.id);
    const conditions = ['n.recipient_id = ?', visible.sql];
    const params = [req.currentUser.id, ...visible.params];
    if (page.cursor) {
      conditions.push('(n.created_at < ? OR (n.created_at = ? AND n.id < ?))');
      const cursorDate = new Date(page.cursor.createdAtMs);
      params.push(cursorDate, cursorDate, page.cursor.id);
    }
    const [rows] = await pool.query(
      `${visible.cte ? `${visible.cte} ` : ''}SELECT n.id, n.type, n.post_id AS postId,
              n.read_at AS readAt, n.created_at AS createdAt,
              a.id AS actorId, a.username AS actorUsername,
              a.display_name AS actorDisplayName, a.avatar_url AS actorAvatarUrl,
              COALESCE(a.is_protected, 0) AS actorProtected
       FROM notifications n
       LEFT JOIN users a ON a.id = n.actor_id
       LEFT JOIN posts p ON p.id = n.post_id
       LEFT JOIN users pu ON pu.id = p.author_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY n.created_at DESC, n.id DESC LIMIT ?`,
      [...visible.cteParams, ...params, page.limit + 1]
    );
    const hasMore = rows.length > page.limit;
    const pageRows = hasMore ? rows.slice(0, page.limit) : rows;
    const last = pageRows[pageRows.length - 1];
    const notifications = pageRows.map((row) => {
      const actor = row.actorId != null
        ? publicUser({
          id: row.actorId, username: row.actorUsername, displayName: row.actorDisplayName,
          avatarUrl: row.actorAvatarUrl, isProtected: row.actorProtected
        })
        : null;
      const item = {
        id: String(row.id),
        type: row.type,
        actor,
        postId: row.postId != null ? String(row.postId) : null,
        readAt: row.readAt instanceof Date ? row.readAt.toISOString() : row.readAt,
        createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt
      };
      item.text = notificationText(item.type, actor?.displayName || actor?.username || null);
      item.targetPath = notificationTargetPath({
        type: item.type, postId: item.postId, actorUsername: actor?.username || null
      });
      return item;
    });
    res.json({
      notifications,
      nextCursor: hasMore && last ? encodePostCursor(last.createdAt, last.id) : null,
      unreadCount: await unreadNotificationCountFor(req.currentUser.id)
    });
  } catch {
    res.status(500).json({ error: 'تعذر تحميل الإشعارات الآن.' });
  }
});

app.get('/api/notifications/unread-count', requireUser, async (req, res) => {
  try {
    res.json({ unreadCount: await unreadNotificationCountFor(req.currentUser.id) });
  } catch {
    res.status(500).json({ error: 'تعذر تحميل عدد الإشعارات الآن.' });
  }
});

app.post('/api/notifications/read-all', requireUser, socialActionLimiter, async (req, res) => {
  try {
    await pool.execute(
      'UPDATE notifications SET read_at = NOW() WHERE recipient_id = ? AND read_at IS NULL',
      [req.currentUser.id]
    );
    res.json({ ok: true, unreadCount: await unreadNotificationCountFor(req.currentUser.id) });
  } catch {
    res.status(500).json({ error: 'تعذر تعليم الإشعارات كمقروءة الآن.' });
  }
});

app.post('/api/notifications/:id/read', requireUser, socialActionLimiter, async (req, res) => {
  const notificationId = String(req.params.id);
  if (!/^\d{1,20}$/.test(notificationId)) {
    return res.status(400).json({ error: 'معرّف الإشعار غير صالح.' });
  }
  try {
    const [updated] = await pool.execute(
      'UPDATE notifications SET read_at = COALESCE(read_at, NOW()) WHERE id = ? AND recipient_id = ?',
      [notificationId, req.currentUser.id]
    );
    if (!updated.affectedRows) {
      const [rows] = await pool.execute(
        'SELECT id FROM notifications WHERE id = ? AND recipient_id = ?',
        [notificationId, req.currentUser.id]
      );
      if (!rows.length) return res.status(404).json({ error: 'الإشعار غير موجود.' });
    }
    res.json({ ok: true, unreadCount: await unreadNotificationCountFor(req.currentUser.id) });
  } catch {
    res.status(500).json({ error: 'تعذر تعليم الإشعار كمقروء الآن.' });
  }
});

// --- Direct messages (private, participants only) ---
// There is deliberately no admin route that reads message content: the
// admin panel never lists conversations or messages. A conversation is
// only ever loaded for one of its two participants.

function mapDirectMessage(row, viewerId) {
  return {
    id: String(row.id),
    senderId: String(row.senderId),
    recipientId: String(row.recipientId),
    mine: String(row.senderId) === String(viewerId),
    content: row.content,
    mediaType: row.mediaType || null,
    mediaUrl: row.mediaUrl ? mediaGatewayUrl(row.mediaUrl, 'orig') : null,
    mediaDisplayUrl: mediaDisplayGatewayUrl(row.mediaUrl, row.mediaType),
    mediaPosterUrl: row.mediaType === 'video' ? mediaPosterGatewayUrl(row.mediaUrl) : null,
    readAt: row.readAt instanceof Date ? row.readAt.toISOString() : row.readAt,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt
  };
}

async function directMessageGate(senderId, target) {
  const relation = await relationState(senderId, target.id);
  const [followRows] = await pool.execute(
    `SELECT follower_id AS followerId FROM follows
     WHERE status = 'approved'
       AND ((follower_id = ? AND following_id = ?) OR (follower_id = ? AND following_id = ?))`,
    [String(senderId), String(target.id), String(target.id), String(senderId)]
  );
  const reason = directMessageBlockReason({
    isSelf: String(senderId) === String(target.id),
    recipientBanned: isBannedUserRow(target),
    blockedBySender: relation.blockedByViewer,
    blockedByRecipient: relation.blocksViewer,
    recipientProtected: Boolean(Number(target.isProtected)),
    senderApprovedFollower: followRows.some((row) => String(row.followerId) === String(senderId)),
    recipientFollowsSender: followRows.some((row) => String(row.followerId) === String(target.id))
  });
  return { reason, relation };
}

function directMessageGateError(res, reason) {
  if (reason === 'self') return res.status(400).json({ error: 'لا يمكنك مراسلة نفسك.' });
  if (reason === 'recipient_banned') return res.status(404).json({ error: 'هذا المستخدم غير موجود.' });
  if (reason === 'blocked_by_sender') {
    return res.status(403).json({ error: 'أنت حاظر هذا الحساب. ألغِ الحظر أولًا إن أردت مراسلته.' });
  }
  if (reason === 'protected') {
    return res.status(403).json({ error: 'هذا حساب محمي، ولا يستقبل الرسائل إلا من متابعيه المعتمدين أو من يتابعهم.' });
  }
  return res.status(403).json({ error: 'لا يمكن إرسال رسالة إلى هذا الحساب.' });
}

app.get('/api/messages', requireUser, async (req, res) => {
  try {
    const me = req.currentUser.id;
    const [rows] = await pool.query(
      `SELECT dm.id, dm.sender_id AS senderId, dm.recipient_id AS recipientId,
              dm.content, dm.media_type AS mediaType, dm.read_at AS readAt,
              dm.created_at AS createdAt,
              ou.id AS otherId, ou.username AS otherUsername,
              ou.display_name AS otherDisplayName, ou.avatar_url AS otherAvatarUrl,
              COALESCE(ou.is_protected, 0) AS otherProtected,
              COALESCE(ou.is_banned, 0) AS otherBanned,
              (SELECT COUNT(*) FROM direct_messages um
                WHERE um.sender_id = ou.id AND um.recipient_id = ? AND um.read_at IS NULL) AS unreadCount,
              EXISTS (SELECT 1 FROM user_mutes mm WHERE mm.muter_id = ? AND mm.muted_id = ou.id) AS isMuted,
              EXISTS (SELECT 1 FROM user_blocks mb WHERE mb.blocker_id = ? AND mb.blocked_id = ou.id) AS isBlocked
       FROM direct_messages dm
       JOIN users ou ON ou.id = CASE WHEN dm.sender_id = ? THEN dm.recipient_id ELSE dm.sender_id END
       WHERE dm.id IN (
         SELECT MAX(id) FROM direct_messages
         WHERE sender_id = ? OR recipient_id = ?
         GROUP BY CASE WHEN sender_id = ? THEN recipient_id ELSE sender_id END
       )
       ORDER BY dm.created_at DESC, dm.id DESC LIMIT 100`,
      [me, me, me, me, me, me, me]
    );
    const conversations = rows.map((row) => {
      const isMuted = Boolean(Number(row.isMuted || 0));
      return {
        user: publicUser({
          id: row.otherId, username: row.otherUsername, displayName: row.otherDisplayName,
          avatarUrl: row.otherAvatarUrl, isProtected: row.otherProtected
        }),
        lastMessage: {
          id: String(row.id),
          mine: String(row.senderId) === String(me),
          excerpt: excerptContent(row.content, 120).text,
          mediaType: row.mediaType || null,
          createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt
        },
        // A muted sender's messages stay listed for the participant but
        // never raise the unread counter.
        unreadCount: isMuted || Number(row.otherBanned) ? 0 : Number(row.unreadCount || 0),
        isMuted,
        isBlocked: Boolean(Number(row.isBlocked || 0))
      };
    });
    res.json({ conversations, unreadCount: await unreadMessageCountFor(me) });
  } catch {
    res.status(500).json({ error: 'تعذر تحميل المحادثات الآن.' });
  }
});

app.get('/api/messages/unread-count', requireUser, async (req, res) => {
  try {
    res.json({ unreadCount: await unreadMessageCountFor(req.currentUser.id) });
  } catch {
    res.status(500).json({ error: 'تعذر تحميل عدد الرسائل الآن.' });
  }
});

export async function markConversationRead(db, recipientId, senderId) {
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    await connection.execute(
      'UPDATE direct_messages SET read_at = NOW() WHERE sender_id = ? AND recipient_id = ? AND read_at IS NULL',
      [senderId, recipientId]
    );
    await connection.execute(
      "UPDATE notifications SET read_at = COALESCE(read_at, NOW()) WHERE recipient_id = ? AND actor_id = ? AND type = 'direct_message' AND read_at IS NULL",
      [recipientId, senderId]
    );
    await connection.commit();
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}

app.get('/api/messages/:username', requireUser, async (req, res) => {
  const username = normalizeUsername(req.params.username);
  const limit = parsePageLimit(req.query?.limit, 30, 50);
  if (limit === null) return res.status(400).json({ error: 'معاملات الترقيم غير صالحة.' });
  const beforeId = req.query?.before ? String(req.query.before) : null;
  if (beforeId && !/^\d{1,20}$/.test(beforeId)) {
    return res.status(400).json({ error: 'معاملات الترقيم غير صالحة.' });
  }
  try {
    const target = await loadProfileTarget(username);
    if (!target) return res.status(404).json({ error: 'هذا المستخدم غير موجود.' });
    if (String(target.id) === String(req.currentUser.id)) {
      return res.status(400).json({ error: 'لا يمكنك مراسلة نفسك.' });
    }
    const me = req.currentUser.id;
    const conditions = ['((dm.sender_id = ? AND dm.recipient_id = ?) OR (dm.sender_id = ? AND dm.recipient_id = ?))'];
    const params = [me, String(target.id), String(target.id), me];
    if (beforeId) {
      conditions.push('dm.id < ?');
      params.push(beforeId);
    }
    const [rows] = await pool.query(
      `SELECT dm.id, dm.sender_id AS senderId, dm.recipient_id AS recipientId,
              dm.content, dm.media_type AS mediaType, dm.media_url AS mediaUrl,
              dm.read_at AS readAt, dm.created_at AS createdAt
       FROM direct_messages dm
       WHERE ${conditions.join(' AND ')}
       ORDER BY dm.id DESC LIMIT ?`,
      [...params, limit + 1]
    );
    if (isBannedUserRow(target) && !rows.length && !beforeId) {
      return res.status(404).json({ error: 'هذا المستخدم غير موجود.' });
    }
    const hasMore = rows.length > limit;
    const pageRows = (hasMore ? rows.slice(0, limit) : rows).reverse();
    // GET (including implicit HEAD) is strictly read-only. The client marks
    // the conversation read through its explicit, same-origin POST below.
    const gate = await directMessageGate(me, target);
    res.json({
      user: publicUser(target),
      messages: pageRows.map((row) => mapDirectMessage(row, me)),
      nextBeforeId: hasMore && pageRows.length ? String(pageRows[0].id) : null,
      canSend: !gate.reason,
      sendBlockReason: gate.reason,
      isMuted: gate.relation.isMuted,
      isBlocked: gate.relation.blockedByViewer,
      unreadCount: await unreadMessageCountFor(me)
    });
  } catch {
    res.status(500).json({ error: 'تعذر تحميل المحادثة الآن.' });
  }
});

app.post('/api/messages/:username/read', requireUser, socialActionLimiter, async (req, res) => {
  const username = normalizeUsername(req.params.username);
  try {
    const target = await loadProfileTarget(username);
    if (!target) return res.status(404).json({ error: 'هذا المستخدم غير موجود.' });
    if (String(target.id) === String(req.currentUser.id)) {
      return res.status(400).json({ error: 'لا يمكنك مراسلة نفسك.' });
    }
    await markConversationRead(pool, req.currentUser.id, String(target.id));
    res.json({
      ok: true,
      unreadCount: await unreadMessageCountFor(req.currentUser.id),
      unreadNotificationCount: await unreadNotificationCountFor(req.currentUser.id)
    });
  } catch {
    res.status(500).json({ error: 'تعذر تعليم الرسائل كمقروءة الآن.' });
  }
});

app.post('/api/messages/:username', requireUser, directMessageLimiter, async (req, res) => {
  const username = normalizeUsername(req.params.username);
  const content = String(req.body?.content || '').trim();
  const mediaType = req.body?.mediaType ? String(req.body.mediaType) : null;
  const validationError = validateDirectMessage(content, mediaType);
  if (validationError) return res.status(400).json({ error: validationError });
  let mediaUrl = null;
  let mediaPublicId = null;
  const ownerKey = `user:${req.currentUser.id}`;
  if (mediaType) {
    mediaUrl = String(req.body?.mediaUrl || '').trim();
    mediaPublicId = String(req.body?.mediaPublicId || '').trim();
    if (!mediaUrl || !mediaPublicId) return res.status(400).json({ error: 'اختر ملف الوسائط المطلوب.' });
    if (!mediaProvider()) return res.status(503).json({ error: 'رفع الوسائط غير متاح حاليًا لأن خدمة التخزين غير مُعدّة.' });
    if (!isOwnedMediaAsset(mediaUrl, mediaPublicId, mediaType)) {
      return res.status(400).json({ error: 'رابط الوسائط غير صالح أو لا ينتمي إلى حساب التخزين.' });
    }
    const prepared = await prepareSignedAttachment(mediaPublicId, ownerKey, mediaType)
      .catch(() => ({ ok: false, status: 500, error: 'تعذر التحقق من الوسائط الآن. حاول مجددًا.' }));
    if (!prepared.ok) return res.status(prepared.status).json({ error: prepared.error });
  }
  let connection;
  try {
    const target = await loadProfileTarget(username);
    if (!target) return res.status(404).json({ error: 'هذا المستخدم غير موجود.' });
    const gate = await directMessageGate(req.currentUser.id, target);
    if (gate.reason) return directMessageGateError(res, gate.reason);
    connection = await pool.getConnection();
    await connection.beginTransaction();
    // Re-check bans/blocks/protection under lock so a block or protection
    // change landing mid-send still wins.
    const [lockedUsers] = await connection.query(
      'SELECT id, is_protected AS isProtected, is_banned AS isBanned FROM users WHERE id IN (?, ?) ORDER BY id FOR UPDATE',
      [req.currentUser.id, String(target.id)]
    );
    const lockedTarget = lockedUsers.find((row) => String(row.id) === String(target.id));
    const lockedSender = lockedUsers.find((row) => String(row.id) === String(req.currentUser.id));
    if (!lockedTarget || !lockedSender || isBannedUserRow(lockedSender)) {
      await connection.rollback();
      return res.status(403).json({ error: 'لا يمكن إرسال رسالة الآن.' });
    }
    const [blockRows] = await connection.execute(
      `SELECT blocker_id AS blockerId FROM user_blocks
       WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)`,
      [req.currentUser.id, String(target.id), String(target.id), req.currentUser.id]
    );
    const [followRows] = await connection.execute(
      `SELECT follower_id AS followerId FROM follows
       WHERE status = 'approved'
         AND ((follower_id = ? AND following_id = ?) OR (follower_id = ? AND following_id = ?))`,
      [req.currentUser.id, String(target.id), String(target.id), req.currentUser.id]
    );
    const reason = directMessageBlockReason({
      recipientBanned: isBannedUserRow(lockedTarget),
      blockedBySender: blockRows.some((row) => String(row.blockerId) === String(req.currentUser.id)),
      blockedByRecipient: blockRows.some((row) => String(row.blockerId) === String(target.id)),
      recipientProtected: Boolean(Number(lockedTarget.isProtected)),
      senderApprovedFollower: followRows.some((row) => String(row.followerId) === String(req.currentUser.id)),
      recipientFollowsSender: followRows.some((row) => String(row.followerId) === String(target.id))
    });
    if (reason) {
      await connection.rollback();
      return directMessageGateError(res, reason);
    }
    if (mediaPublicId && !await claimMediaUpload(connection, mediaPublicId, ownerKey, mediaType)) {
      await connection.rollback();
      return res.status(400).json({ error: 'هذه الوسائط لا تتبع حسابك أو سبق استخدامها. ارفع الملف مجددًا.' });
    }
    const [result] = await connection.execute(
      'INSERT INTO direct_messages (sender_id, recipient_id, content, media_type, media_url, media_public_id) VALUES (?, ?, ?, ?, ?, ?)',
      [req.currentUser.id, String(target.id), content, mediaType, mediaUrl, mediaPublicId]
    );
    // Notification carries no message text; insertNotification also
    // suppresses it when the recipient muted or blocked the sender.
    await insertNotification(connection, {
      recipientId: target.id, actorId: req.currentUser.id, type: 'direct_message'
    });
    const [[row]] = await connection.execute(
      `SELECT id, sender_id AS senderId, recipient_id AS recipientId, content,
              media_type AS mediaType, media_url AS mediaUrl, read_at AS readAt,
              created_at AS createdAt FROM direct_messages WHERE id = ?`,
      [String(result.insertId)]
    );
    await connection.commit();
    connection.release();
    connection = null;
    res.status(201).json({ message: mapDirectMessage(row, req.currentUser.id) });
  } catch {
    if (connection) await connection.rollback().catch(() => {});
    res.status(500).json({ error: 'تعذر إرسال الرسالة الآن. حاول مجددًا.' });
  } finally {
    connection?.release();
  }
});

// Delete (unsend) one's own message; the row and its media go for both
// sides. Nobody can delete the other participant's messages.
app.delete('/api/messages/by-id/:id', requireUser, socialActionLimiter, async (req, res) => {
  const messageId = String(req.params.id);
  if (!/^\d{1,20}$/.test(messageId)) return res.status(400).json({ error: 'معرّف الرسالة غير صالح.' });
  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      'SELECT id, sender_id AS senderId, media_type AS mediaType, media_public_id AS mediaPublicId FROM direct_messages WHERE id = ? FOR UPDATE',
      [messageId]
    );
    if (!rows.length) {
      await connection.rollback();
      return res.status(404).json({ error: 'الرسالة غير موجودة.' });
    }
    if (String(rows[0].senderId) !== String(req.currentUser.id)) {
      await connection.rollback();
      return res.status(403).json({ error: 'يمكنك حذف رسائلك فقط.' });
    }
    await connection.execute('DELETE FROM direct_messages WHERE id = ?', [messageId]);
    await connection.commit();
    connection.release();
    connection = null;
    if (rows[0].mediaPublicId) await releaseMediaAsset(rows[0].mediaPublicId, rows[0].mediaType);
    res.json({ ok: true });
  } catch {
    if (connection) await connection.rollback().catch(() => {});
    res.status(500).json({ error: 'تعذر حذف الرسالة الآن.' });
  } finally {
    connection?.release();
  }
});

// --- Communities ---

function mapCommunity(row) {
  return {
    id: String(row.id),
    slug: row.slug,
    name: row.name,
    description: row.description || '',
    visibility: row.visibility,
    isHidden: Boolean(Number(row.isHidden || 0)),
    owner: row.ownerUsername
      ? { id: String(row.ownerId), username: row.ownerUsername, displayName: row.ownerDisplayName }
      : null,
    memberCount: row.memberCount == null ? null : Number(row.memberCount),
    postCount: row.postCount == null ? null : Number(row.postCount),
    viewerRole: row.viewerRole || null,
    viewerStatus: row.viewerStatus || null,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt
  };
}

async function loadCommunityRow(slug, viewerId, executor = pool) {
  const [rows] = await executor.query(
    `SELECT c.id, c.slug, c.name, c.description, c.visibility,
            c.is_hidden AS isHidden, c.owner_id AS ownerId, c.created_at AS createdAt,
            ou.username AS ownerUsername, ou.display_name AS ownerDisplayName,
            (SELECT COUNT(*) FROM community_members mc
              WHERE mc.community_id = c.id AND mc.status = 'approved') AS memberCount,
            (SELECT COUNT(*) FROM posts pc
              WHERE pc.community_id = c.id AND pc.parent_post_id IS NULL AND pc.is_hidden = 0) AS postCount,
            vm.role AS viewerRole, vm.status AS viewerStatus
     FROM communities c
     JOIN users ou ON ou.id = c.owner_id
     LEFT JOIN community_members vm ON vm.community_id = c.id AND vm.user_id = ?
     WHERE c.slug = ?`,
    [viewerId || null, slug]
  );
  return rows[0] || null;
}

async function searchCommunities(viewer, query, limit = 20) {
  const like = `%${escapeLikePattern(query)}%`;
  const [rows] = await pool.query(
    `SELECT c.id, c.slug, c.name, c.description, c.visibility,
            c.is_hidden AS isHidden, c.owner_id AS ownerId, c.created_at AS createdAt,
            ou.username AS ownerUsername, ou.display_name AS ownerDisplayName,
            (SELECT COUNT(*) FROM community_members mc
              WHERE mc.community_id = c.id AND mc.status = 'approved') AS memberCount,
            NULL AS postCount, vm.role AS viewerRole, vm.status AS viewerStatus
     FROM communities c
     JOIN users ou ON ou.id = c.owner_id
     LEFT JOIN community_members vm ON vm.community_id = c.id AND vm.user_id = ?
     WHERE c.is_hidden = 0
       AND (c.name LIKE ? ESCAPE '\\\\' OR c.slug LIKE ? ESCAPE '\\\\')
       AND (c.visibility = 'public' OR vm.status IN ('approved', 'pending', 'invited'))
     ORDER BY (c.slug = ?) DESC, c.name ASC, c.id ASC LIMIT ?`,
    [viewer.userId || null, like, like, String(query).toLowerCase(), limit]
  );
  return rows.map((row) => mapCommunity(row));
}

async function deleteCommunityCascade(communityId) {
  let connection;
  const media = [];
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      'SELECT id FROM communities WHERE id = ? FOR UPDATE',
      [String(communityId)]
    );
    if (!rows.length) {
      await connection.rollback();
      return { ok: false };
    }
    const [postRows] = await connection.execute(
      'SELECT id FROM posts WHERE community_id = ?',
      [String(communityId)]
    );
    const removed = await deletePostSubtree(connection, postRows.map((row) => row.id));
    for (const row of removed) media.push(...(row.mediaList || []));
    await connection.execute('DELETE FROM communities WHERE id = ?', [String(communityId)]);
    await connection.commit();
    connection.release();
    connection = null;
    for (const item of media) await releaseMediaAsset(item.publicId, item.type);
    return { ok: true };
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection?.release();
  }
}

app.get('/api/communities', async (req, res) => {
  try {
    const viewer = await loadViewer(req);
    const query = String(req.query?.q || '').trim().slice(0, 100);
    let communities;
    if (query) {
      communities = await searchCommunities(viewer, query, 50);
    } else {
      const [rows] = await pool.query(
        `SELECT c.id, c.slug, c.name, c.description, c.visibility,
                c.is_hidden AS isHidden, c.owner_id AS ownerId, c.created_at AS createdAt,
                ou.username AS ownerUsername, ou.display_name AS ownerDisplayName,
                (SELECT COUNT(*) FROM community_members mc
                  WHERE mc.community_id = c.id AND mc.status = 'approved') AS memberCount,
                NULL AS postCount, vm.role AS viewerRole, vm.status AS viewerStatus
         FROM communities c
         JOIN users ou ON ou.id = c.owner_id
         LEFT JOIN community_members vm ON vm.community_id = c.id AND vm.user_id = ?
         WHERE c.visibility = 'public' AND c.is_hidden = 0
         ORDER BY memberCount DESC, c.created_at DESC, c.id DESC LIMIT 100`,
        [viewer.userId || null]
      );
      communities = rows.map((row) => mapCommunity(row));
    }
    let mine = [];
    if (viewer.userId) {
      const [rows] = await pool.query(
        `SELECT c.id, c.slug, c.name, c.description, c.visibility,
                c.is_hidden AS isHidden, c.owner_id AS ownerId, c.created_at AS createdAt,
                ou.username AS ownerUsername, ou.display_name AS ownerDisplayName,
                (SELECT COUNT(*) FROM community_members mc
                  WHERE mc.community_id = c.id AND mc.status = 'approved') AS memberCount,
                NULL AS postCount, vm.role AS viewerRole, vm.status AS viewerStatus
         FROM community_members vm
         JOIN communities c ON c.id = vm.community_id
         JOIN users ou ON ou.id = c.owner_id
         WHERE vm.user_id = ? AND vm.status IN ('approved', 'pending', 'invited')
         ORDER BY vm.status = 'approved' DESC, c.name ASC LIMIT 100`,
        [viewer.userId]
      );
      mine = rows.map((row) => mapCommunity(row));
    }
    res.json({ communities, mine });
  } catch {
    res.status(500).json({ error: 'تعذر تحميل المجتمعات الآن.' });
  }
});

app.post('/api/communities', requireUser, communityCreateLimiter, async (req, res) => {
  const input = validateCommunityInput(req.body || {});
  if (input.error) return res.status(400).json({ error: input.error });
  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [result] = await connection.execute(
      'INSERT INTO communities (slug, name, description, visibility, owner_id) VALUES (?, ?, ?, ?, ?)',
      [input.slug, input.name, input.description || null, input.visibility, req.currentUser.id]
    );
    await connection.execute(
      "INSERT INTO community_members (community_id, user_id, role, status) VALUES (?, ?, 'owner', 'approved')",
      [String(result.insertId), req.currentUser.id]
    );
    await connection.commit();
    connection.release();
    connection = null;
    const row = await loadCommunityRow(input.slug, req.currentUser.id);
    res.status(201).json({ community: mapCommunity(row) });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    if (error?.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'معرّف المجتمع مستخدم من قبل. اختر معرّفًا آخر.' });
    }
    res.status(500).json({ error: 'تعذر إنشاء المجتمع الآن. حاول مجددًا.' });
  } finally {
    connection?.release();
  }
});

app.get('/api/communities/:slug', async (req, res) => {
  const slug = validateCommunitySlug(req.params.slug);
  if (!slug) return res.status(404).json({ error: 'المجتمع غير موجود.' });
  const page = parsePostPageParams(req, 20, 50);
  if (!page) return res.status(400).json({ error: 'معاملات الترقيم غير صالحة.' });
  try {
    const viewer = await loadViewer(req);
    const row = await loadCommunityRow(slug, viewer.userId);
    if (!row || (Number(row.isHidden) && !viewer.isAdmin)) {
      return res.status(404).json({ error: 'المجتمع غير موجود.' });
    }
    const isMember = row.viewerStatus === 'approved';
    const canView = canViewCommunity({
      visibility: row.visibility, isHidden: Boolean(Number(row.isHidden)),
      isMember, isAdmin: viewer.isAdmin
    });
    const community = mapCommunity(row);
    if (!canView) {
      // Private community for non-members: identity for the join request
      // only — no posts, members, or counts.
      return res.json({
        community: { ...community, memberCount: null, postCount: null },
        posts: [], nextCursor: null, members: [], requests: [], bannedMembers: [],
        canViewContent: false, viewer: viewer.user, admin: viewer.isAdmin
      });
    }
    const { posts, nextCursor } = await loadPostsWithOptions(page.limit, {
      cursor: page.cursor, communityScope: 'specific', communityId: row.id, viewer
    });
    let members = [];
    let requests = [];
    let bannedMembers = [];
    if (!page.cursor) {
      const [memberRows] = await pool.query(
        `SELECT u.id, u.username, u.display_name AS displayName, u.avatar_url AS avatarUrl,
                u.is_protected AS isProtected, cm.role, cm.created_at AS joinedAt
         FROM community_members cm JOIN users u ON u.id = cm.user_id
         WHERE cm.community_id = ? AND cm.status = 'approved' AND u.is_banned = 0
         ORDER BY FIELD(cm.role, 'owner', 'moderator', 'member'), cm.created_at ASC LIMIT 200`,
        [String(row.id)]
      );
      members = memberRows.map((member) => ({
        user: publicUser(member),
        role: member.role,
        roleLabel: communityRoleLabel(member.role),
        joinedAt: member.joinedAt instanceof Date ? member.joinedAt.toISOString() : member.joinedAt
      }));
      const isModerator = isMember && ['owner', 'moderator'].includes(row.viewerRole);
      if (isModerator || viewer.isAdmin) {
        const [requestRows] = await pool.query(
          `SELECT u.id, u.username, u.display_name AS displayName, u.avatar_url AS avatarUrl,
                  u.is_protected AS isProtected, cm.created_at AS requestedAt
           FROM community_members cm JOIN users u ON u.id = cm.user_id
           WHERE cm.community_id = ? AND cm.status = 'pending' AND u.is_banned = 0
           ORDER BY cm.created_at ASC LIMIT 200`,
          [String(row.id)]
        );
        requests = requestRows.map((request) => ({
          user: publicUser(request),
          requestedAt: request.requestedAt instanceof Date ? request.requestedAt.toISOString() : request.requestedAt
        }));
        const [bannedRows] = await pool.query(
          `SELECT u.id, u.username, u.display_name AS displayName, u.avatar_url AS avatarUrl,
                  u.is_protected AS isProtected
           FROM community_members cm JOIN users u ON u.id = cm.user_id
           WHERE cm.community_id = ? AND cm.status = 'banned'
           ORDER BY cm.updated_at DESC LIMIT 200`,
          [String(row.id)]
        );
        bannedMembers = bannedRows.map((member) => ({ user: publicUser(member) }));
      }
    }
    res.json({
      community, posts, nextCursor, members, requests, bannedMembers,
      canViewContent: true, viewer: viewer.user, admin: viewer.isAdmin
    });
  } catch {
    res.status(500).json({ error: 'تعذر تحميل المجتمع الآن.' });
  }
});

async function loadCommunityForAction(req, res, { moderator = false, owner = false } = {}) {
  const slug = validateCommunitySlug(req.params.slug);
  if (!slug) {
    res.status(404).json({ error: 'المجتمع غير موجود.' });
    return null;
  }
  const row = await loadCommunityRow(slug, req.currentUser.id);
  if (!row || Number(row.isHidden)) {
    res.status(404).json({ error: 'المجتمع غير موجود.' });
    return null;
  }
  if (owner && !(row.viewerStatus === 'approved' && row.viewerRole === 'owner')) {
    res.status(403).json({ error: 'هذا الإجراء لمالك المجتمع فقط.' });
    return null;
  }
  if (moderator && !(row.viewerStatus === 'approved' && ['owner', 'moderator'].includes(row.viewerRole))) {
    res.status(403).json({ error: 'هذا الإجراء لمالك المجتمع ومشرفيه فقط.' });
    return null;
  }
  return row;
}

app.post('/api/communities/:slug/join', requireUser, socialActionLimiter, async (req, res) => {
  try {
    const row = await loadCommunityForAction(req, res);
    if (!row) return;
    if (row.viewerStatus === 'banned') {
      return res.status(403).json({ error: 'أنت محظور من هذا المجتمع، فلا يمكنك الانضمام إليه.' });
    }
    if (row.viewerStatus === 'approved') {
      return res.json({ status: 'approved', role: row.viewerRole });
    }
    const ownerRelation = await relationState(req.currentUser.id, row.ownerId);
    if (ownerRelation.blocksViewer) return res.status(404).json({ error: 'المجتمع غير موجود.' });
    if (ownerRelation.blockedByViewer) {
      return res.status(403).json({ error: 'أنت حاظر مالك هذا المجتمع. ألغِ الحظر أولًا إن أردت الانضمام.' });
    }
    const nextStatus = row.viewerStatus === 'invited' || row.visibility === 'public'
      ? 'approved' : 'pending';
    await pool.execute(
      `INSERT INTO community_members (community_id, user_id, role, status) VALUES (?, ?, 'member', ?)
       ON DUPLICATE KEY UPDATE status = IF(status = 'banned', status, VALUES(status))`,
      [String(row.id), req.currentUser.id, nextStatus]
    );
    const updated = await loadCommunityRow(row.slug, req.currentUser.id);
    res.json({ status: updated.viewerStatus, role: updated.viewerRole });
  } catch {
    res.status(500).json({ error: 'تعذر تحديث عضويتك الآن.' });
  }
});

app.post('/api/communities/:slug/leave', requireUser, socialActionLimiter, async (req, res) => {
  try {
    const row = await loadCommunityForAction(req, res);
    if (!row) return;
    if (row.viewerStatus === 'approved' && row.viewerRole === 'owner') {
      return res.status(400).json({ error: 'مالك المجتمع لا يغادر مباشرة: انقل الملكية إلى عضو أو احذف المجتمع.' });
    }
    await pool.execute(
      "DELETE FROM community_members WHERE community_id = ? AND user_id = ? AND status <> 'banned'",
      [String(row.id), req.currentUser.id]
    );
    res.json({ ok: true, status: null });
  } catch {
    res.status(500).json({ error: 'تعذر مغادرة المجتمع الآن.' });
  }
});

app.post('/api/communities/:slug/invite', requireUser, socialActionLimiter, async (req, res) => {
  const username = normalizeUsername(req.body?.username);
  if (!USERNAME_PATTERN.test(username)) {
    return res.status(400).json({ error: 'اكتب اسم مستخدم صالحًا للدعوة.' });
  }
  try {
    const row = await loadCommunityForAction(req, res, { moderator: true });
    if (!row) return;
    const target = await loadProfileTarget(username);
    if (!target || isBannedUserRow(target)) {
      return res.status(404).json({ error: 'هذا المستخدم غير موجود.' });
    }
    const relation = await relationState(req.currentUser.id, target.id);
    if (relation.blocksViewer || relation.blockedByViewer) {
      return res.status(403).json({ error: 'لا يمكن دعوة هذا الحساب.' });
    }
    const [existing] = await pool.execute(
      'SELECT status FROM community_members WHERE community_id = ? AND user_id = ?',
      [String(row.id), String(target.id)]
    );
    if (existing[0]?.status === 'approved') {
      return res.status(409).json({ error: 'هذا المستخدم عضو في المجتمع أصلًا.' });
    }
    if (existing[0]?.status === 'banned') {
      return res.status(409).json({ error: 'هذا المستخدم محظور من المجتمع. ألغِ حظره أولًا.' });
    }
    if (existing[0]?.status === 'pending') {
      return res.status(409).json({ error: 'لدى هذا المستخدم طلب انضمام معلّق. وافق عليه من طلبات الانضمام.' });
    }
    await pool.execute(
      `INSERT INTO community_members (community_id, user_id, role, status) VALUES (?, ?, 'member', 'invited')
       ON DUPLICATE KEY UPDATE status = 'invited'`,
      [String(row.id), String(target.id)]
    );
    res.status(201).json({ ok: true, username: target.username, status: 'invited' });
  } catch {
    res.status(500).json({ error: 'تعذر إرسال الدعوة الآن.' });
  }
});

app.post('/api/communities/:slug/requests/:userId/:action', requireUser, socialActionLimiter, async (req, res) => {
  const targetId = String(req.params.userId);
  const action = String(req.params.action);
  if (!/^\d{1,20}$/.test(targetId) || !['approve', 'reject'].includes(action)) {
    return res.status(400).json({ error: 'طلب غير صالح.' });
  }
  try {
    const row = await loadCommunityForAction(req, res, { moderator: true });
    if (!row) return;
    if (action === 'approve') {
      const [updated] = await pool.execute(
        "UPDATE community_members SET status = 'approved' WHERE community_id = ? AND user_id = ? AND status = 'pending'",
        [String(row.id), targetId]
      );
      if (!updated.affectedRows) return res.status(404).json({ error: 'طلب الانضمام غير موجود.' });
    } else {
      const [deleted] = await pool.execute(
        "DELETE FROM community_members WHERE community_id = ? AND user_id = ? AND status = 'pending'",
        [String(row.id), targetId]
      );
      if (!deleted.affectedRows) return res.status(404).json({ error: 'طلب الانضمام غير موجود.' });
    }
    res.json({ ok: true, status: action === 'approve' ? 'approved' : null });
  } catch {
    res.status(500).json({ error: 'تعذر حسم طلب الانضمام الآن.' });
  }
});

app.post('/api/communities/:slug/members/:userId/role', requireUser, socialActionLimiter, async (req, res) => {
  const targetId = String(req.params.userId);
  const role = String(req.body?.role || '');
  if (!/^\d{1,20}$/.test(targetId) || !['moderator', 'member'].includes(role)) {
    return res.status(400).json({ error: 'الدور المطلوب غير صالح.' });
  }
  try {
    const row = await loadCommunityForAction(req, res, { owner: true });
    if (!row) return;
    const [updated] = await pool.execute(
      "UPDATE community_members SET role = ? WHERE community_id = ? AND user_id = ? AND status = 'approved' AND role <> 'owner'",
      [role, String(row.id), targetId]
    );
    if (!updated.affectedRows) return res.status(404).json({ error: 'العضو غير موجود.' });
    res.json({ ok: true, role });
  } catch {
    res.status(500).json({ error: 'تعذر تحديث دور العضو الآن.' });
  }
});

app.post('/api/communities/:slug/transfer', requireUser, socialActionLimiter, async (req, res) => {
  const targetId = String(req.body?.userId || '');
  if (!/^\d{1,20}$/.test(targetId)) return res.status(400).json({ error: 'معرّف العضو غير صالح.' });
  let connection;
  try {
    const row = await loadCommunityForAction(req, res, { owner: true });
    if (!row) return;
    if (targetId === String(req.currentUser.id)) {
      return res.status(400).json({ error: 'أنت مالك المجتمع أصلًا.' });
    }
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [communityRows] = await connection.execute(
      'SELECT id, owner_id AS ownerId FROM communities WHERE id = ? FOR UPDATE',
      [String(row.id)]
    );
    if (!communityRows.length || String(communityRows[0].ownerId) !== String(req.currentUser.id)) {
      await connection.rollback();
      return res.status(403).json({ error: 'هذا الإجراء لمالك المجتمع فقط.' });
    }
    const [targetRows] = await connection.execute(
      "SELECT role FROM community_members WHERE community_id = ? AND user_id = ? AND status = 'approved' FOR UPDATE",
      [String(row.id), targetId]
    );
    if (!targetRows.length) {
      await connection.rollback();
      return res.status(404).json({ error: 'انقل الملكية إلى عضو معتمد في المجتمع.' });
    }
    await connection.execute(
      "UPDATE community_members SET role = 'moderator' WHERE community_id = ? AND user_id = ?",
      [String(row.id), req.currentUser.id]
    );
    await connection.execute(
      "UPDATE community_members SET role = 'owner' WHERE community_id = ? AND user_id = ?",
      [String(row.id), targetId]
    );
    await connection.execute(
      'UPDATE communities SET owner_id = ? WHERE id = ?',
      [targetId, String(row.id)]
    );
    await connection.commit();
    res.json({ ok: true, ownerId: targetId });
  } catch {
    if (connection) await connection.rollback().catch(() => {});
    res.status(500).json({ error: 'تعذر نقل الملكية الآن.' });
  } finally {
    connection?.release();
  }
});

app.post('/api/communities/:slug/members/:userId/:action', requireUser, socialActionLimiter, async (req, res) => {
  const targetId = String(req.params.userId);
  const action = String(req.params.action);
  if (!/^\d{1,20}$/.test(targetId) || !['remove', 'ban', 'unban'].includes(action)) {
    return res.status(400).json({ error: 'إجراء غير صالح.' });
  }
  try {
    const row = await loadCommunityForAction(req, res, { moderator: true });
    if (!row) return;
    if (targetId === String(req.currentUser.id)) {
      return res.status(400).json({ error: 'لا يمكنك تنفيذ هذا الإجراء على نفسك.' });
    }
    const [targetRows] = await pool.execute(
      'SELECT role, status FROM community_members WHERE community_id = ? AND user_id = ?',
      [String(row.id), targetId]
    );
    if (!targetRows.length) return res.status(404).json({ error: 'العضو غير موجود.' });
    if (!canModerateCommunityMember(row.viewerRole, targetRows[0].role)) {
      return res.status(403).json({ error: 'لا يمكنك إدارة هذا العضو بصلاحياتك الحالية.' });
    }
    if (action === 'remove') {
      await pool.execute(
        "DELETE FROM community_members WHERE community_id = ? AND user_id = ? AND status <> 'banned'",
        [String(row.id), targetId]
      );
    } else if (action === 'ban') {
      await pool.execute(
        "UPDATE community_members SET status = 'banned', role = 'member' WHERE community_id = ? AND user_id = ?",
        [String(row.id), targetId]
      );
    } else {
      const [deleted] = await pool.execute(
        "DELETE FROM community_members WHERE community_id = ? AND user_id = ? AND status = 'banned'",
        [String(row.id), targetId]
      );
      if (!deleted.affectedRows) return res.status(404).json({ error: 'هذا المستخدم غير محظور من المجتمع.' });
    }
    res.json({ ok: true, action });
  } catch {
    res.status(500).json({ error: 'تعذر تنفيذ الإجراء الآن.' });
  }
});

app.post('/api/communities/:slug/posts/:postId/hide', requireUser, socialActionLimiter, async (req, res) => {
  const postId = String(req.params.postId);
  if (!/^\d{1,20}$/.test(postId)) return res.status(400).json({ error: 'معرّف المنشور غير صالح.' });
  let connection;
  try {
    const row = await loadCommunityForAction(req, res, { moderator: true });
    if (!row) return;
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [updated] = await connection.execute(
      'UPDATE posts SET is_hidden = 1 WHERE id = ? AND community_id = ?',
      [postId, String(row.id)]
    );
    if (!updated.affectedRows) {
      const [existing] = await connection.execute(
        'SELECT id FROM posts WHERE id = ? AND community_id = ?',
        [postId, String(row.id)]
      );
      if (!existing.length) {
        await connection.rollback();
        return res.status(404).json({ error: 'المنشور غير موجود في هذا المجتمع.' });
      }
    }
    await insertAudit(connection, {
      actor: `user:${req.currentUser.id}`,
      action: 'community.post.hide',
      targetType: 'post',
      targetId: postId
    });
    await connection.commit();
    res.json({ ok: true, id: postId, isHidden: true });
  } catch {
    if (connection) await connection.rollback().catch(() => {});
    res.status(500).json({ error: 'تعذر إخفاء المنشور الآن.' });
  } finally {
    connection?.release();
  }
});

app.delete('/api/communities/:slug', requireUser, socialActionLimiter, async (req, res) => {
  try {
    const row = await loadCommunityForAction(req, res, { owner: true });
    if (!row) return;
    const result = await deleteCommunityCascade(row.id);
    if (!result.ok) return res.status(404).json({ error: 'المجتمع غير موجود.' });
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'تعذر حذف المجتمع الآن.' });
  }
});

// Admin community oversight: list, hide/unhide, delete. Message content
// is never exposed here.
app.get('/api/admin/communities', requireAdmin, async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT c.id, c.slug, c.name, c.description, c.visibility,
              c.is_hidden AS isHidden, c.owner_id AS ownerId, c.created_at AS createdAt,
              ou.username AS ownerUsername, ou.display_name AS ownerDisplayName,
              (SELECT COUNT(*) FROM community_members mc
                WHERE mc.community_id = c.id AND mc.status = 'approved') AS memberCount,
              (SELECT COUNT(*) FROM posts pc WHERE pc.community_id = c.id) AS postCount,
              NULL AS viewerRole, NULL AS viewerStatus
       FROM communities c JOIN users ou ON ou.id = c.owner_id
       ORDER BY c.created_at DESC, c.id DESC LIMIT 200`
    );
    res.json({ communities: rows.map((row) => mapCommunity(row)) });
  } catch {
    res.status(500).json({ error: 'تعذر تحميل المجتمعات الآن.' });
  }
});

app.patch('/api/admin/communities/:id/hidden', requireAdmin, async (req, res) => {
  const communityId = String(req.params.id);
  if (!/^\d{1,20}$/.test(communityId)) return res.status(400).json({ error: 'معرّف المجتمع غير صالح.' });
  if (typeof req.body?.hidden !== 'boolean') return res.status(400).json({ error: 'قيمة الإخفاء غير صالحة.' });
  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [updated] = await connection.execute(
      'UPDATE communities SET is_hidden = ? WHERE id = ?',
      [req.body.hidden ? 1 : 0, communityId]
    );
    if (!updated.affectedRows) {
      const [existing] = await connection.execute('SELECT id FROM communities WHERE id = ?', [communityId]);
      if (!existing.length) {
        await connection.rollback();
        return res.status(404).json({ error: 'المجتمع غير موجود.' });
      }
    }
    await insertAudit(connection, {
      actor: 'admin',
      action: req.body.hidden ? 'community.hide' : 'community.unhide',
      targetType: 'community',
      targetId: communityId,
      reason: validateReportReason(req.body?.reason)
    });
    await connection.commit();
    res.json({ ok: true, id: communityId, isHidden: req.body.hidden });
  } catch {
    if (connection) await connection.rollback().catch(() => {});
    res.status(500).json({ error: 'تعذر تحديث ظهور المجتمع الآن.' });
  } finally {
    connection?.release();
  }
});

app.delete('/api/admin/communities/:id', requireAdmin, async (req, res) => {
  const communityId = String(req.params.id);
  if (!/^\d{1,20}$/.test(communityId)) return res.status(400).json({ error: 'معرّف المجتمع غير صالح.' });
  try {
    const result = await deleteCommunityCascade(communityId);
    if (!result.ok) return res.status(404).json({ error: 'المجتمع غير موجود.' });
    await insertAudit(pool, {
      actor: 'admin', action: 'community.delete', targetType: 'community', targetId: communityId
    }).catch(() => {});
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'تعذر حذف المجتمع الآن.' });
  }
});

// Full text for one post; list responses carry excerpts only. Hidden posts
// and banned authors' posts stay visible to their owner and the admin. The
// same loader backs the single post page at /p/:id. Replies resolve through
// the same path: the whole ancestor chain must be visible, and the direct
// parent is returned as context for the reply page.
async function loadSinglePost(req, postId, viewerOverride = null) {
  if (!/^\d{1,20}$/.test(String(postId))) return null;
  const viewer = viewerOverride || await loadViewer(req);
  const select = postSelectSql(viewer, { countAllReplies: viewer.isAdmin });
  const selectSql = `SELECT ${select.sql}
     FROM posts p
     LEFT JOIN users u ON u.id = p.author_id
     WHERE p.id = ?`;
  const queryOne = async (id) => {
    const [rows] = await pool.query(selectSql, [...select.params, String(id)]);
    return rows[0] || null;
  };
  const row = await queryOne(postId);
  if (!row) return null;
  const ownerOf = (r) => Boolean(viewer.userId && r.authorId != null && String(viewer.userId) === String(r.authorId));
  const isOwner = ownerOf(row);
  // Walk the ancestor chain (bounded; replies nest one level per reply).
  // Every link must be visible: hidden, banned, or protected-without-
  // approval anywhere above hides the whole branch.
  const chainRows = [row];
  let parentRow = null;
  let cursorId = row.parentPostId;
  for (let depth = 0; cursorId != null && depth < 100; depth += 1) {
    const ancestor = await queryOne(cursorId);
    if (!ancestor) {
      return viewer.isAdmin ? finishSinglePost(row, null, isOwner, viewer) : null;
    }
    if (!parentRow) parentRow = ancestor;
    chainRows.push(ancestor);
    cursorId = ancestor.parentPostId;
  }
  if (cursorId != null) return null;
  const chain = [];
  for (const link of chainRows) {
    chain.push({
      ...link,
      authorBlockedEither: (Number(link.authorBlockedByViewer || 0) || Number(link.authorBlocksViewer || 0)) ? 1 : 0,
      isOwner: ownerOf(link),
      isApprovedFollower: Number(link.authorProtected)
        ? await approvedFollowerOf(viewer.userId, link.authorId)
        : false
    });
  }
  if (!isPostChainVisibleTo(chain, { isAdmin: viewer.isAdmin, ignoreMute: Boolean(viewer.ignoreMute) })) return null;
  return finishSinglePost(row, parentRow, isOwner, viewer);
}

async function finishSinglePost(row, parentRow, isOwner, viewer) {
  const [post] = await enrichPosts([row], viewer, { excerpt: false });
  let parentHashtags = [];
  let parentMentions = [];
  if (parentRow) {
    const [tagRows] = await pool.query(
      `SELECT h.tag FROM post_hashtags ph JOIN hashtags h ON h.id = ph.hashtag_id
       WHERE ph.post_id = ? ORDER BY h.id`,
      [String(parentRow.id)]
    );
    parentHashtags = tagRows.map((tagRow) => tagRow.tag);
    parentMentions = (await resolveMentionUsers(parentRow.content)).map((user) => user.username);
  }
  post.parent = parentRow
    ? {
        id: String(parentRow.id),
        type: parentRow.type,
        content: excerptContent(parentRow.content, 300).text,
        hashtags: parentHashtags,
        mentions: parentMentions,
        isHidden: Boolean(Number(parentRow.isHidden)),
        author: parentRow.authorUsername
          ? { id: String(parentRow.authorId), username: parentRow.authorUsername, displayName: parentRow.authorDisplayName }
          : null
      }
    : null;
  return { post, isOwner, isAdmin: viewer.isAdmin, viewer };
}

// --- Media gateway route ---
// Every referencing row for one stored asset, found by the SHA-256 ref the
// serializers emitted. Post references carry their ancestor chain twice:
// evaluated for this viewer and for an anonymous visitor.
async function loadMediaReferences(ref, viewer) {
  const references = [];
  const [avatarRows] = await pool.query(
    `SELECT avatar_url AS storedUrl, COALESCE(is_banned, 0) AS ownerBanned
     FROM users WHERE avatar_url IS NOT NULL AND SHA2(avatar_url, 256) = ?`,
    [ref]
  );
  for (const row of avatarRows) {
    references.push({ kind: 'avatar', storedUrl: row.storedUrl, mediaType: 'image', ownerBanned: Boolean(Number(row.ownerBanned)) });
  }
  const [dmRows] = await pool.query(
    `SELECT sender_id AS senderId, recipient_id AS recipientId,
            media_url AS storedUrl, media_type AS mediaType
     FROM direct_messages WHERE media_url IS NOT NULL AND SHA2(media_url, 256) = ?`,
    [ref]
  );
  for (const row of dmRows) {
    references.push({
      kind: 'dm', storedUrl: row.storedUrl, mediaType: row.mediaType,
      senderId: row.senderId, recipientId: row.recipientId
    });
  }
  const [postRows] = await pool.query(
    `SELECT id AS postId, media_url AS storedUrl, post_type AS mediaType
     FROM posts WHERE media_url IS NOT NULL AND SHA2(media_url, 256) = ?
     UNION ALL
     SELECT post_id AS postId, media_url AS storedUrl, media_type AS mediaType
     FROM post_media WHERE SHA2(media_url, 256) = ?`,
    [ref, ref]
  );
  const seenPosts = new Set();
  for (const row of postRows) {
    const postId = String(row.postId);
    if (seenPosts.has(postId)) continue;
    seenPosts.add(postId);
    const chain = await loadMediaPostChain(postId, viewer, false);
    const publicChain = await loadMediaPostChain(postId, { user: null, userId: null, isAdmin: false }, true);
    references.push({ kind: 'post', storedUrl: row.storedUrl, mediaType: row.mediaType, chain, publicChain });
  }
  return references;
}

async function loadMediaPostChain(postId, viewer, anonymous) {
  const select = postSelectSql(viewer);
  const queryOne = async (id) => {
    const [rows] = await pool.query(
      `SELECT ${select.sql} FROM posts p LEFT JOIN users u ON u.id = p.author_id WHERE p.id = ?`,
      [...select.params, String(id)]
    );
    return rows[0] || null;
  };
  const row = await queryOne(postId);
  if (!row) return null;
  const chainRows = [row];
  let cursorId = row.parentPostId;
  for (let depth = 0; cursorId != null && depth < 100; depth += 1) {
    const ancestor = await queryOne(cursorId);
    if (!ancestor) return viewer.isAdmin ? chainRows : null;
    chainRows.push(ancestor);
    cursorId = ancestor.parentPostId;
  }
  if (cursorId != null) return null;
  const chain = [];
  for (const link of chainRows) {
    chain.push({
      ...link,
      authorBlockedEither: (Number(link.authorBlockedByViewer || 0) || Number(link.authorBlocksViewer || 0)) ? 1 : 0,
      isOwner: !anonymous && Boolean(viewer.userId && link.authorId != null && String(viewer.userId) === String(link.authorId)),
      isApprovedFollower: !anonymous && Number(link.authorProtected)
        ? await approvedFollowerOf(viewer.userId, link.authorId)
        : false
    });
  }
  return chain;
}

// Opens stored media only for a holder who may see the referencing
// content. Unauthorized and unknown refs answer the same 404, so the
// gateway never confirms that a protected asset exists.
app.get('/media/:ref', mediaLimiter, async (req, res) => {
  const ref = String(req.params.ref || '');
  const variant = String(req.query?.v || 'orig');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (!/^[0-9a-f]{64}$/.test(ref) || !MEDIA_GATEWAY_VARIANTS.includes(variant)) {
    res.setHeader('Cache-Control', 'private, no-store');
    return res.status(404).json({ error: 'الوسائط غير موجودة.' });
  }
  try {
    const viewer = await loadViewer(req);
    const references = await loadMediaReferences(ref, viewer);
    const decision = decideMediaAccess(references, viewer);
    if (!decision.allowed) {
      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(404).json({ error: 'الوسائط غير موجودة.' });
    }
    const { storedUrl, mediaType } = decision.reference;
    res.setHeader('Cache-Control', decision.isPublic ? 'public, max-age=300' : 'private, no-store');
    // R2: hand the authorized browser a signed GET that expires in
    // 120 seconds; range requests and video seeking stay native.
    const r2Key = r2KeyFromStoredUrl(storedUrl);
    if (r2Key) {
      if (variant === 'poster') return res.status(404).json({ error: 'الوسائط غير موجودة.' });
      const signed = r2PresignedGetUrl({ key: r2Key, expiresSec: 120 });
      if (!signed) return res.status(503).json({ error: 'تعذر تحميل الوسائط الآن.' });
      return res.redirect(302, signed);
    }
    // Cloudinary legacy assets have no signed delivery for public upload
    // URLs, so the gateway proxies the bytes itself and the storage link
    // never reaches the client. Only this blog's own folder is proxied.
    let parsed = null;
    try { parsed = new URL(String(storedUrl)); } catch { parsed = null; }
    const ownedCloudinary = parsed
      && parsed.protocol === 'https:'
      && parsed.hostname === 'res.cloudinary.com'
      && /^\/[^/]+\/(image|video)\/upload\/(?:v\d+\/)?3bot-blog\/posts\/[^/]+$/.test(parsed.pathname);
    if (!ownedCloudinary) {
      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(404).json({ error: 'الوسائط غير موجودة.' });
    }
    const type = mediaType === 'video' ? 'video' : 'image';
    const upstreamUrl = variant === 'poster'
      ? cloudinaryPosterUrl(storedUrl)
      : variant === 'display'
        ? cloudinaryDisplayUrl(storedUrl, type, type === 'video' ? 1280 : 1200)
        : variant === 'avatar'
          ? cloudinaryDisplayUrl(storedUrl, 'image', 320)
          : variant === 'avatar-sm'
            ? cloudinaryDisplayUrl(storedUrl, 'image', 160)
            : storedUrl;
    if (!upstreamUrl) return res.status(404).json({ error: 'الوسائط غير موجودة.' });
    const upstream = await fetch(upstreamUrl, {
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: req.get('range') ? { Range: req.get('range') } : {},
      signal: AbortSignal.timeout(120000)
    }).catch(() => null);
    if (!upstream || (!upstream.ok && upstream.status !== 416)) {
      return res.status(502).json({ error: 'تعذر تحميل الوسائط الآن.' });
    }
    for (const header of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag']) {
      const value = upstream.headers.get(header);
      if (value) res.setHeader(header, value);
    }
    res.status(upstream.status);
    if (req.method === 'HEAD' || !upstream.body) return res.end();
    const { Readable } = await import('node:stream');
    const stream = Readable.fromWeb(upstream.body);
    req.on('close', () => stream.destroy());
    return stream.pipe(res);
  } catch {
    if (!res.headersSent) {
      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(503).json({ error: 'تعذر تحميل الوسائط الآن.' });
    }
    return res.end();
  }
});

app.get('/api/posts/:id', async (req, res) => {
  try {
    const loaded = await loadSinglePost(req, String(req.params.id));
    if (!loaded) return res.status(404).json({ error: 'المنشور غير موجود.' });
    res.json({ post: loaded.post });
  } catch {
    res.status(500).json({ error: 'تعذر تحميل المنشور الآن.' });
  }
});

// Collect a post and every reply below it (breadth-first, bounded batches).
// Deleting a post removes its whole reply branch so no orphan replies are
// left pointing at a missing parent; media is released by the caller after
// commit under the usual reference rules.
async function collectPostSubtree(connection, rootIds) {
  const collected = new Map();
  let frontier = [...new Set(rootIds.map(String))];
  while (frontier.length) {
    const placeholders = frontier.map(() => '?').join(',');
    const [rows] = await connection.query(
      `SELECT id, author_id AS authorId, post_type AS postType, media_public_id AS mediaPublicId
       FROM posts WHERE id IN (${placeholders})`,
      frontier
    );
    const fresh = rows.filter((row) => !collected.has(String(row.id)));
    for (const row of fresh) collected.set(String(row.id), row);
    if (!fresh.length) break;
    const parentPlaceholders = fresh.map(() => '?').join(',');
    const [children] = await connection.query(
      `SELECT id FROM posts WHERE parent_post_id IN (${parentPlaceholders})`,
      fresh.map((row) => String(row.id))
    );
    frontier = children.map((row) => String(row.id)).filter((id) => !collected.has(id));
  }
  const rows = [...collected.values()];
  // Every attachment of every collected post (legacy column + post_media),
  // deduplicated per post, so delete paths release the full set.
  for (const row of rows) {
    row.mediaList = row.mediaPublicId
      ? [{ publicId: row.mediaPublicId, type: row.postType }]
      : [];
  }
  if (rows.length) {
    const placeholders = rows.map(() => '?').join(',');
    const [mediaRows] = await connection.query(
      `SELECT post_id AS postId, media_type AS type, media_public_id AS publicId
       FROM post_media WHERE post_id IN (${placeholders}) ORDER BY post_id, position`,
      rows.map((row) => String(row.id))
    );
    const byId = new Map(rows.map((row) => [String(row.id), row]));
    for (const media of mediaRows) {
      const row = byId.get(String(media.postId));
      if (row && !row.mediaList.some((item) => item.publicId === media.publicId)) {
        row.mediaList.push({ publicId: media.publicId, type: media.type });
      }
    }
  }
  return rows;
}

// Release every attachment of deleted post rows, once per asset; the
// shared-asset reference check inside releaseMediaAsset keeps assets
// still referenced elsewhere alive.
async function releasePostMediaRows(rows) {
  const seen = new Set();
  for (const row of rows || []) {
    const items = row.mediaList?.length
      ? row.mediaList
      : (row.mediaPublicId ? [{ publicId: row.mediaPublicId, type: row.postType }] : []);
    for (const item of items) {
      if (!item.publicId || seen.has(item.publicId)) continue;
      seen.add(item.publicId);
      await releaseMediaAsset(item.publicId, item.type);
    }
  }
}

async function deletePostSubtree(connection, rootIds) {
  const rows = await collectPostSubtree(connection, rootIds);
  if (!rows.length) return rows;
  const placeholders = rows.map(() => '?').join(',');
  // Poll options/votes and reports cascade through their foreign keys.
  await connection.query(`DELETE FROM posts WHERE id IN (${placeholders})`, rows.map((row) => String(row.id)));
  return rows;
}

async function destroyR2Asset(publicId) {
  if (!String(publicId || '').startsWith('r2:') || !isR2Configured()) return false;
  const signed = r2SignedRequest({ method: 'DELETE', key: String(publicId).slice(3) });
  if (!signed) return false;
  try {
    const response = await fetch(signed.url, {
      method: 'DELETE', headers: signed.headers, signal: AbortSignal.timeout(5000)
    });
    return response.ok || response.status === 404;
  } catch {
    return false;
  }
}

async function destroyMediaAsset(publicId, postType) {
  return String(publicId || '').startsWith('r2:')
    ? destroyR2Asset(publicId)
    : destroyCloudinaryAsset(publicId, postType);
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
       (SELECT COUNT(*) FROM post_media WHERE media_public_id = ?) +
       (SELECT COUNT(*) FROM users WHERE avatar_public_id = ?) +
       (SELECT COUNT(*) FROM direct_messages WHERE media_public_id = ?) AS refs`,
    [publicId, publicId, publicId, publicId]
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
    if (await destroyMediaAsset(publicId, postType)) {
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
export async function discardPendingUpload(database, publicId, type, destroy = destroyMediaAsset) {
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
  if (String(publicId || '').startsWith('r2:')) {
    if (!isR2Configured()) return { ok: false, kind: 'transient', reason: 'lookup_failed' };
    const signed = r2SignedRequest({ method: 'HEAD', key: String(publicId).slice(3) });
    let response;
    try {
      response = await fetch(signed.url, {
        method: 'HEAD', headers: signed.headers, signal: AbortSignal.timeout(5000)
      });
    } catch {
      return { ok: false, kind: 'transient', reason: 'lookup_failed' };
    }
    if (response.status === 404) return { ok: false, kind: 'invalid', reason: 'missing' };
    if (!response.ok) return { ok: false, kind: 'transient', reason: 'lookup_failed' };
    const evaluation = evaluateR2Head({
      contentLength: response.headers.get('content-length'),
      contentType: (response.headers.get('content-type') || '').split(';')[0].trim()
    }, expectedType, maxMediaBytes, String(publicId).slice(3));
    // Missing/invalid size metadata is not proof that the stored bytes are
    // invalid. Reject attachment for now without destroying the pending file.
    if (!evaluation.ok && evaluation.reason === 'missing') {
      return { ok: false, kind: 'transient', reason: 'lookup_failed' };
    }
    if (!evaluation.ok) return { ok: false, kind: 'invalid', reason: evaluation.reason };
    return { ok: true };
  }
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

// Verify every attachment of a multi-media post before the transaction:
// ownership row pending + owned asset URL + remote format/size check
// (25MB per file), exactly as for a single attachment.
async function preparePostMedia(items, ownerKey) {
  if (!items.length) return { ok: true };
  if (!mediaProvider()) {
    return { ok: false, status: 503, error: 'رفع الوسائط غير متاح حاليًا لأن خدمة التخزين غير مُعدّة.' };
  }
  for (const item of items) {
    if (!isOwnedMediaAsset(item.url, item.publicId, item.type)) {
      return { ok: false, status: 400, error: 'رابط أحد ملفات الوسائط غير صالح أو لا ينتمي إلى حساب التخزين.' };
    }
    const prepared = await prepareSignedAttachment(item.publicId, ownerKey, item.type)
      .catch(() => ({ ok: false, status: 500, error: 'تعذر التحقق من الوسائط الآن. حاول مجددًا.' }));
    if (!prepared.ok) return prepared;
  }
  return { ok: true };
}

// Claim every upload atomically inside the caller's transaction; any
// failure rolls the whole post back so no file is half-attached.
async function claimPostMedia(connection, items, ownerKey) {
  for (const item of items) {
    if (!await claimMediaUpload(connection, item.publicId, ownerKey, item.type)) return false;
  }
  return true;
}

async function insertPostMedia(connection, postId, items) {
  for (const item of items) {
    await connection.execute(
      'INSERT INTO post_media (post_id, position, media_type, media_url, media_public_id) VALUES (?, ?, ?, ?, ?)',
      [postId, item.position, item.type, item.url, item.publicId]
    );
  }
}

app.post('/api/uploads/sign', requirePublisher, uploadSignLimiter, async (req, res) => {
  const requestedType = String(req.body?.resourceType || '');
  if (isR2Configured()) {
    if (requestedType !== 'image' && requestedType !== 'video') {
      return res.status(400).json({ error: 'نوع الملف غير صالح.' });
    }
    const contentType = String(req.body?.contentType || '').toLowerCase();
    const ownerKey = ownerKeyForPublisher(req.publisher);
    const key = r2ObjectKey(ownerKey, requestedType, contentType);
    if (!key) return res.status(400).json({ error: 'صيغة الملف غير مدعومة أو لا تطابق نوع المشاركة.' });
    const publicId = `r2:${key}`;
    try {
      await pool.execute(
        "INSERT INTO media_uploads (public_id, owner_key, resource_type, status) VALUES (?, ?, ?, 'pending')",
        [publicId, ownerKey, requestedType]
      );
      await cleanupOrphanUploads().catch(() => {});
    } catch {
      return res.status(500).json({ error: 'تعذر تجهيز رفع الملف الآن. حاول مجددًا.' });
    }
    return res.json({
      provider: 'r2',
      uploadUrl: r2PresignedPutUrl({ key, contentType }),
      mediaUrl: r2StoredUrl(key),
      mediaPublicId: publicId,
      contentType,
      resourceType: requestedType,
      maxFileBytes: maxMediaBytes
    });
  }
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
    provider: 'cloudinary',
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

// One creation path for top-level posts and replies. Replies (parentId set)
// accept text and/or one image/video, never a poll, and the parent must be
// publicly visible (the admin may reply under a hidden post for moderation
// notes). Media ownership/verification is identical either way.
async function createPost(req, res, parentId = null) {
  const requestedType = String(req.body?.type || '');
  const content = String(req.body?.content || '').trim();
  const mediaInput = normalizePostMediaInput(req.body, requestedType);
  if (mediaInput.error) return res.status(400).json({ error: mediaInput.error });
  const mediaItems = mediaInput.items;
  if (requestedType === 'poll' && mediaItems.length) {
    return res.status(400).json({ error: 'لا يمكن إرفاق صور أو فيديوهات باستطلاع رأي.' });
  }
  // With attachments the stored type mirrors the first file (mixed
  // image/video sets are allowed); without them the requested type rules.
  const type = mediaItems.length ? mediaItems[0].type : requestedType;
  const validationError = validatePostCreation(type, content, { isReply: parentId != null });
  if (validationError) return res.status(400).json({ error: validationError });
  if ((requestedType === 'image' || requestedType === 'video') && !mediaItems.length) {
    return res.status(400).json({ error: 'اختر ملف الوسائط المطلوب.' });
  }
  const replyPolicy = validateReplyPolicy(req.body?.replyPolicy);
  if (!replyPolicy) return res.status(400).json({ error: 'خيار من يمكنه الرد غير صالح.' });
  // Community target (top-level posts only; replies inherit the parent's
  // community). Only an approved member account may post into a community
  // — the blog/admin identity is not a member and moderates instead.
  let communitySlug = null;
  if (parentId == null && req.body?.communitySlug != null && String(req.body.communitySlug).trim() !== '') {
    communitySlug = validateCommunitySlug(req.body.communitySlug);
    if (!communitySlug) return res.status(400).json({ error: 'معرّف المجتمع غير صالح.' });
    if (!req.publisher?.authorId) {
      return res.status(403).json({ error: 'النشر داخل مجتمع يكون بحساب عضو فيه.' });
    }
  }
  if (parentId != null) {
    // Mute only hides content from the muter's feeds/post page; a
    // deliberate reply is still allowed. Block still answers 404.
    const parentViewer = {
      user: req.publisher?.user || null,
      userId: req.publisher?.authorId || null,
      isAdmin: Boolean(req.publisher?.isAdmin),
      ignoreMute: true
    };
    const loadedParent = await loadSinglePost(req, parentId, parentViewer).catch(() => null);
    if (!loadedParent || (loadedParent.post.isHidden && !req.publisher?.isAdmin)) {
      return res.status(404).json({ error: 'المنشور غير موجود.' });
    }
  }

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

  const ownerKey = ownerKeyForPublisher(req.publisher);
  const preparedMedia = await preparePostMedia(mediaItems, ownerKey);
  if (!preparedMedia.ok) return res.status(preparedMedia.status).json({ error: preparedMedia.error });
  // Legacy columns mirror the first attachment.
  const mediaUrl = mediaItems[0]?.url || null;
  const mediaPublicId = mediaItems[0]?.publicId || null;

  let connection;
  let notifyParentAuthorId = null;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    if (parentId != null) {
      // Re-check under lock so a parent deleted/hidden (or newly
      // protected) mid-upload cannot collect a reply; rolling back also
      // undoes any media claim below.
      const [parentRows] = await connection.execute(
        `SELECT p.id, p.is_hidden AS isHidden, p.author_id AS authorId, p.reply_policy AS replyPolicy,
                p.community_id AS communityId,
                COALESCE(u.is_protected, 0) AS authorProtected, COALESCE(u.is_banned, 0) AS authorBanned
         FROM posts p LEFT JOIN users u ON u.id = p.author_id WHERE p.id = ? FOR UPDATE`,
        [parentId]
      );
      if (!parentRows.length || (Number(parentRows[0].isHidden) && !req.publisher?.isAdmin)
        || (Number(parentRows[0].authorBanned) && !req.publisher?.isAdmin)) {
        await connection.rollback();
        return res.status(404).json({ error: 'المنشور غير موجود.' });
      }
      if (Number(parentRows[0].authorProtected) && !req.publisher?.isAdmin
        && String(parentRows[0].authorId || '') !== String(req.publisher?.authorId || '')) {
        const [followRows] = await connection.execute(
          "SELECT 1 AS ok FROM follows WHERE follower_id = ? AND following_id = ? AND status = 'approved'",
          [req.publisher?.authorId || null, parentRows[0].authorId]
        );
        if (!followRows.length) {
          await connection.rollback();
          return res.status(404).json({ error: 'المنشور غير موجود.' });
        }
      }
      // Reply control, re-checked under lock. The direct parent's policy
      // governs; the parent author and the admin can always reply.
      const parentAuthorId = parentRows[0].authorId;
      notifyParentAuthorId = parentAuthorId;
      const replierId = req.publisher?.authorId || null;
      const isParentOwner = Boolean(parentAuthorId && replierId && String(parentAuthorId) === String(replierId));
      if (!req.publisher?.isAdmin && !isParentOwner) {
        if (parentAuthorId && replierId) {
          const [blockRows] = await connection.execute(
            `SELECT 1 AS ok FROM user_blocks
             WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)`,
            [replierId, parentAuthorId, parentAuthorId, replierId]
          );
          if (blockRows.length) {
            await connection.rollback();
            return res.status(404).json({ error: 'المنشور غير موجود.' });
          }
        }
        let authorFollowsReplier = false;
        let replierFollowsAuthor = false;
        if (parentAuthorId && replierId) {
          const [followRows] = await connection.execute(
            `SELECT follower_id AS followerId FROM follows
             WHERE status = 'approved'
               AND ((follower_id = ? AND following_id = ?) OR (follower_id = ? AND following_id = ?))`,
            [parentAuthorId, replierId, replierId, parentAuthorId]
          );
          authorFollowsReplier = followRows.some((row) => String(row.followerId) === String(parentAuthorId));
          replierFollowsAuthor = followRows.some((row) => String(row.followerId) === String(replierId));
        }
        if (!canReplyUnderPolicy(parentRows[0].replyPolicy, {
          authorFollowsReplier, replierFollowsAuthor
        })) {
          await connection.rollback();
          return res.status(403).json({
            error: `صاحب المنشور حدّد الردود لـ«${replyPolicyLabel(parentRows[0].replyPolicy)}» فقط، فلا يمكنك الرد على هذا المنشور.`
          });
        }
      }
    }
    let communityId = null;
    if (parentId != null) {
      // Replies stay inside the parent's community; the replier must be an
      // approved member of a private community (public community replies
      // follow the normal visibility/reply-policy rules). The admin may
      // reply anywhere for moderation.
      const [parentCommunity] = await connection.execute(
        'SELECT community_id AS communityId FROM posts WHERE id = ?',
        [parentId]
      );
      communityId = parentCommunity[0]?.communityId ?? null;
      if (communityId != null && !req.publisher?.isAdmin) {
        const [communityRows] = await connection.execute(
          'SELECT visibility, is_hidden AS isHidden FROM communities WHERE id = ? FOR UPDATE',
          [String(communityId)]
        );
        if (!communityRows.length || Number(communityRows[0].isHidden)) {
          await connection.rollback();
          return res.status(404).json({ error: 'المنشور غير موجود.' });
        }
        if (communityRows[0].visibility === 'private') {
          const [memberRows] = await connection.execute(
            "SELECT 1 AS ok FROM community_members WHERE community_id = ? AND user_id = ? AND status = 'approved'",
            [String(communityId), req.publisher?.authorId || null]
          );
          if (!memberRows.length) {
            await connection.rollback();
            return res.status(404).json({ error: 'المنشور غير موجود.' });
          }
        } else {
          const [bannedRows] = await connection.execute(
            "SELECT 1 AS ok FROM community_members WHERE community_id = ? AND user_id = ? AND status = 'banned'",
            [String(communityId), req.publisher?.authorId || null]
          );
          if (bannedRows.length) {
            await connection.rollback();
            return res.status(403).json({ error: 'أنت محظور من هذا المجتمع، فلا يمكنك الرد على منشوراته.' });
          }
        }
      }
    } else if (communitySlug) {
      const [communityRows] = await connection.execute(
        'SELECT id, is_hidden AS isHidden FROM communities WHERE slug = ? FOR UPDATE',
        [communitySlug]
      );
      if (!communityRows.length || Number(communityRows[0].isHidden)) {
        await connection.rollback();
        return res.status(404).json({ error: 'المجتمع غير موجود.' });
      }
      communityId = communityRows[0].id;
      const [memberRows] = await connection.execute(
        "SELECT status FROM community_members WHERE community_id = ? AND user_id = ? FOR UPDATE",
        [String(communityId), req.publisher.authorId]
      );
      if (memberRows[0]?.status === 'banned') {
        await connection.rollback();
        return res.status(403).json({ error: 'أنت محظور من هذا المجتمع، فلا يمكنك النشر فيه.' });
      }
      if (memberRows[0]?.status !== 'approved') {
        await connection.rollback();
        return res.status(403).json({ error: 'انضم إلى المجتمع أولًا لتتمكن من النشر فيه.' });
      }
    }
    if (!await claimPostMedia(connection, mediaItems, ownerKey)) {
      await connection.rollback();
      return res.status(400).json({ error: 'هذه الوسائط لا تتبع حسابك أو سبق استخدامها. ارفع الملف مجددًا.' });
    }
    const [result] = await connection.execute(
      'INSERT INTO posts (author_id, parent_post_id, community_id, reply_policy, post_type, content, media_url, media_public_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [req.publisher?.authorId || null, parentId, communityId, replyPolicy, type, content, mediaUrl, mediaPublicId]
    );
    const postId = result.insertId;
    await insertPostMedia(connection, postId, mediaItems);
    if (type === 'poll') {
      for (const label of options) await connection.execute('INSERT INTO poll_options (post_id, option_label) VALUES (?, ?)', [postId, label]);
    }
    const hashtags = await attachHashtags(connection, postId, content);
    await connection.commit();
    connection.release();
    connection = null;
    await notifyPostCreated(req, {
      postId,
      content,
      actorId: req.publisher?.authorId || null,
      primaryRecipientId: parentId != null ? notifyParentAuthorId : null,
      primaryType: parentId != null ? 'reply' : null
    }).catch(() => {});
    res.status(201).json({ id: String(postId), parentPostId: parentId, communityId: communityId != null ? String(communityId) : null, communitySlug, replyPolicy, hashtags, mediaCount: mediaItems.length });
  } catch {
    if (connection) await connection.rollback().catch(() => {});
    res.status(500).json({ error: 'تعذر حفظ المشاركة الآن.' });
  } finally {
    connection?.release();
  }
}

app.post('/api/posts', requirePublisher, createPostLimiter, (req, res) => createPost(req, res, null));

app.post('/api/posts/:id/replies', requirePublisher, createReplyLimiter, (req, res) => {
  const parentId = String(req.params.id);
  if (!/^\d{1,20}$/.test(parentId)) return res.status(400).json({ error: 'معرّف المنشور غير صالح.' });
  return createPost(req, res, parentId);
});

// Direct replies of one post, oldest first, cursor-paginated. The parent
// must be visible to the caller; hidden replies and banned authors are
// excluded for everyone except the admin.
app.get('/api/posts/:id/replies', async (req, res) => {
  const parentId = String(req.params.id);
  if (!/^\d{1,20}$/.test(parentId)) return res.status(400).json({ error: 'معرّف المنشور غير صالح.' });
  const page = parsePostPageParams(req, 20, 100);
  if (!page) return res.status(400).json({ error: 'معاملات الترقيم غير صالحة.' });
  try {
    const loaded = await loadSinglePost(req, parentId);
    if (!loaded) return res.status(404).json({ error: 'المنشور غير موجود.' });
    const { posts, nextCursor } = await loadPostsWithOptions(page.limit, {
      parentId,
      ascending: true,
      cursor: page.cursor,
      includeHidden: loaded.isAdmin,
      countAllReplies: loaded.isAdmin,
      communityScope: 'all',
      viewer: loaded.viewer
    });
    res.json({ replies: posts, nextCursor, replyCount: loaded.post.replyCount });
  } catch {
    res.status(500).json({ error: 'تعذر تحميل الردود الآن.' });
  }
});

// Like toggle for posts and replies. The post must be visible to the
// caller (protected content included) and not hidden; everyone else gets
// the same 404 as a missing post.
app.post('/api/posts/:id/like', requireUser, socialActionLimiter, async (req, res) => {
  const postId = String(req.params.id);
  if (!/^\d{1,20}$/.test(postId)) return res.status(400).json({ error: 'معرّف المنشور غير صالح.' });
  let connection;
  try {
    const viewer = { user: req.currentUser, userId: req.currentUser.id, isAdmin: Boolean(readAdminSession(req)), ignoreMute: true };
    const loaded = await loadSinglePost(req, postId, viewer);
    if (!loaded || loaded.post.isHidden) return res.status(404).json({ error: 'المنشور غير موجود.' });
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [postRows] = await connection.execute(
      'SELECT id, author_id AS authorId FROM posts WHERE id = ? FOR UPDATE',
      [postId]
    );
    if (!postRows.length) {
      await connection.rollback();
      return res.status(404).json({ error: 'المنشور غير موجود.' });
    }
    const [existing] = await connection.execute(
      'SELECT post_id FROM post_likes WHERE post_id = ? AND user_id = ? FOR UPDATE',
      [postId, req.currentUser.id]
    );
    let liked;
    if (existing.length) {
      await connection.execute('DELETE FROM post_likes WHERE post_id = ? AND user_id = ?', [postId, req.currentUser.id]);
      await deleteNotification(connection, {
        recipientId: postRows[0].authorId, actorId: req.currentUser.id, type: 'like', postId
      });
      liked = false;
    } else {
      await connection.execute('INSERT INTO post_likes (post_id, user_id) VALUES (?, ?)', [postId, req.currentUser.id]);
      await insertNotification(connection, {
        recipientId: postRows[0].authorId, actorId: req.currentUser.id, type: 'like', postId
      });
      liked = true;
    }
    const [[countRow]] = await connection.execute(
      'SELECT COUNT(*) AS count FROM post_likes WHERE post_id = ?',
      [postId]
    );
    await connection.commit();
    res.json({ liked, likeCount: Number(countRow?.count || 0) });
  } catch {
    if (connection) await connection.rollback().catch(() => {});
    res.status(500).json({ error: 'تعذر تحديث الإعجاب الآن.' });
  } finally {
    connection?.release();
  }
});

// Repost toggle. One repost per user per post. Protected authors' posts
// can never be reposted (see canRepostOrQuote), and replies cannot be
// reposted either; both answer 403 with a clear reason when the post is
// otherwise visible to the caller.
app.post('/api/posts/:id/repost', requireUser, socialActionLimiter, async (req, res) => {
  const postId = String(req.params.id);
  if (!/^\d{1,20}$/.test(postId)) return res.status(400).json({ error: 'معرّف المنشور غير صالح.' });
  let connection;
  try {
    const viewer = { user: req.currentUser, userId: req.currentUser.id, isAdmin: Boolean(readAdminSession(req)), ignoreMute: true };
    const loaded = await loadSinglePost(req, postId, viewer);
    if (!loaded || loaded.post.isHidden) return res.status(404).json({ error: 'المنشور غير موجود.' });
    if (loaded.post.isReply) {
      return res.status(403).json({ error: 'لا يمكن إعادة نشر الردود. أعد نشر المنشور الأصلي.' });
    }
    if (loaded.post.author?.isProtected) {
      return res.status(403).json({ error: 'هذا حساب محمي، فلا يمكن إعادة نشر منشوراته.' });
    }
    if (loaded.post.community) {
      return res.status(403).json({ error: 'منشورات المجتمعات حصرية داخل مجتمعها، فلا يمكن إعادة نشرها.' });
    }
    connection = await pool.getConnection();
    await connection.beginTransaction();
    // Re-check protection under lock: the author may have protected the
    // account between the visibility check and now.
    const [postRows] = await connection.execute(
      `SELECT p.id, p.author_id AS authorId, COALESCE(u.is_protected, 0) AS authorProtected, p.parent_post_id AS parentPostId, p.community_id AS communityId, p.is_hidden AS isHidden
       FROM posts p LEFT JOIN users u ON u.id = p.author_id WHERE p.id = ? FOR UPDATE`,
      [postId]
    );
    if (!postRows.length || Number(postRows[0].isHidden)) {
      await connection.rollback();
      return res.status(404).json({ error: 'المنشور غير موجود.' });
    }
    if (!canRepostOrQuote(postRows[0])) {
      await connection.rollback();
      return res.status(403).json({ error: 'لا يمكن إعادة نشر هذا المنشور.' });
    }
    const [existing] = await connection.execute(
      'SELECT id FROM post_reposts WHERE post_id = ? AND user_id = ? FOR UPDATE',
      [postId, req.currentUser.id]
    );
    let reposted;
    if (existing.length) {
      await connection.execute('DELETE FROM post_reposts WHERE post_id = ? AND user_id = ?', [postId, req.currentUser.id]);
      await deleteNotification(connection, {
        recipientId: postRows[0].authorId, actorId: req.currentUser.id, type: 'repost', postId
      });
      reposted = false;
    } else {
      await connection.execute('INSERT INTO post_reposts (post_id, user_id) VALUES (?, ?)', [postId, req.currentUser.id]);
      await insertNotification(connection, {
        recipientId: postRows[0].authorId, actorId: req.currentUser.id, type: 'repost', postId
      });
      reposted = true;
    }
    const [[countRow]] = await connection.execute(
      'SELECT COUNT(*) AS count FROM post_reposts WHERE post_id = ?',
      [postId]
    );
    await connection.commit();
    res.json({ reposted, repostCount: Number(countRow?.count || 0) });
  } catch {
    if (connection) await connection.rollback().catch(() => {});
    res.status(500).json({ error: 'تعذر تحديث إعادة النشر الآن.' });
  } finally {
    connection?.release();
  }
});

// Quote: a new text post embedding the original. Same protection rule as
// repost; the quote itself is a normal top-level post with its own page,
// replies, likes, reposts, and quotes.
app.post('/api/posts/:id/quote', requireUser, quoteLimiter, async (req, res) => {
  const postId = String(req.params.id);
  if (!/^\d{1,20}$/.test(postId)) return res.status(400).json({ error: 'معرّف المنشور غير صالح.' });
  const content = String(req.body?.content || '').trim();
  const validationError = validateQuoteContent(content);
  if (validationError) return res.status(400).json({ error: validationError });
  const replyPolicy = validateReplyPolicy(req.body?.replyPolicy);
  if (!replyPolicy) return res.status(400).json({ error: 'خيار من يمكنه الرد غير صالح.' });
  const mediaInput = normalizePostMediaInput(req.body, null);
  if (mediaInput.error) return res.status(400).json({ error: mediaInput.error });
  const mediaItems = mediaInput.items;
  const ownerKey = ownerKeyForPublisher({ authorId: req.currentUser.id });
  const preparedMedia = await preparePostMedia(mediaItems, ownerKey);
  if (!preparedMedia.ok) return res.status(preparedMedia.status).json({ error: preparedMedia.error });
  let connection;
  try {
    const viewer = { user: req.currentUser, userId: req.currentUser.id, isAdmin: Boolean(readAdminSession(req)), ignoreMute: true };
    const loaded = await loadSinglePost(req, postId, viewer);
    if (!loaded || loaded.post.isHidden) return res.status(404).json({ error: 'المنشور غير موجود.' });
    if (loaded.post.isReply) {
      return res.status(403).json({ error: 'لا يمكن اقتباس الردود. اقتبس المنشور الأصلي.' });
    }
    if (loaded.post.author?.isProtected) {
      return res.status(403).json({ error: 'هذا حساب محمي، فلا يمكن اقتباس منشوراته.' });
    }
    if (loaded.post.community) {
      return res.status(403).json({ error: 'منشورات المجتمعات حصرية داخل مجتمعها، فلا يمكن اقتباسها خارجها.' });
    }
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [postRows] = await connection.execute(
      `SELECT p.id, p.author_id AS authorId, COALESCE(u.is_protected, 0) AS authorProtected, p.parent_post_id AS parentPostId, p.community_id AS communityId, p.is_hidden AS isHidden
       FROM posts p LEFT JOIN users u ON u.id = p.author_id WHERE p.id = ? FOR UPDATE`,
      [postId]
    );
    if (!postRows.length || Number(postRows[0].isHidden)) {
      await connection.rollback();
      return res.status(404).json({ error: 'المنشور غير موجود.' });
    }
    if (!canRepostOrQuote(postRows[0])) {
      await connection.rollback();
      return res.status(403).json({ error: 'لا يمكن اقتباس هذا المنشور.' });
    }
    let quoteCommunityId = null;
    if (req.body?.communitySlug != null && String(req.body.communitySlug).trim() !== '') {
      const slug = validateCommunitySlug(req.body.communitySlug);
      if (!slug) {
        await connection.rollback();
        return res.status(400).json({ error: 'معرّف المجتمع غير صالح.' });
      }
      const [communityRows] = await connection.execute(
        'SELECT id, is_hidden AS isHidden FROM communities WHERE slug = ? FOR UPDATE',
        [slug]
      );
      if (!communityRows.length || Number(communityRows[0].isHidden)) {
        await connection.rollback();
        return res.status(404).json({ error: 'المجتمع غير موجود.' });
      }
      quoteCommunityId = communityRows[0].id;
      const [memberRows] = await connection.execute(
        "SELECT status FROM community_members WHERE community_id = ? AND user_id = ? FOR UPDATE",
        [String(quoteCommunityId), req.currentUser.id]
      );
      if (memberRows[0]?.status !== 'approved') {
        await connection.rollback();
        return res.status(403).json({ error: 'انضم إلى المجتمع أولًا لتتمكن من الاقتباس داخله.' });
      }
    }
    if (!await claimPostMedia(connection, mediaItems, ownerKey)) {
      await connection.rollback();
      return res.status(400).json({ error: 'هذه الوسائط لا تتبع حسابك أو سبق استخدامها. ارفع الملف مجددًا.' });
    }
    const quoteType = mediaItems.length ? mediaItems[0].type : 'text';
    const [result] = await connection.execute(
      'INSERT INTO posts (author_id, parent_post_id, quoted_post_id, community_id, reply_policy, post_type, content, media_url, media_public_id) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?)',
      [req.currentUser.id, postId, quoteCommunityId, replyPolicy, quoteType, content,
        mediaItems[0]?.url || null, mediaItems[0]?.publicId || null]
    );
    await insertPostMedia(connection, result.insertId, mediaItems);
    const hashtags = await attachHashtags(connection, result.insertId, content);
    const [[countRow]] = await connection.execute(
      'SELECT COUNT(*) AS count FROM posts WHERE quoted_post_id = ? AND is_hidden = 0',
      [postId]
    );
    await connection.commit();
    connection.release();
    connection = null;
    await notifyPostCreated(req, {
      postId: result.insertId,
      content,
      actorId: req.currentUser.id,
      primaryRecipientId: postRows[0].authorId,
      primaryType: 'quote'
    }).catch(() => {});
    res.status(201).json({ id: String(result.insertId), quotedPostId: postId, quoteCount: Number(countRow?.count || 0), replyPolicy, hashtags });
  } catch {
    if (connection) await connection.rollback().catch(() => {});
    res.status(500).json({ error: 'تعذر نشر الاقتباس الآن.' });
  } finally {
    connection?.release();
  }
});

// --- Bookmarks with folders (private to the owner) ---

async function ownBookmarkFolder(userId, folderId) {
  if (folderId === null || folderId === undefined || folderId === '') return { ok: true, folderId: null };
  if (!/^\d{1,20}$/.test(String(folderId))) return { ok: false };
  const [rows] = await pool.execute(
    'SELECT id FROM bookmark_folders WHERE id = ? AND user_id = ?',
    [String(folderId), userId]
  );
  return rows.length ? { ok: true, folderId: String(folderId) } : { ok: false };
}

// Save/unsave toggle for any post or reply visible to the signed-in user.
// An optional folderId files a new bookmark (or refiles an existing one
// when bookmarked:true is pinned).
app.post('/api/posts/:id/bookmark', requireUser, socialActionLimiter, async (req, res) => {
  const postId = String(req.params.id);
  if (!/^\d{1,20}$/.test(postId)) return res.status(400).json({ error: 'معرّف المنشور غير صالح.' });
  if (req.body?.bookmarked !== undefined && typeof req.body.bookmarked !== 'boolean') {
    return res.status(400).json({ error: 'قيمة الحفظ غير صالحة.' });
  }
  let connection;
  try {
    const viewer = { user: req.currentUser, userId: req.currentUser.id, isAdmin: Boolean(readAdminSession(req)), ignoreMute: true };
    const loaded = await loadSinglePost(req, postId, viewer);
    if (!loaded || loaded.post.isHidden) return res.status(404).json({ error: 'المنشور غير موجود.' });
    const folder = await ownBookmarkFolder(req.currentUser.id, req.body?.folderId);
    if (!folder.ok) return res.status(400).json({ error: 'المجلد غير موجود.' });
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [existing] = await connection.execute(
      'SELECT folder_id AS folderId FROM post_bookmarks WHERE user_id = ? AND post_id = ? FOR UPDATE',
      [req.currentUser.id, postId]
    );
    const bookmarked = req.body?.bookmarked !== undefined ? req.body.bookmarked : !existing.length;
    let folderId = existing.length && existing[0].folderId != null ? String(existing[0].folderId) : null;
    if (bookmarked && !existing.length) {
      await connection.execute(
        'INSERT INTO post_bookmarks (user_id, post_id, folder_id) VALUES (?, ?, ?)',
        [req.currentUser.id, postId, folder.folderId]
      );
      folderId = folder.folderId;
    } else if (bookmarked && req.body?.folderId !== undefined) {
      await connection.execute(
        'UPDATE post_bookmarks SET folder_id = ? WHERE user_id = ? AND post_id = ?',
        [folder.folderId, req.currentUser.id, postId]
      );
      folderId = folder.folderId;
    } else if (!bookmarked && existing.length) {
      await connection.execute(
        'DELETE FROM post_bookmarks WHERE user_id = ? AND post_id = ?',
        [req.currentUser.id, postId]
      );
      folderId = null;
    }
    await connection.commit();
    res.json({ bookmarked, folderId });
  } catch {
    if (connection) await connection.rollback().catch(() => {});
    res.status(500).json({ error: 'تعذر تحديث الحفظ الآن.' });
  } finally {
    connection?.release();
  }
});

app.get('/api/bookmark-folders', requireUser, async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT f.id, f.name, f.created_at AS createdAt,
              (SELECT COUNT(*) FROM post_bookmarks b WHERE b.folder_id = f.id AND b.user_id = f.user_id) AS bookmarkCount
       FROM bookmark_folders f WHERE f.user_id = ?
       ORDER BY f.created_at ASC, f.id ASC LIMIT 200`,
      [req.currentUser.id]
    );
    const [[unfiled]] = await pool.execute(
      'SELECT COUNT(*) AS count FROM post_bookmarks WHERE user_id = ? AND folder_id IS NULL',
      [req.currentUser.id]
    );
    res.json({
      folders: rows.map((row) => ({
        id: String(row.id), name: row.name,
        bookmarkCount: Number(row.bookmarkCount || 0),
        createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt
      })),
      unfiledCount: Number(unfiled?.count || 0)
    });
  } catch {
    res.status(500).json({ error: 'تعذر تحميل المجلدات الآن.' });
  }
});

app.post('/api/bookmark-folders', requireUser, socialActionLimiter, async (req, res) => {
  const name = validateBookmarkFolderName(req.body?.name);
  if (!name) return res.status(400).json({ error: 'اكتب اسم مجلد لا يتجاوز 60 حرفًا.' });
  try {
    const [[countRow]] = await pool.execute(
      'SELECT COUNT(*) AS count FROM bookmark_folders WHERE user_id = ?',
      [req.currentUser.id]
    );
    if (Number(countRow?.count || 0) >= 50) {
      return res.status(400).json({ error: 'وصلت إلى حد المجلدات (50 مجلدًا).' });
    }
    const [result] = await pool.execute(
      'INSERT INTO bookmark_folders (user_id, name) VALUES (?, ?)',
      [req.currentUser.id, name]
    );
    res.status(201).json({ folder: { id: String(result.insertId), name, bookmarkCount: 0 } });
  } catch (error) {
    if (error?.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'لديك مجلد بهذا الاسم من قبل.' });
    }
    res.status(500).json({ error: 'تعذر إنشاء المجلد الآن.' });
  }
});

app.patch('/api/bookmark-folders/:id', requireUser, socialActionLimiter, async (req, res) => {
  const folderId = String(req.params.id);
  if (!/^\d{1,20}$/.test(folderId)) return res.status(400).json({ error: 'معرّف المجلد غير صالح.' });
  const name = validateBookmarkFolderName(req.body?.name);
  if (!name) return res.status(400).json({ error: 'اكتب اسم مجلد لا يتجاوز 60 حرفًا.' });
  try {
    const [updated] = await pool.execute(
      'UPDATE bookmark_folders SET name = ? WHERE id = ? AND user_id = ?',
      [name, folderId, req.currentUser.id]
    );
    if (!updated.affectedRows) {
      // Renaming to the same name reports 0 changed rows on some drivers;
      // distinguish missing folder from a no-op rename.
      const [rows] = await pool.execute(
        'SELECT id FROM bookmark_folders WHERE id = ? AND user_id = ?',
        [folderId, req.currentUser.id]
      );
      if (!rows.length) return res.status(404).json({ error: 'المجلد غير موجود.' });
    }
    res.json({ folder: { id: folderId, name } });
  } catch (error) {
    if (error?.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'لديك مجلد بهذا الاسم من قبل.' });
    }
    res.status(500).json({ error: 'تعذر إعادة تسمية المجلد الآن.' });
  }
});

// Deleting a folder unfiles its bookmarks (FK ON DELETE SET NULL); the
// saved posts themselves are never deleted with the folder.
app.delete('/api/bookmark-folders/:id', requireUser, socialActionLimiter, async (req, res) => {
  const folderId = String(req.params.id);
  if (!/^\d{1,20}$/.test(folderId)) return res.status(400).json({ error: 'معرّف المجلد غير صالح.' });
  try {
    const [deleted] = await pool.execute(
      'DELETE FROM bookmark_folders WHERE id = ? AND user_id = ?',
      [folderId, req.currentUser.id]
    );
    if (!deleted.affectedRows) return res.status(404).json({ error: 'المجلد غير موجود.' });
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'تعذر حذف المجلد الآن.' });
  }
});

// Move one bookmark between folders (folderId null = unfiled).
app.patch('/api/bookmarks/:postId', requireUser, socialActionLimiter, async (req, res) => {
  const postId = String(req.params.postId);
  if (!/^\d{1,20}$/.test(postId)) return res.status(400).json({ error: 'معرّف المنشور غير صالح.' });
  if (!Object.prototype.hasOwnProperty.call(req.body || {}, 'folderId')) {
    return res.status(400).json({ error: 'حدّد المجلد المطلوب.' });
  }
  try {
    const folder = await ownBookmarkFolder(req.currentUser.id, req.body.folderId);
    if (!folder.ok) return res.status(400).json({ error: 'المجلد غير موجود.' });
    const [updated] = await pool.execute(
      'UPDATE post_bookmarks SET folder_id = ? WHERE user_id = ? AND post_id = ?',
      [folder.folderId, req.currentUser.id, postId]
    );
    if (!updated.affectedRows) {
      const [rows] = await pool.execute(
        'SELECT post_id FROM post_bookmarks WHERE user_id = ? AND post_id = ?',
        [req.currentUser.id, postId]
      );
      if (!rows.length) return res.status(404).json({ error: 'هذا المنشور غير محفوظ لديك.' });
    }
    res.json({ ok: true, postId, folderId: folder.folderId });
  } catch {
    res.status(500).json({ error: 'تعذر نقل الحفظ الآن.' });
  }
});

app.delete('/api/bookmarks/:postId', requireUser, socialActionLimiter, async (req, res) => {
  const postId = String(req.params.postId);
  if (!/^\d{1,20}$/.test(postId)) return res.status(400).json({ error: 'معرّف المنشور غير صالح.' });
  try {
    await pool.execute(
      'DELETE FROM post_bookmarks WHERE user_id = ? AND post_id = ?',
      [req.currentUser.id, postId]
    );
    res.json({ ok: true, bookmarked: false });
  } catch {
    res.status(500).json({ error: 'تعذر إزالة الحفظ الآن.' });
  }
});

// The owner's saved posts, newest first, optionally filtered by folder
// (?folderId=<id>|none). A saved post that became protected, blocked,
// hidden, or banned is returned as an unavailable placeholder with no
// content or author; deleted posts cascade away with their bookmark.
app.get('/api/bookmarks', requireUser, async (req, res) => {
  const page = parsePostPageParams(req, 20, 50);
  if (!page) return res.status(400).json({ error: 'معاملات الترقيم غير صالحة.' });
  const folderParam = req.query?.folderId;
  let folderFilter = '';
  const params = [req.currentUser.id];
  if (folderParam === 'none') {
    folderFilter = 'AND b.folder_id IS NULL';
  } else if (folderParam !== undefined && folderParam !== '') {
    if (!/^\d{1,20}$/.test(String(folderParam))) {
      return res.status(400).json({ error: 'معرّف المجلد غير صالح.' });
    }
    folderFilter = 'AND b.folder_id = ?';
    params.push(String(folderParam));
  }
  if (page.cursor) {
    folderFilter += ' AND (b.created_at < ? OR (b.created_at = ? AND b.post_id < ?))';
    const cursorDate = new Date(page.cursor.createdAtMs);
    params.push(cursorDate, cursorDate, page.cursor.id);
  }
  try {
    const [rows] = await pool.query(
      `SELECT b.post_id AS postId, b.folder_id AS folderId, b.created_at AS bookmarkedAt
       FROM post_bookmarks b
       WHERE b.user_id = ? ${folderFilter}
       ORDER BY b.created_at DESC, b.post_id DESC LIMIT ?`,
      [...params, page.limit + 1]
    );
    const hasMore = rows.length > page.limit;
    const pageRows = hasMore ? rows.slice(0, page.limit) : rows;
    const last = pageRows[pageRows.length - 1];
    const nextCursor = hasMore && last ? encodePostCursor(last.bookmarkedAt, last.postId) : null;
    const viewer = {
      user: req.currentUser, userId: req.currentUser.id,
      isAdmin: Boolean(readAdminSession(req)), ignoreMute: true
    };
    const items = [];
    for (const row of pageRows) {
      const loaded = await loadSinglePost(req, String(row.postId), viewer).catch(() => null);
      const base = {
        postId: String(row.postId),
        folderId: row.folderId != null ? String(row.folderId) : null,
        bookmarkedAt: row.bookmarkedAt instanceof Date ? row.bookmarkedAt.toISOString() : row.bookmarkedAt
      };
      if (!loaded || (loaded.post.isHidden && !loaded.isOwner && !loaded.isAdmin)) {
        items.push({ ...base, unavailable: true, post: null });
      } else {
        items.push({ ...base, unavailable: false, post: loaded.post });
      }
    }
    res.json({ items, nextCursor });
  } catch {
    res.status(500).json({ error: 'تعذر تحميل المحفوظات الآن.' });
  }
});

app.post('/api/posts/:id/vote', voteLimiter, votePostLimiter, async (req, res) => {
  const postId = String(req.params.id);
  const optionId = String(req.body?.optionId || '');
  if (!/^\d{1,20}$/.test(postId) || !/^\d{1,20}$/.test(optionId)) {
    return res.status(400).json({ error: 'بيانات التصويت غير صالحة.' });
  }
  const banState = isUserAuthEnabled() ? await loadSessionBanState(req).catch(() => null) : null;
  if (banState && isBannedUserRow(banState)) {
    return res.status(403).json({ error: 'هذا الحساب محظور ولا يمكنه التصويت.' });
  }
  // Protected polls: only the owner, admin, and approved followers may
  // vote; everyone else gets the same 404 as a missing poll.
  const viewer = await loadViewer(req).catch(() => ({ userId: null, isAdmin: false }));
  viewer.ignoreMute = true;
  const loadedPoll = await loadSinglePost(req, postId, viewer).catch(() => null);
  if (!loadedPoll || loadedPoll.post.isHidden || loadedPoll.post.type !== 'poll') {
    return res.status(404).json({ error: 'الاستطلاع غير موجود.' });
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
    const [poll] = await connection.execute(
      `SELECT p.id FROM posts p LEFT JOIN users u ON u.id = p.author_id
       WHERE p.id = ? AND p.post_type = 'poll' AND p.is_hidden = 0
         AND (p.author_id IS NULL OR COALESCE(u.is_banned, 0) = 0)
         AND (? = 1 OR p.author_id IS NULL OR COALESCE(u.is_protected, 0) = 0 OR u.id = ?
              OR EXISTS (SELECT 1 FROM follows vf WHERE vf.follower_id = ? AND vf.following_id = u.id AND vf.status = 'approved'))
         AND (? = 1 OR ? IS NULL OR p.author_id IS NULL OR NOT EXISTS (
              SELECT 1 FROM user_blocks vb
              WHERE (vb.blocker_id = ? AND vb.blocked_id = p.author_id)
                 OR (vb.blocker_id = p.author_id AND vb.blocked_id = ?)))
       FOR UPDATE`,
      [postId, viewer.isAdmin ? 1 : 0, viewer.userId, viewer.userId,
       viewer.isAdmin ? 1 : 0, viewer.userId, viewer.userId, viewer.userId]
    );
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

app.post('/api/posts/:id/report', reportLimiter, reportPostLimiter, async (req, res) => {
  const postId = String(req.params.id);
  if (!/^\d{1,20}$/.test(postId)) return res.status(400).json({ error: 'معرّف المنشور غير صالح.' });
  const reason = validateReportReason(req.body?.reason);
  if (reason === null && String(req.body?.reason || '').trim()) {
    return res.status(400).json({ error: 'سبب البلاغ طويل جدًا. اختصره إلى 500 حرف أو أقل.' });
  }
  try {
    const currentUser = isUserAuthEnabled() ? await loadCurrentUser(req) : null;
    // Same visibility rule as the post page, ancestor chain included, so a
    // reply under a hidden parent cannot be reported either.
    const reportViewer = await loadViewer(req);
    reportViewer.ignoreMute = true;
    const loaded = await loadSinglePost(req, postId, reportViewer);
    if (!loaded || loaded.post.isHidden) return res.status(404).json({ error: 'المنشور غير موجود.' });
    if (currentUser && String(loaded.post.author?.id || '') === currentUser.id) {
      return res.status(400).json({ error: 'لا يمكنك الإبلاغ عن منشورك. يمكنك حذفه بنفسك.' });
    }
    // Reporter identity: the account when signed in, otherwise the signed
    // voter cookie (issued here when missing, exactly like voting).
    let voterId = verifyVoterCookie(parseCookies(req)[VOTER_COOKIE]);
    const issueCookie = !currentUser && !voterId;
    if (!currentUser && !voterId) voterId = crypto.randomUUID();
    const reporterKey = reporterKeyFor({ userId: currentUser?.id || null, voterId });
    try {
      await pool.execute(
        'INSERT INTO post_reports (post_id, reporter_user_id, reporter_key, reason) VALUES (?, ?, ?, ?)',
        [postId, currentUser?.id || null, reporterKey, reason]
      );
    } catch (error) {
      if (error?.code === 'ER_DUP_ENTRY') {
        return res.status(409).json({ error: 'سبق أن بلّغت عن هذا المنشور، وبلاغك قيد المراجعة.' });
      }
      throw error;
    }
    if (issueCookie) {
      res.setHeader('Set-Cookie', cookieOptions(req, signVoterId(voterId), VOTER_COOKIE_MAX_AGE_SEC, VOTER_COOKIE));
    }
    res.status(201).json({ ok: true });
  } catch {
    res.status(500).json({ error: 'تعذر إرسال البلاغ الآن. حاول مجددًا.' });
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
    const removed = await deletePostSubtree(connection, [postId]);
    await connection.commit();
    connection.release();
    connection = null;
    await releasePostMediaRows(removed);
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

app.get('/api/admin/posts', requireAdmin, async (req, res) => {
  const page = parsePostPageParams(req, 200, 200);
  if (!page) return res.status(400).json({ error: 'معاملات الترقيم غير صالحة.' });
  try {
    const { posts, nextCursor } = await loadPostsWithOptions(page.limit, { includeHidden: true, cursor: page.cursor, includeReplies: true, countAllReplies: true, communityScope: 'all', viewer: { userId: null, isAdmin: true } });
    res.json({ posts, nextCursor });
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
  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [rows] = await connection.execute('SELECT id FROM posts WHERE id = ? FOR UPDATE', [postId]);
    if (!rows.length) {
      await connection.rollback();
      return res.status(404).json({ error: 'المنشور غير موجود.' });
    }
    await connection.execute('UPDATE posts SET is_hidden = ? WHERE id = ?', [isHidden ? 1 : 0, postId]);
    await insertAudit(connection, {
      actor: 'admin',
      action: isHidden ? 'post.hide' : 'post.unhide',
      targetType: 'post',
      targetId: postId,
      reason: validateReportReason(req.body?.reason)
    });
    await connection.commit();
    connection.release();
    connection = null;
    res.json({ ok: true, id: postId, isHidden });
  } catch {
    if (connection) await connection.rollback().catch(() => {});
    res.status(500).json({ error: 'تعذر تحديث ظهور المنشور الآن.' });
  } finally {
    connection?.release();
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
    const removed = await deletePostSubtree(connection, [postId]);
    await insertAudit(connection, {
      actor: 'admin',
      action: 'post.delete',
      targetType: 'post',
      targetId: postId
    });
    await connection.commit();
    connection.release();
    connection = null;
    await releasePostMediaRows(removed);
    res.json({ ok: true });
  } catch {
    if (connection) await connection.rollback().catch(() => {});
    res.status(500).json({ error: 'تعذر حذف المنشور الآن.' });
  } finally {
    connection?.release();
  }
});

app.get('/api/admin/users', requireAdmin, async (req, res) => {
  const query = String(req.query.q || '').trim().slice(0, 60);
  try {
    const like = `%${query.replace(/[%_\\]/g, '\\$&')}%`;
    const [rows] = await pool.query(
      `SELECT u.id, u.username, u.display_name AS displayName, u.avatar_url AS avatarUrl,
              u.is_banned AS isBanned, u.is_protected AS isProtected, u.banned_at AS bannedAt, u.ban_reason AS banReason,
              u.created_at AS createdAt,
              (SELECT COUNT(*) FROM posts p WHERE p.author_id = u.id AND p.parent_post_id IS NULL) AS postCount,
              (SELECT COUNT(*) FROM posts p WHERE p.author_id = u.id AND p.parent_post_id IS NOT NULL) AS replyCount
       FROM users u
       WHERE (? = '' OR u.username LIKE ? OR u.display_name LIKE ?)
       ORDER BY u.created_at DESC, u.id DESC LIMIT 100`,
      [query, like, like]
    );
    res.json({
      users: rows.map((row) => ({
        id: String(row.id),
        username: row.username,
        displayName: row.displayName,
        avatarUrl: row.avatarUrl ? mediaGatewayUrl(row.avatarUrl, 'orig') : null,
        isBanned: isBannedUserRow(row),
        isProtected: Boolean(Number(row.isProtected || 0)),
        bannedAt: row.bannedAt instanceof Date ? row.bannedAt.toISOString() : row.bannedAt,
        banReason: row.banReason || null,
        postCount: Number(row.postCount || 0),
        replyCount: Number(row.replyCount || 0),
        createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt
      }))
    });
  } catch {
    res.status(500).json({ error: 'تعذر تحميل المستخدمين الآن.' });
  }
});

app.patch('/api/admin/users/:id/ban', requireAdmin, async (req, res) => {
  const userId = String(req.params.id);
  if (!/^\d{1,20}$/.test(userId)) return res.status(400).json({ error: 'معرّف المستخدم غير صالح.' });
  if (typeof req.body?.banned !== 'boolean') {
    return res.status(400).json({ error: 'قيمة الحظر غير صالحة.' });
  }
  const banned = req.body.banned;
  const reason = validateReportReason(req.body?.reason);
  if (reason === null && String(req.body?.reason || '').trim()) {
    return res.status(400).json({ error: 'سبب الحظر طويل جدًا.' });
  }
  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      'SELECT id, username, is_banned AS isBanned FROM users WHERE id = ? FOR UPDATE',
      [userId]
    );
    if (!rows.length) {
      await connection.rollback();
      return res.status(404).json({ error: 'المستخدم غير موجود.' });
    }
    if (isBannedUserRow(rows[0]) !== banned) {
      // Bumping session_version kills every existing session immediately;
      // unban bumps too so pre-ban tokens stay dead.
      await connection.execute(
        `UPDATE users
         SET is_banned = ?, banned_at = ?, ban_reason = ?,
             session_version = session_version + 1
         WHERE id = ?`,
        [banned ? 1 : 0, banned ? new Date() : null, banned ? reason : null, userId]
      );
      await insertAudit(connection, {
        actor: 'admin',
        action: banned ? 'user.ban' : 'user.unban',
        targetType: 'user',
        targetId: userId,
        reason: banned ? reason : null
      });
    }
    await connection.commit();
    connection.release();
    connection = null;
    res.json({ ok: true, id: userId, isBanned: banned });
  } catch {
    if (connection) await connection.rollback().catch(() => {});
    res.status(500).json({ error: 'تعذر تحديث حالة المستخدم الآن.' });
  } finally {
    connection?.release();
  }
});

app.get('/api/admin/reports', requireAdmin, async (req, res) => {
  const status = ['open', 'resolved', 'dismissed', 'all'].includes(String(req.query.status))
    ? String(req.query.status)
    : 'open';
  try {
    const [rows] = await pool.query(
      `SELECT r.id, r.post_id AS postId, r.reason, r.status,
              r.created_at AS createdAt, r.resolved_at AS resolvedAt,
              p.post_type AS postType, p.content AS postContent, p.is_hidden AS postHidden, p.parent_post_id AS parentPostId,
              pu.username AS postAuthorUsername, pu.display_name AS postAuthorDisplayName,
              rc.slug AS communitySlug, rc.name AS communityName, rc.visibility AS communityVisibility,
              ru.username AS reporterUsername
       FROM post_reports r
       JOIN posts p ON p.id = r.post_id
       LEFT JOIN users pu ON pu.id = p.author_id
       LEFT JOIN communities rc ON rc.id = p.community_id
       LEFT JOIN users ru ON ru.id = r.reporter_user_id
       WHERE (? = 'all' OR r.status = ?)
       ORDER BY r.created_at DESC, r.id DESC LIMIT 200`,
      [status, status]
    );
    const [accountRows] = await pool.query(
      `SELECT r.id, r.reported_user_id AS reportedUserId, r.reason, r.status,
              r.created_at AS createdAt, r.resolved_at AS resolvedAt,
              tu.username AS reportedUsername, tu.display_name AS reportedDisplayName,
              tu.is_banned AS reportedBanned, tu.is_protected AS reportedProtected,
              ru.username AS reporterUsername
       FROM account_reports r
       JOIN users tu ON tu.id = r.reported_user_id
       LEFT JOIN users ru ON ru.id = r.reporter_user_id
       WHERE (? = 'all' OR r.status = ?)
       ORDER BY r.created_at DESC, r.id DESC LIMIT 200`,
      [status, status]
    );
    const accountReports = accountRows.map((row) => ({
      id: String(row.id),
      kind: 'account',
      postId: null,
      post: null,
      reportedUser: {
        id: String(row.reportedUserId),
        username: row.reportedUsername,
        displayName: row.reportedDisplayName,
        isBanned: Boolean(Number(row.reportedBanned || 0)),
        isProtected: Boolean(Number(row.reportedProtected || 0))
      },
      reason: row.reason || null,
      status: row.status,
      createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
      resolvedAt: row.resolvedAt instanceof Date ? row.resolvedAt.toISOString() : row.resolvedAt,
      reporterUsername: row.reporterUsername || null
    }));
    const postReports = rows.map((row) => ({
        id: String(row.id),
        kind: 'post',
        reportedUser: null,
        postId: String(row.postId),
        reason: row.reason || null,
        status: row.status,
        createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
        resolvedAt: row.resolvedAt instanceof Date ? row.resolvedAt.toISOString() : row.resolvedAt,
        post: {
          parentPostId: row.parentPostId != null ? String(row.parentPostId) : null,
          type: row.postType,
          content: String(row.postContent || '').slice(0, 300),
          isHidden: Boolean(Number(row.postHidden)),
          author: row.postAuthorUsername
            ? { username: row.postAuthorUsername, displayName: row.postAuthorDisplayName }
            : null,
          community: row.communitySlug
            ? { slug: row.communitySlug, name: row.communityName, visibility: row.communityVisibility }
            : null
        },
        reporterUsername: row.reporterUsername || null
      }));
    const reports = [...postReports, ...accountReports]
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .slice(0, 200);
    res.json({ reports });
  } catch {
    res.status(500).json({ error: 'تعذر تحميل البلاغات الآن.' });
  }
});

app.patch('/api/admin/reports/:id', requireAdmin, async (req, res) => {
  const reportId = String(req.params.id);
  if (!/^\d{1,20}$/.test(reportId)) return res.status(400).json({ error: 'معرّف البلاغ غير صالح.' });
  const action = String(req.body?.action || '');
  if (!['hide', 'resolve', 'dismiss'].includes(action)) {
    return res.status(400).json({ error: 'إجراء البلاغ غير صالح.' });
  }
  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      'SELECT id, post_id AS postId, status FROM post_reports WHERE id = ? FOR UPDATE',
      [reportId]
    );
    if (!rows.length) {
      await connection.rollback();
      return res.status(404).json({ error: 'البلاغ غير موجود.' });
    }
    const report = rows[0];
    if (report.status !== 'open') {
      await connection.rollback();
      return res.status(409).json({ error: 'هذا البلاغ محسوم من قبل.' });
    }
    if (action === 'hide') {
      await connection.execute('UPDATE posts SET is_hidden = 1 WHERE id = ?', [String(report.postId)]);
    }
    const nextStatus = action === 'dismiss' ? 'dismissed' : 'resolved';
    await connection.execute(
      'UPDATE post_reports SET status = ?, open_flag = NULL, resolved_at = NOW() WHERE id = ?',
      [nextStatus, reportId]
    );
    await insertAudit(connection, {
      actor: 'admin',
      action: `report.${action}`,
      targetType: 'report',
      targetId: reportId,
      reason: validateReportReason(req.body?.reason)
    });
    await connection.commit();
    connection.release();
    connection = null;
    res.json({ ok: true, id: reportId, status: nextStatus, postId: String(report.postId) });
  } catch {
    if (connection) await connection.rollback().catch(() => {});
    res.status(500).json({ error: 'تعذر حسم البلاغ الآن.' });
  } finally {
    connection?.release();
  }
});

// Resolve an account report: dismiss, resolve without action, or ban the
// reported account (same session-killing ban as the users panel).
app.patch('/api/admin/account-reports/:id', requireAdmin, async (req, res) => {
  const reportId = String(req.params.id);
  if (!/^\d{1,20}$/.test(reportId)) return res.status(400).json({ error: 'معرّف البلاغ غير صالح.' });
  const action = String(req.body?.action || '');
  if (!['ban', 'resolve', 'dismiss'].includes(action)) {
    return res.status(400).json({ error: 'إجراء البلاغ غير صالح.' });
  }
  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      'SELECT id, reported_user_id AS reportedUserId, status FROM account_reports WHERE id = ? FOR UPDATE',
      [reportId]
    );
    if (!rows.length) {
      await connection.rollback();
      return res.status(404).json({ error: 'البلاغ غير موجود.' });
    }
    const report = rows[0];
    if (report.status !== 'open') {
      await connection.rollback();
      return res.status(409).json({ error: 'هذا البلاغ محسوم من قبل.' });
    }
    if (action === 'ban') {
      const reason = validateReportReason(req.body?.reason);
      await connection.execute(
        `UPDATE users
         SET is_banned = 1, banned_at = ?, ban_reason = ?,
             session_version = session_version + 1
         WHERE id = ? AND is_banned = 0`,
        [new Date(), reason, String(report.reportedUserId)]
      );
      await insertAudit(connection, {
        actor: 'admin', action: 'user.ban', targetType: 'user',
        targetId: String(report.reportedUserId), reason
      });
    }
    const nextStatus = action === 'dismiss' ? 'dismissed' : 'resolved';
    await connection.execute(
      'UPDATE account_reports SET status = ?, open_flag = NULL, resolved_at = NOW() WHERE id = ?',
      [nextStatus, reportId]
    );
    await insertAudit(connection, {
      actor: 'admin',
      action: `account-report.${action}`,
      targetType: 'account-report',
      targetId: reportId,
      reason: validateReportReason(req.body?.reason)
    });
    await connection.commit();
    res.json({ ok: true, id: reportId, status: nextStatus, reportedUserId: String(report.reportedUserId) });
  } catch {
    if (connection) await connection.rollback().catch(() => {});
    res.status(500).json({ error: 'تعذر حسم البلاغ الآن.' });
  } finally {
    connection?.release();
  }
});

app.get('/api/admin/audit', requireAdmin, async (_req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT id, actor, action, target_type AS targetType, target_id AS targetId,
              reason, created_at AS createdAt
       FROM audit_log ORDER BY created_at DESC, id DESC LIMIT 100`
    );
    res.json({
      entries: rows.map((row) => ({
        id: String(row.id),
        actor: row.actor,
        action: row.action,
        targetType: row.targetType,
        targetId: row.targetId,
        reason: row.reason || null,
        createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt
      }))
    });
  } catch {
    res.status(500).json({ error: 'تعذر تحميل سجل التدقيق الآن.' });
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

app.get('/bookmarks', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(publicDir, 'bookmarks.html'));
});

// Search, hashtag, and notifications pages reuse the main shell; app.js
// renders each mode from the path. Notifications asks guests to sign in.
app.get(['/search', '/notifications', '/messages', '/communities'], (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(publicDir, 'index.html'));
});

app.get('/messages/:username', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(publicDir, 'index.html'));
});

app.get('/c/:slug', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(publicDir, 'index.html'));
});

app.get('/tag/:tag', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(publicDir, 'index.html'));
});

app.get('/u/:username', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(publicDir, 'index.html'));
});

app.get('/p/:id', async (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  try {
    await ensureSchema();
    const loaded = await loadSinglePost(req, String(req.params.id));
    if (!loaded) return res.status(404).sendFile(path.join(publicDir, '404.html'));
    const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
    return res.type('html').send(injectPostMeta(html, postPageMeta(loaded.post)));
  } catch {
    return res.status(503).type('html').send('<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><title>تعذر التحميل — مدونة 3bot</title><p>تعذر تحميل المنشور الآن. حاول مجددًا بعد قليل.</p>');
  }
});

app.get('/admin', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(publicDir, 'admin.html'));
});

app.get('/robots.txt', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.type('text/plain; charset=utf-8').send(buildRobotsTxt());
});

app.get('/sitemap.xml', async (_req, res) => {
  const entries = baseSitemapEntries();
  try {
    await ensureSchema();
    // Protected accounts and their posts never enter the sitemap.
    const [users] = await pool.query(
      'SELECT username, created_at AS createdAt FROM users WHERE is_banned = 0 AND is_protected = 0 ORDER BY created_at DESC LIMIT 500'
    );
    for (const user of users) {
      entries.push({
        path: `/u/${encodeURIComponent(user.username)}`,
        lastmod: user.createdAt instanceof Date ? user.createdAt.toISOString().slice(0, 10) : undefined
      });
    }
    const [posts] = await pool.query(
      `SELECT p.id, p.created_at AS createdAt
       FROM posts p LEFT JOIN users u ON u.id = p.author_id
       LEFT JOIN posts qp ON qp.id = p.quoted_post_id
       LEFT JOIN users qu ON qu.id = qp.author_id
       WHERE p.is_hidden = 0 AND p.parent_post_id IS NULL AND p.community_id IS NULL
         AND (p.author_id IS NULL OR (u.is_banned = 0 AND u.is_protected = 0))
         AND (p.quoted_post_id IS NULL OR qp.id IS NULL OR qp.author_id IS NULL OR qu.is_protected = 0)
       ORDER BY p.created_at DESC LIMIT 500`
    );
    for (const post of posts) {
      entries.push({
        path: postPath(post.id),
        lastmod: post.createdAt instanceof Date ? post.createdAt.toISOString().slice(0, 10) : undefined
      });
    }
    // Only public, non-hidden communities are listed; their posts and all
    // private communities stay out of the sitemap.
    const [communities] = await pool.query(
      "SELECT slug, created_at AS createdAt FROM communities WHERE visibility = 'public' AND is_hidden = 0 ORDER BY created_at DESC LIMIT 500"
    );
    for (const community of communities) {
      entries.push({
        path: `/c/${encodeURIComponent(community.slug)}`,
        lastmod: community.createdAt instanceof Date ? community.createdAt.toISOString().slice(0, 10) : undefined
      });
    }
    entries.push({ path: '/communities' });
  } catch {
    // Sitemap stays valid with the static pages when the database is down.
  }
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.type('application/xml; charset=utf-8').send(buildSitemapXml(entries));
});

// Browsers accept the PNG icon bytes at the conventional .ico URL; serving
// the existing site icon avoids shipping a separate binary asset.
app.get('/favicon.ico', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=604800');
  res.type('image/x-icon');
  res.sendFile(path.join(publicDir, 'icons', 'icon-192.png'));
});

app.use(express.static(publicDir, { index: 'index.html', etag: true, setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') }));
app.use((req, res) => {
  if (wantsHtmlNotFound(req.path, req.get('accept'))) {
    return res.status(404).sendFile(path.join(publicDir, '404.html'));
  }
  return res.status(404).json({ error: 'الصفحة غير موجودة.' });
});
app.use((error, _req, res, _next) => {
  if (error?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'بيانات الطلب غير صالحة.' });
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
