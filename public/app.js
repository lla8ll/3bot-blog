const form = document.querySelector('#postForm');
const typeField = document.querySelector('#postType');
const contentField = document.querySelector('#postContent');
const mediaField = document.querySelector('#mediaField');
const mediaInput = document.querySelector('#mediaFile');
const pollField = document.querySelector('#pollField');
const optionsHost = document.querySelector('#pollOptions');
const formMessage = document.querySelector('#formMessage');
const feed = document.querySelector('#feed');
const submitButton = document.querySelector('#submitPost');
const MAX_OPTIONS = 6;
const MAX_CONTENT_LENGTH = 100000;
const FEED_PREVIEW_CHARS = 480;
const FEED_PREVIEW_LINES = 8;

const profileMatch = location.pathname.match(/^\/u\/([^/]+)\/?$/);
const profileUsername = profileMatch ? decodeURIComponent(profileMatch[1]).toLowerCase() : null;
const postMatch = location.pathname.match(/^\/p\/(\d{1,20})\/?$/);
const singlePostId = postMatch ? postMatch[1] : null;
let currentUser = null;
let isAdmin = false;
let profileUser = null;
let isProfileOwner = false;
let nextCursor = null;
const PAGE_LIMIT = 20;

const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const VIDEO_TYPES = new Set(['video/mp4', 'video/webm']);

async function uploadMediaToCloudinary(file, type) {
  if (file.size > MAX_MEDIA_BYTES) {
    throw new Error('حجم الملف يتجاوز الحد الأقصى وهو 25 ميغابايت.');
  }
  const allowed = type === 'video' ? VIDEO_TYPES : IMAGE_TYPES;
  if (file.type && !allowed.has(file.type)) {
    throw new Error('صيغة الملف غير مدعومة أو لا تطابق نوع المشاركة.');
  }
  const signResponse = await fetch('/api/uploads/sign', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ resourceType: type, contentType: file.type })
  });
  const sign = await signResponse.json().catch(() => ({}));
  if (!signResponse.ok) throw new Error(sign.error || 'تعذر تجهيز رفع الملف.');

  if (sign.provider === 'r2') {
    const putResponse = await fetch(sign.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': sign.contentType },
      body: file
    });
    if (!putResponse.ok) throw new Error('تعذر رفع الملف إلى التخزين الدائم. حاول مجددًا.');
    return { mediaUrl: sign.mediaUrl, mediaPublicId: sign.mediaPublicId };
  }

  const payload = new FormData();
  payload.append('file', file);
  payload.append('api_key', sign.apiKey);
  payload.append('timestamp', String(sign.timestamp));
  payload.append('signature', sign.signature);
  payload.append('folder', sign.folder);
  payload.append('public_id', sign.publicId);
  payload.append('allowed_formats', sign.allowedFormats);
  payload.append('overwrite', String(sign.overwrite));

  const uploadResponse = await fetch(sign.uploadUrl, { method: 'POST', body: payload });
  const uploaded = await uploadResponse.json().catch(() => ({}));
  if (!uploadResponse.ok || !uploaded.secure_url || !uploaded.public_id) {
    const message = (uploaded && uploaded.error && uploaded.error.message) || 'تعذر رفع الملف إلى التخزين الدائم. حاول مجددًا.';
    throw new Error(message);
  }
  return { mediaUrl: uploaded.secure_url, mediaPublicId: uploaded.public_id };
}



function addOption(value = '') {
  if (optionsHost.children.length >= MAX_OPTIONS) return;
  const input = document.createElement('input');
  input.className = 'option-input';
  input.type = 'text';
  input.maxLength = 100;
  input.placeholder = `الخيار ${optionsHost.children.length + 1}`;
  input.setAttribute('aria-label', `خيار استطلاع ${optionsHost.children.length + 1}`);
  input.value = value;
  optionsHost.append(input);
  document.querySelector('#addOption').disabled = optionsHost.children.length >= MAX_OPTIONS;
}

function syncComposer() {
  const type = typeField.value;
  const isMedia = type === 'image' || type === 'video';
  mediaField.hidden = !isMedia;
  pollField.hidden = type !== 'poll';
  mediaInput.accept = type === 'video' ? 'video/mp4,video/webm' : 'image/jpeg,image/png,image/webp,image/gif';
  document.querySelector('#mediaLabel').textContent = type === 'video' ? 'اختر فيديو (MP4 أو WEBM)' : 'اختر صورة';
  contentField.placeholder = type === 'poll' ? 'اكتب سؤال الاستطلاع...' : (isMedia ? 'أضف وصفًا اختياريًا...' : 'اكتب فكرتك هنا...');
  contentField.required = type === 'text' || type === 'poll';
  if (type === 'poll' && optionsHost.children.length === 0) { addOption(); addOption(); }
}

typeField.addEventListener('change', syncComposer);
document.querySelector('#addOption').addEventListener('click', () => addOption());
function updateCharCount() {
  const count = contentField.value.length;
  const label = document.querySelector('#charCount');
  if (label) label.textContent = `${count} حرف`;
}

contentField.addEventListener('input', updateCharCount);
document.querySelector('#refreshButton').addEventListener('click', loadPosts);

function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function showToast(message, type = 'success') {
  const stack = document.querySelector('#toastStack');
  if (!stack) return;
  const titles = { success: 'تم بنجاح', error: 'تعذر إكمال الإجراء', info: 'تنبيه' };
  const icons = { success: '✓', error: '!', info: 'i' };
  const toast = make('section', `toast toast--${type}`);
  toast.setAttribute('role', type === 'error' ? 'alert' : 'status');
  const icon = make('span', 'toast-icon', icons[type] || icons.info);
  icon.setAttribute('aria-hidden', 'true');
  const copy = make('div', 'toast-copy');
  copy.append(make('strong', 'toast-title', titles[type] || titles.info));
  copy.append(make('p', 'toast-message', message));
  const close = make('button', 'toast-close', '×');
  close.type = 'button';
  close.setAttribute('aria-label', 'إغلاق التنبيه');
  toast.append(icon, copy, close);
  stack.append(toast);
  while (stack.children.length > 3) stack.firstElementChild.remove();

  let timer;
  const dismiss = () => {
    window.clearTimeout(timer);
    toast.dataset.leaving = 'true';
    toast.addEventListener('animationend', () => toast.remove(), { once: true });
    window.setTimeout(() => toast.remove(), 250);
  };
  close.addEventListener('click', dismiss);
  timer = window.setTimeout(dismiss, 5500);
}

function renderPostContent(post, { full = false } = {}) {
  const text = String(post.content || '');
  const paragraph = make('p', 'post-content', text);
  const lineCount = text.split('\n').length;
  const needsToggle = !full && (post.contentTruncated || text.length > FEED_PREVIEW_CHARS || lineCount > FEED_PREVIEW_LINES);
  if (!needsToggle) return paragraph;

  paragraph.classList.add('is-collapsed');
  const wrap = make('div', 'post-content-wrap');
  const toggle = make('button', 'read-more', 'عرض المزيد');
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', 'false');
  let fullLoaded = !post.contentTruncated;
  toggle.addEventListener('click', async () => {
    const expanding = paragraph.classList.contains('is-collapsed');
    if (expanding && !fullLoaded) {
      // List responses carry excerpts; fetch the full text once on expand.
      toggle.disabled = true;
      try {
        const response = await fetch(`/api/posts/${encodeURIComponent(post.id)}`, {
          headers: { Accept: 'application/json' }, credentials: 'same-origin'
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data.post) throw new Error(data.error || 'تعذر تحميل النص الكامل.');
        post.content = data.post.content;
        post.contentTruncated = false;
        paragraph.textContent = post.content;
        fullLoaded = true;
      } catch (error) {
        showToast(error.message || 'تعذر تحميل النص الكامل.', 'error');
        toggle.disabled = false;
        return;
      }
      toggle.disabled = false;
    }
    const collapsed = paragraph.classList.toggle('is-collapsed');
    toggle.textContent = collapsed ? 'عرض المزيد' : 'عرض أقل';
    toggle.setAttribute('aria-expanded', String(!collapsed));
  });
  wrap.append(paragraph, toggle);
  return wrap;
}

function renderAuthor(post) {
  const author = post.author;
  const wrap = make('div', 'post-author');
  const avatar = make('span', 'author-avatar');
  avatar.setAttribute('aria-hidden', 'true');
  if (author?.avatarUrl) {
    const image = document.createElement('img');
    image.src = author.avatarDisplayUrl || author.avatarUrl;
    image.alt = '';
    image.width = 80;
    image.height = 80;
    image.loading = 'lazy';
    avatar.append(image);
  } else {
    avatar.textContent = author ? (author.displayName || author.username || '?').trim().charAt(0) : '3';
  }
  const copy = make('span', 'author-copy');
  if (author) {
    const name = make('a', 'author-name', author.displayName || author.username);
    name.href = `/u/${encodeURIComponent(author.username)}`;
    copy.append(name, make('span', 'author-username', `@${author.username}`));
  } else {
    copy.append(make('span', 'author-name', 'مدونة 3bot'), make('span', 'author-username', 'صاحب المدونة'));
  }
  wrap.append(avatar, copy);
  return wrap;
}

async function reportPost(post, button) {
  const reason = window.prompt('سبب البلاغ (اختياري). سيصل بلاغك إلى إدارة المدونة لمراجعته:', '');
  if (reason === null) return;
  button.disabled = true;
  try {
    const response = await fetch(`/api/posts/${encodeURIComponent(post.id)}/report`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ reason: reason.trim() })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر إرسال البلاغ.');
    showToast('وصل بلاغك إلى إدارة المدونة. شكرًا لك.', 'success');
    button.textContent = 'تم الإبلاغ';
  } catch (error) {
    button.disabled = false;
    showToast(error.message || 'تعذر إرسال البلاغ.', 'error');
  }
}

async function deleteOwnPost(post, button) {
  const warning = Number(post.replyCount || 0) > 0
    ? 'حذف هذا المنشور وكل الردود تحته نهائيًا؟'
    : 'حذف هذا المنشور نهائيًا؟';
  if (!window.confirm(warning)) return;
  button.disabled = true;
  try {
    const response = await fetch(`/api/posts/${encodeURIComponent(post.id)}`, {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' }
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر حذف المنشور.');
    showToast('تم حذف المنشور.', 'success');
    if (singlePostId) {
      location.href = post.parentPostId
        ? `/p/${encodeURIComponent(post.parentPostId)}`
        : (post.author ? `/u/${encodeURIComponent(post.author.username)}` : '/');
      return;
    }
    await loadPosts();
  } catch (error) {
    button.disabled = false;
    showToast(error.message || 'تعذر حذف المنشور.', 'error');
  }
}


async function sharePost(post, button) {
  const url = `${location.origin}/p/${encodeURIComponent(post.id)}`;
  const title = 'منشور في مدونة 3bot';
  try {
    if (navigator.share) {
      await navigator.share({ title, url });
      return;
    }
    throw new Error('share-unavailable');
  } catch (error) {
    if (error?.name === 'AbortError') return;
    try {
      await navigator.clipboard.writeText(url);
      showToast('نُسخ رابط المنشور.', 'success');
      const original = button.textContent;
      button.textContent = 'نُسخ الرابط';
      window.setTimeout(() => { button.textContent = original; }, 2000);
    } catch {
      window.prompt('انسخ رابط المنشور:', url);
    }
  }
}

function replyCountLabel(count) {
  const n = Number(count || 0);
  if (n === 0) return 'لا ردود بعد';
  if (n === 1) return 'رد واحد';
  if (n === 2) return 'ردان';
  if (n <= 10) return `${n} ردود`;
  return `${n} ردًا`;
}

function renderPost(post, { single = false } = {}) {
  const card = make('article', 'post-card');
  card.id = `post-${post.id}`;
  card.dataset.type = post.type || '';
  card.append(renderAuthor(post));
  const meta = make('div', 'post-meta');
  const kindLabel = {text:'منشور نصي',image:'صورة',video:'فيديو',poll:'استطلاع رأي'}[post.type] || 'مشاركة';
  const kind = post.isReply ? `رد · ${kindLabel}` : kindLabel;
  const metaStart = make('span', 'post-meta-start');
  metaStart.append(make('span', 'post-kind', kind));
  if (post.isHidden) metaStart.append(make('span', 'hidden-badge', 'مخفي عن الزوّار'));
  meta.append(metaStart);
  const date = new Date(post.createdAt);
  const metaEnd = make('span', 'post-meta-end');
  metaEnd.append(make('time', '', Number.isNaN(date.valueOf()) ? '' : new Intl.DateTimeFormat('ar', {dateStyle:'medium', timeStyle:'short'}).format(date)));
  if (currentUser && post.author && String(post.author.id) === String(currentUser.id)) {
    const deleteButton = make('button', 'delete-post-button', 'حذف');
    deleteButton.type = 'button';
    deleteButton.addEventListener('click', () => deleteOwnPost(post, deleteButton));
    metaEnd.append(deleteButton);
  } else {
    const reportButton = make('button', 'report-post-button', 'بلاغ');
    reportButton.type = 'button';
    reportButton.setAttribute('aria-label', 'الإبلاغ عن هذا المنشور');
    reportButton.addEventListener('click', () => reportPost(post, reportButton));
    metaEnd.append(reportButton);
  }
  const shareButton = make('button', 'share-post-button', 'مشاركة');
  shareButton.type = 'button';
  shareButton.setAttribute('aria-label', 'نسخ أو مشاركة رابط هذا المنشور');
  shareButton.addEventListener('click', () => sharePost(post, shareButton));
  metaEnd.append(shareButton);
  if (!single) {
    const openLink = make('a', 'open-post-link', 'فتح المنشور');
    openLink.href = `/p/${encodeURIComponent(post.id)}`;
    metaEnd.append(openLink);
  }
  meta.append(metaEnd);
  card.append(meta);
  if (post.content) card.append(renderPostContent(post, { full: single }));
  if (post.type === 'image' && post.mediaUrl) {
    const image = document.createElement('img');
    image.className = 'post-image';
    image.src = post.mediaDisplayUrl || post.mediaUrl;
    image.alt = post.mediaAlt || 'صورة منشورة';
    image.width = 1200;
    image.height = 900;
    image.loading = 'lazy';
    image.decoding = 'async';
    card.append(image);
  }
  if (post.type === 'video' && post.mediaUrl) {
    const video = document.createElement('video');
    video.className = 'post-video';
    video.src = post.mediaDisplayUrl || post.mediaUrl;
    if (post.mediaPosterUrl) video.poster = post.mediaPosterUrl;
    video.width = 1280;
    video.height = 720;
    video.controls = true;
    video.preload = 'metadata';
    card.append(video);
  }
  if (post.type === 'poll') renderPoll(card, post);
  const actions = make('div', 'post-actions');
  const replyLink = make('a', 'reply-link', 'رد');
  replyLink.href = single ? '#replyComposer' : `/p/${encodeURIComponent(post.id)}#replyComposer`;
  replyLink.setAttribute('aria-label', 'الرد على هذا المنشور');
  if (single) {
    replyLink.addEventListener('click', (event) => {
      const composer = document.querySelector('#replyContent');
      if (composer) { event.preventDefault(); composer.focus(); composer.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
    });
  }
  const countLink = make('a', 'reply-count', replyCountLabel(post.replyCount));
  countLink.href = single ? '#replies' : `/p/${encodeURIComponent(post.id)}#replies`;
  actions.append(replyLink, countLink);
  card.append(actions);
  if (!single) {
    card.classList.add('is-clickable');
    card.addEventListener('click', (event) => {
      if (event.target.closest('a, button, video, input, select, textarea, label')) return;
      location.href = `/p/${encodeURIComponent(post.id)}`;
    });
  }
  return card;
}

function renderPoll(card, post) {
  const options = post.options || [];
  const total = options.reduce((sum, option) => sum + Number(option.votes || 0), 0);
  // The server-signed voter cookie is the identity; localStorage only
  // remembers which option to highlight as "your vote" (legacy value: 'yes').
  const storedVote = localStorage.getItem(`3bot-voted-${post.id}`);
  const voted = Boolean(storedVote);
  const list = make('div', 'poll-list');
  for (const option of options) {
    const mine = storedVote === String(option.id);
    const button = document.createElement('button');
    button.type = 'button'; button.className = `poll-option${voted ? ' voted' : ''}${mine ? ' mine' : ''}`;
    button.setAttribute('aria-pressed', String(mine));
    const ratio = total ? Math.round((Number(option.votes) / total) * 100) : 0;
    const bar = make('span', 'poll-bar'); bar.style.width = `${ratio}%`;
    button.append(bar, make('span', 'poll-option-label', mine ? `${option.label} ✓ صوتك` : option.label), make('span', 'poll-vote-count', voted || total ? `${ratio}% · ${option.votes}` : 'صوّت'));
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        const response = await fetch(`/api/posts/${encodeURIComponent(post.id)}/vote`, {
          method: 'POST', credentials: 'same-origin', headers: {'Content-Type':'application/json'},
          body: JSON.stringify({optionId: option.id})
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'تعذر تسجيل التصويت.');
        localStorage.setItem(`3bot-voted-${post.id}`, String(option.id));
        showToast(result.changed ? 'تم تغيير صوتك بنجاح.' : 'تم تسجيل صوتك بنجاح.', 'success');
        await loadPosts();
      } catch (error) {
        button.disabled = false;
        showMessage(error.message, true);
      }
    });
    list.append(button);
  }
  card.append(list, make('p', 'vote-hint', voted ? 'صوتك مسجل من هذا المتصفح، ويمكنك تغيير اختيارك.' : 'يمكن التصويت مرة واحدة من هذا المتصفح، وتغيير الاختيار لاحقًا.'));
}

function setMeta(selector, attr, value) {
  let el = document.querySelector(selector);
  if (!el) {
    el = document.createElement('meta');
    const [, name] = selector.match(/\[(?:name|property)="([^"]+)"\]/) || [];
    if (name) el.setAttribute(selector.includes('property=') ? 'property' : 'name', name);
    document.head.append(el);
  }
  el.setAttribute(attr, value);
}

function applyProfileHeader(data) {
  profileUser = data.user;
  isProfileOwner = Boolean(data.isOwner);
  document.title = `${profileUser.displayName} (@${profileUser.username}) — مدونة 3bot`;
  const profileUrl = `${location.origin}/u/${encodeURIComponent(profileUser.username)}`;
  const profileDesc = profileUser.bio
    ? profileUser.bio.slice(0, 200)
    : `منشورات ${profileUser.displayName} في مدونة 3bot.`;
  setMeta('meta[name="description"]', 'content', profileDesc);
  setMeta('meta[property="og:title"]', 'content', document.title);
  setMeta('meta[property="og:description"]', 'content', profileDesc);
  setMeta('meta[property="og:url"]', 'content', profileUrl);
  setMeta('meta[name="twitter:title"]', 'content', document.title);
  setMeta('meta[name="twitter:description"]', 'content', profileDesc);
  let canonical = document.querySelector('link[rel="canonical"]');
  if (!canonical) {
    canonical = document.createElement('link');
    canonical.rel = 'canonical';
    document.head.append(canonical);
  }
  canonical.href = profileUrl;
  const profileHead = document.querySelector('#profileHead');
  if (profileHead) profileHead.hidden = false;
  const homeEyebrow = document.querySelector('#heroEyebrowHome');
  if (homeEyebrow) homeEyebrow.hidden = true;
  const homeTitle = document.querySelector('#heroTitleHome');
  if (homeTitle) homeTitle.hidden = true;
  const eyebrow = document.querySelector('#heroEyebrow');
  if (eyebrow) eyebrow.textContent = isProfileOwner ? 'صفحتك الخاصة' : 'صفحة شخصية';
  const title = document.querySelector('#heroTitle');
  if (title) title.textContent = profileUser.displayName;
  const profileAvatar = document.querySelector('#profileAvatar');
  if (profileAvatar) {
    profileAvatar.replaceChildren();
    if (profileUser.avatarUrl) {
      const image = document.createElement('img');
      image.src = profileUser.avatarDisplayUrl || profileUser.avatarUrl;
      image.alt = '';
      image.width = 160;
      image.height = 160;
      profileAvatar.append(image);
    } else {
      profileAvatar.textContent = (profileUser.displayName || profileUser.username || '?').trim().charAt(0);
    }
  }
  const profileBio = document.querySelector('#profileBio');
  if (profileBio) {
    profileBio.textContent = profileUser.bio || '';
    profileBio.hidden = !profileUser.bio;
  }
  const editButton = document.querySelector('#editProfileButton');
  if (editButton) editButton.hidden = !isProfileOwner;
  const joined = profileUser.createdAt ? new Date(profileUser.createdAt) : null;
  const joinedText = joined && !Number.isNaN(joined.valueOf())
    ? ` · عضو منذ ${new Intl.DateTimeFormat('ar', {dateStyle:'medium'}).format(joined)}`
    : '';
  const intro = document.querySelector('#heroIntro');
  if (intro) intro.textContent = `@${profileUser.username} · ${data.postCount} منشور عام${joinedText}`;
  const features = document.querySelector('#features');
  if (features) features.hidden = true;
  const feedEyebrow = document.querySelector('#feedEyebrow');
  if (feedEyebrow) feedEyebrow.textContent = 'المنشورات العامة';
  const feedTitle = document.querySelector('#feedTitle');
  if (feedTitle) feedTitle.textContent = isProfileOwner ? 'منشوراتك' : `منشورات ${profileUser.displayName}`;
  const composerTitle = document.querySelector('#composerTitle');
  if (composerTitle) composerTitle.textContent = 'اكتب في صفحتك';
  syncPublisherVisibility();
}

function feedUrl(cursor) {
  const base = profileUsername ? `/api/users/${encodeURIComponent(profileUsername)}` : '/api/posts';
  const params = new URLSearchParams({ limit: String(PAGE_LIMIT) });
  if (cursor) params.set('cursor', cursor);
  return `${base}?${params}`;
}

function appendLoadMoreButton() {
  document.querySelector('#loadMorePosts')?.remove();
  if (!nextCursor) return;
  const button = make('button', 'button button-secondary load-more', 'تحميل المزيد');
  button.type = 'button';
  button.id = 'loadMorePosts';
  button.addEventListener('click', async () => {
    button.disabled = true;
    button.textContent = 'جارٍ التحميل...';
    try {
      const response = await fetch(feedUrl(nextCursor), { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'تعذر تحميل المزيد.');
      nextCursor = data.nextCursor || null;
      button.remove();
      for (const post of data.posts || []) feed.append(renderPost(post));
      appendLoadMoreButton();
    } catch (error) {
      button.disabled = false;
      button.textContent = 'تحميل المزيد';
      showToast(error.message || 'تعذر تحميل المزيد.', 'error');
    }
  });
  feed.append(button);
}

function applyPostMeta(post) {
  const authorName = post.author?.displayName || post.author?.username || 'مدونة 3bot';
  const excerpt = String(post.content || '').replace(/\s+/g, ' ').trim();
  const title = `${excerpt ? [...excerpt].slice(0, 70).join('') : `منشور من ${authorName}`} — مدونة 3bot`;
  const description = excerpt ? [...excerpt].slice(0, 200).join('') : `منشور من ${authorName} في مدونة 3bot.`;
  const url = `${location.origin}/p/${encodeURIComponent(post.id)}`;
  document.title = title;
  setMeta('meta[name="description"]', 'content', description);
  setMeta('meta[property="og:title"]', 'content', title);
  setMeta('meta[property="og:description"]', 'content', description);
  setMeta('meta[property="og:url"]', 'content', url);
  if (post.type === 'image' && post.mediaUrl) {
    setMeta('meta[property="og:image"]', 'content', post.mediaUrl);
    setMeta('meta[name="twitter:image"]', 'content', post.mediaUrl);
  }
  setMeta('meta[name="twitter:title"]', 'content', title);
  setMeta('meta[name="twitter:description"]', 'content', description);
  let canonical = document.querySelector('link[rel="canonical"]');
  if (!canonical) {
    canonical = document.createElement('link');
    canonical.rel = 'canonical';
    document.head.append(canonical);
  }
  canonical.href = url;
}

function renderParentContext(post) {
  if (!post.parent) return null;
  const box = make('section', 'parent-context');
  const authorName = post.parent.author?.displayName || post.parent.author?.username || 'مدونة 3bot';
  box.append(make('p', 'parent-context-label', `رد على منشور ${authorName}`));
  if (post.parent.content) box.append(make('p', 'parent-context-content', post.parent.content));
  const link = make('a', 'parent-context-link', 'فتح المنشور الأب');
  link.href = `/p/${encodeURIComponent(post.parent.id)}`;
  box.append(link);
  return box;
}

function renderReplyComposer(post) {
  const section = make('section', 'reply-composer');
  section.id = 'replyComposer';
  section.append(make('h3', 'reply-composer-title', 'اكتب ردًا'));
  if (!currentUser && !isAdmin) {
    const prompt = make('p', 'reply-login-prompt', 'سجّل الدخول لتتمكن من الرد على هذا المنشور.');
    const login = make('a', 'button button-small button-primary', 'تسجيل الدخول');
    login.href = '/login';
    const register = make('a', 'button button-small button-outline', 'إنشاء حساب');
    register.href = '/register';
    const row = make('div', 'reply-login-actions');
    row.append(login, register);
    section.append(prompt, row);
    return section;
  }
  if (post.isHidden) {
    section.append(make('p', 'reply-login-prompt', 'هذا المنشور مخفي، فلا يمكن الرد عليه.'));
    return section;
  }
  const formEl = make('form', 'reply-form');
  const typeSelect = make('select', 'reply-type');
  typeSelect.setAttribute('aria-label', 'نوع الرد');
  for (const [value, label] of [['text', 'رد نصي'], ['image', 'صورة'], ['video', 'فيديو']]) {
    const option = make('option', '', label);
    option.value = value;
    typeSelect.append(option);
  }
  const textarea = make('textarea', 'reply-content');
  textarea.id = 'replyContent';
  textarea.maxLength = MAX_CONTENT_LENGTH;
  textarea.placeholder = 'اكتب ردك هنا...';
  textarea.setAttribute('aria-label', 'نص الرد');
  const fileInput = make('input', 'reply-file');
  fileInput.type = 'file';
  fileInput.hidden = true;
  fileInput.setAttribute('aria-label', 'ملف الرد');
  const message = make('p', 'form-message', '');
  message.setAttribute('role', 'status');
  message.setAttribute('aria-live', 'polite');
  const submit = make('button', 'button button-primary', 'نشر الرد');
  submit.type = 'submit';
  const syncReplyForm = () => {
    const type = typeSelect.value;
    const isMedia = type === 'image' || type === 'video';
    fileInput.hidden = !isMedia;
    fileInput.accept = type === 'video' ? 'video/mp4,video/webm' : 'image/jpeg,image/png,image/webp,image/gif';
    textarea.placeholder = isMedia ? 'أضف وصفًا اختياريًا لردك...' : 'اكتب ردك هنا...';
  };
  typeSelect.addEventListener('change', syncReplyForm);
  syncReplyForm();
  formEl.addEventListener('submit', async (event) => {
    event.preventDefault();
    const type = typeSelect.value;
    const content = textarea.value.trim();
    const file = fileInput.files[0];
    const fail = (text) => { message.textContent = text; message.className = 'form-message error'; showToast(text, 'error'); };
    if (type === 'text' && !content) return fail('اكتب نص الرد أولًا.');
    if (content.length > MAX_CONTENT_LENGTH) return fail('النص أطول من الحد المسموح.');
    if ((type === 'image' || type === 'video') && !file) return fail('اختر ملفًا قبل نشر الرد.');
    if (file && file.size > MAX_MEDIA_BYTES) return fail('حجم الملف يتجاوز الحد الأقصى وهو 25 ميغابايت.');
    submit.disabled = true;
    submit.textContent = 'جارٍ نشر الرد...';
    message.textContent = '';
    try {
      let body = { type, content };
      if (type === 'image' || type === 'video') {
        const uploaded = await uploadMediaToCloudinary(file, type);
        body = { ...body, mediaUrl: uploaded.mediaUrl, mediaPublicId: uploaded.mediaPublicId };
      }
      const response = await fetch(`/api/posts/${encodeURIComponent(post.id)}/replies`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body)
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || 'تعذر نشر الرد.');
      showToast('تم نشر ردك بنجاح.', 'success');
      await loadSinglePost();
      document.querySelector('#replies')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (error) {
      fail(error.message || 'حدث خطأ أثناء نشر الرد.');
    } finally {
      submit.disabled = false;
      submit.textContent = 'نشر الرد';
    }
  });
  formEl.append(typeSelect, textarea, fileInput, submit, message);
  section.append(formEl);
  return section;
}

async function loadRepliesSection(post) {
  const section = make('section', 'replies-section');
  section.id = 'replies';
  section.append(make('h3', 'replies-title', `الردود (${replyCountLabel(post.replyCount)})`));
  const list = make('div', 'replies-list');
  list.append(make('p', 'loading-state', 'جارٍ تحميل الردود...'));
  section.append(list);
  let cursor = null;
  const appendReplies = async (first) => {
    const params = new URLSearchParams({ limit: '20' });
    if (cursor) params.set('cursor', cursor);
    const response = await fetch(`/api/posts/${encodeURIComponent(post.id)}/replies?${params}`, {
      headers: { Accept: 'application/json' }, credentials: 'same-origin'
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر تحميل الردود.');
    if (first) list.replaceChildren();
    cursor = data.nextCursor || null;
    if (first && !(data.replies || []).length) {
      list.append(make('p', 'empty-state', 'لا ردود على هذا المنشور بعد. كن أول من يرد.'));
    }
    for (const reply of data.replies || []) list.append(renderPost(reply));
    section.querySelector('#loadMoreReplies')?.remove();
    if (cursor) {
      const more = make('button', 'button button-secondary load-more', 'تحميل المزيد من الردود');
      more.type = 'button';
      more.id = 'loadMoreReplies';
      more.addEventListener('click', async () => {
        more.disabled = true;
        more.textContent = 'جارٍ التحميل...';
        try { await appendReplies(false); }
        catch (error) {
          more.disabled = false;
          more.textContent = 'تحميل المزيد من الردود';
          showToast(error.message || 'تعذر تحميل المزيد من الردود.', 'error');
        }
      });
      section.append(more);
    }
  };
  appendReplies(true).catch((error) => {
    list.replaceChildren(make('p', 'empty-state', error.message || 'تعذر تحميل الردود.'));
  });
  return section;
}

async function loadSinglePost() {
  feed.replaceChildren(make('p', 'loading-state', 'جارٍ تحميل المنشور...'));
  const hero = document.querySelector('.hero');
  if (hero) hero.hidden = true;
  const feedEyebrow = document.querySelector('#feedEyebrow');
  if (feedEyebrow) feedEyebrow.textContent = 'المنشور';
  const feedTitle = document.querySelector('#feedTitle');
  if (feedTitle) feedTitle.textContent = 'المنشور';
  try {
    const response = await fetch(`/api/posts/${encodeURIComponent(singlePostId)}`, {
      headers: { Accept: 'application/json' }, credentials: 'same-origin'
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.post) throw new Error(data.error || 'المنشور غير موجود.');
    applyPostMeta(data.post);
    feed.replaceChildren();
    const parentContext = renderParentContext(data.post);
    if (parentContext) feed.append(parentContext);
    feed.append(renderPost(data.post, { single: true }));
    feed.append(renderReplyComposer(data.post));
    feed.append(await loadRepliesSection(data.post));
    const back = make('a', 'button button-outline back-to-feed', 'عودة إلى المشاركات');
    back.href = '/';
    feed.append(back);
    if (location.hash === '#replyComposer') {
      document.querySelector('#replyContent')?.focus();
    } else if (location.hash === '#replies') {
      document.querySelector('#replies')?.scrollIntoView({ block: 'start' });
    }
  } catch (error) {
    document.title = 'المنشور غير موجود — مدونة 3bot';
    feed.replaceChildren(make('p', 'empty-state', error.message || 'المنشور غير موجود.'));
    const back = make('a', 'button button-outline back-to-feed', 'عودة إلى المشاركات');
    back.href = '/';
    feed.append(back);
  }
}

async function loadPosts() {
  if (singlePostId) return loadSinglePost();
  nextCursor = null;
  feed.replaceChildren(make('p', 'loading-state', 'جارٍ تحميل المشاركات...'));
  try {
    const response = await fetch(feedUrl(null), {headers:{'Accept':'application/json'}, credentials:'same-origin'});
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (profileUsername && response.status === 404) {
        document.title = 'المستخدم غير موجود — مدونة 3bot';
        const title = document.querySelector('#heroTitleHome');
        if (title) title.textContent = 'هذا المستخدم غير موجود';
        const intro = document.querySelector('#heroIntro');
        if (intro) intro.textContent = 'تأكد من اسم المستخدم، أو ارجع إلى الصفحة الرئيسية.';
        const features = document.querySelector('#features');
        if (features) features.hidden = true;
      }
      throw new Error(data.error || 'تعذر تحميل المشاركات.');
    }
    if (profileUsername) applyProfileHeader(data);
    nextCursor = data.nextCursor || null;
    feed.replaceChildren();
    if (!data.posts.length) {
      if (profileUsername) {
        const emptyText = isProfileOwner
          ? 'لا توجد منشورات في صفحتك بعد. اكتب أول منشور لك.'
          : 'لا توجد منشورات عامة في هذه الصفحة بعد.';
        feed.append(make('p', 'empty-state', emptyText));
        return;
      }
      const empty = make('div', 'empty-state empty-cta');
      empty.append(make('p', '', 'أهلًا بك في مدونة 3bot! لا توجد مشاركات حتى الآن — كن أول من ينشر فكرة أو صورة أو استطلاعًا.'));
      const cta = make('a', 'button button-primary', (currentUser || isAdmin) ? 'انشر أول مشاركة' : 'أنشئ حسابك وانشر أول مشاركة');
      cta.href = (currentUser || isAdmin) ? '#composer' : '/register';
      empty.append(cta);
      feed.append(empty);
      return;
    }
    for (const post of data.posts) feed.append(renderPost(post));
    appendLoadMoreButton();
  } catch (error) {
    feed.replaceChildren(make('p', 'empty-state', error.message || 'تعذر الاتصال بالموقع. حاول التحديث.'));
  }
}

function showMessage(text, isError = false) {
  formMessage.textContent = text;
  formMessage.className = `form-message ${isError ? 'error' : 'success'}`;
  showToast(text, isError ? 'error' : 'success');
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const type = typeField.value;
  const content = contentField.value.trim();
  if ((type === 'text' || type === 'poll') && !content) return showMessage(type === 'poll' ? 'اكتب سؤال الاستطلاع أولًا.' : 'اكتب نص المنشور أولًا.', true);
  if (content.length > MAX_CONTENT_LENGTH) return showMessage('النص أطول من الحد المسموح. اختصر المنشور ثم حاول مجددًا.', true);
  const options = [...optionsHost.querySelectorAll('input')].map((input) => input.value.trim()).filter(Boolean);
  if (type === 'poll' && (options.length < 2 || options.length > MAX_OPTIONS)) return showMessage('أضف خيارين على الأقل للاستطلاع.', true);
  const file = mediaInput.files[0];
  if ((type === 'image' || type === 'video') && !file) return showMessage('اختر ملفًا قبل النشر.', true);
  if (file && file.size > MAX_MEDIA_BYTES) return showMessage('حجم الملف يتجاوز الحد الأقصى وهو 25 ميغابايت.', true);

  submitButton.disabled = true; submitButton.textContent = 'جارٍ النشر...'; formMessage.textContent = '';
  try {
    let response;
    if (type === 'image' || type === 'video') {
      const uploaded = await uploadMediaToCloudinary(file, type);
      response = await fetch('/api/posts', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, content, mediaUrl: uploaded.mediaUrl, mediaPublicId: uploaded.mediaPublicId })
      });
    } else {
      response = await fetch('/api/posts', {method:'POST', credentials:'same-origin', headers:{'Content-Type':'application/json'}, body:JSON.stringify({type, content, options})});
    }
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'تعذر نشر المشاركة.');
    form.reset(); optionsHost.replaceChildren(); syncComposer();
    updateCharCount();
    showMessage('تم نشر مشاركتك بنجاح.');
    await loadPosts();
    document.querySelector('#feed').scrollIntoView({behavior:'smooth', block:'start'});
  } catch (error) {
    showMessage(error.message || 'حدث خطأ أثناء النشر.', true);
  } finally {
    submitButton.disabled = false; submitButton.textContent = 'نشر المشاركة';
  }
});

function canPublishHere() {
  if (singlePostId) return false;
  return profileUsername ? isProfileOwner : Boolean(currentUser || isAdmin);
}

function syncPublisherVisibility() {
  const canPublish = canPublishHere();
  document.body.classList.toggle('is-publisher', canPublish);
  document.querySelector('#contentArea')?.classList.toggle('has-composer', canPublish);
  for (const el of document.querySelectorAll('[data-publisher-only]')) {
    el.hidden = el.id === 'heroComposeButton' ? !(canPublish && !profileUsername) : !canPublish;
  }
  if (canPublish) syncComposer();
}

function renderAccountActions() {
  const host = document.querySelector('#accountActions');
  if (!host) return;
  host.replaceChildren();
  if (currentUser) {
    const mine = make('a', 'button button-small button-outline', 'صفحتي');
    mine.href = `/u/${encodeURIComponent(currentUser.username)}`;
    const settings = make('a', 'button button-small button-outline', 'تعديل صفحتي');
    settings.href = '/settings';
    const logout = make('button', 'button button-small button-outline', 'تسجيل الخروج');
    logout.type = 'button';
    logout.addEventListener('click', async () => {
      logout.disabled = true;
      try {
        await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
      } finally {
        location.href = '/';
      }
    });
    host.append(mine, settings, logout);
    return;
  }
  if (isAdmin) {
    const admin = make('a', 'button button-small button-outline', 'لوحة الإدارة');
    admin.href = '/admin';
    host.append(admin);
    return;
  }
  const login = make('a', 'button button-small button-outline', 'تسجيل الدخول');
  login.href = '/login';
  const register = make('a', 'button button-small button-primary', 'إنشاء حساب');
  register.href = '/register';
  host.append(login, register);
}

async function init() {
  try {
    const response = await fetch('/api/auth/me', {
      headers: { Accept: 'application/json' },
      credentials: 'same-origin'
    });
    const data = await response.json().catch(() => ({}));
    currentUser = data.user || null;
    isAdmin = Boolean(data.admin);
  } catch {
    currentUser = null;
    isAdmin = false;
  }
  renderAccountActions();
  syncPublisherVisibility();
  await loadPosts();
  syncPublisherVisibility();
  if (canPublishHere() && location.hash === '#composer') {
    document.getElementById('composer')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

init();
