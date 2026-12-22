const intro = document.querySelector('#bookmarksIntro');
const listHost = document.querySelector('#bookmarksList');
const message = document.querySelector('#bookmarksMessage');
const folderFilter = document.querySelector('#folderFilter');
const renameButton = document.querySelector('#renameFolder');
const deleteButton = document.querySelector('#deleteFolder');
const loadMoreButton = document.querySelector('#loadMoreBookmarks');

let folders = [];
let nextCursor = null;

function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function normalizeHashtagClient(value) {
  const normalized = String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f\u064b-\u065f\u0670\u0640]/g, '')
    .replace(/[\u0622\u0623\u0625\u0671]/g, '\u0627')
    .toLowerCase()
    .replace(/^_+|_+$/g, '');
  if (!normalized || [...normalized].length > 50) return null;
  if (!/^[a-z0-9_\u0621-\u064a\u0660-\u0669\u066e-\u06d3]+$/.test(normalized)) return null;
  if (!/[a-z\u0621-\u064a\u066e-\u06d3]/.test(normalized)) return null;
  return normalized;
}

// DOM-node linkify (never innerHTML), only server-confirmed tags/mentions.
function renderRichText(text, { hashtags = [], mentions = [] } = {}) {
  const fragment = document.createDocumentFragment();
  const source = String(text || '');
  const tagSet = new Set(hashtags);
  const mentionSet = new Set(mentions);
  const pattern = /#([A-Za-z0-9_\u0621-\u064a\u0660-\u0669\u066e-\u06d3\u064b-\u065f\u0670\u0640]+)|@([A-Za-z0-9_]+)/g;
  let lastIndex = 0;
  for (const match of source.matchAll(pattern)) {
    const before = match.index === 0 ? '' : source[match.index - 1];
    if (before && /[\p{L}\p{N}_#@&]/u.test(before)) continue;
    if (before === '/' && match.index >= 2 && /[\p{L}\p{N}.]/u.test(source[match.index - 2])) continue;
    let href = null;
    let className = '';
    if (match[1] !== undefined) {
      const tag = normalizeHashtagClient(match[1]);
      if (tag && tagSet.has(tag)) { href = `/tag/${encodeURIComponent(tag)}`; className = 'hashtag-link'; }
    } else {
      const username = match[2].toLowerCase();
      if (/^[a-z0-9_]{3,30}$/.test(username) && mentionSet.has(username)) {
        href = `/u/${encodeURIComponent(username)}`; className = 'mention-link';
      }
    }
    if (!href) continue;
    if (match.index > lastIndex) fragment.append(document.createTextNode(source.slice(lastIndex, match.index)));
    const link = make('a', className, match[0]);
    link.href = href;
    fragment.append(link);
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < source.length) fragment.append(document.createTextNode(source.slice(lastIndex)));
  return fragment;
}

function showMessage(text, isError = false) {
  message.textContent = text;
  message.className = `form-message ${isError ? 'error' : 'success'}`;
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    ...options
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'تعذر تنفيذ الطلب.');
  return data;
}

function selectedFolderId() {
  const value = folderFilter.value;
  return value && value !== 'none' ? value : null;
}

function syncFolderButtons() {
  const hasFolder = Boolean(selectedFolderId());
  renameButton.hidden = !hasFolder;
  deleteButton.hidden = !hasFolder;
}

async function loadFolders(keepSelection = true) {
  const previous = keepSelection ? folderFilter.value : '';
  const data = await api('/api/bookmark-folders');
  folders = data.folders || [];
  folderFilter.replaceChildren();
  const all = make('option', '', 'كل المحفوظات');
  all.value = '';
  const unfiled = make('option', '', `غير المصنّف (${data.unfiledCount || 0})`);
  unfiled.value = 'none';
  folderFilter.append(all, unfiled);
  for (const folder of folders) {
    const option = make('option', '', `${folder.name} (${folder.bookmarkCount || 0})`);
    option.value = folder.id;
    folderFilter.append(option);
  }
  if ([...folderFilter.options].some((option) => option.value === previous)) {
    folderFilter.value = previous;
  }
  syncFolderButtons();
}

function renderItem(item) {
  const card = make('article', 'bookmark-item');
  if (item.unavailable || !item.post) {
    card.append(make('p', 'bookmark-unavailable',
      'هذا المنشور المحفوظ غير متاح حاليًا (ربما صار محميًا أو مخفيًا أو حُظر حساب صاحبه). لا يظهر محتواه هنا.'));
  } else {
    const post = item.post;
    const author = post.author
      ? `${post.author.displayName || post.author.username} (@${post.author.username})`
      : 'مدونة 3bot';
    card.append(make('p', 'bookmark-author', post.isReply ? `رد من ${author}` : author));
    if (post.content) {
      const content = make('p', 'bookmark-content');
      content.append(renderRichText(post.content, post));
      card.append(content);
    }
    const mediaItems = Array.isArray(post.media) && post.media.length
      ? post.media
      : (post.mediaUrl && (post.type === 'image' || post.type === 'video')
        ? [{ type: post.type, url: post.mediaUrl, displayUrl: post.mediaDisplayUrl, posterUrl: post.mediaPosterUrl, alt: post.mediaAlt }]
        : []);
    if (mediaItems.length) {
      const grid = make('div', `media-grid media-grid--${Math.min(mediaItems.length, 4)}`);
      const images = mediaItems.filter((item) => item.type === 'image');
      for (const item of mediaItems) {
        const cell = make('figure', 'media-grid-item');
        if (item.type === 'video') {
          const video = document.createElement('video');
          video.className = 'post-video media-grid-video';
          video.src = item.displayUrl || item.url;
          if (item.posterUrl) video.poster = item.posterUrl;
          video.width = 1280; video.height = 720;
          video.controls = true; video.preload = 'metadata'; video.playsInline = true;
          cell.append(video);
        } else {
          const button = make('button', 'media-grid-image-button');
          button.type = 'button';
          button.setAttribute('aria-label', 'تكبير الصورة');
          const image = document.createElement('img');
          image.className = 'post-image media-grid-image bookmark-image';
          image.src = item.displayUrl || item.url;
          image.alt = item.alt || post.mediaAlt || 'صورة محفوظة';
          image.width = 1200; image.height = 900;
          image.loading = 'lazy'; image.decoding = 'async';
          button.append(image);
          button.addEventListener('click', () => openBookmarkLightbox(images, images.indexOf(item)));
          cell.append(button);
        }
        grid.append(cell);
      }
      card.append(grid);
    }
    if (post.quotedPost && !post.quotedPost.unavailable && post.quotedPost.content) {
      const quoted = make('p', 'bookmark-quoted', 'اقتباس: ');
      quoted.append(renderRichText(post.quotedPost.content, post.quotedPost));
      card.append(quoted);
    } else if (post.quotedPost?.unavailable) {
      card.append(make('p', 'bookmark-quoted', 'المنشور المقتبس غير متاح حاليًا.'));
    }
    const open = make('a', 'bookmark-open', 'فتح المنشور');
    open.href = `/p/${encodeURIComponent(post.id)}`;
    card.append(open);
  }
  const actions = make('div', 'bookmark-actions');
  const moveSelect = make('select', 'bookmark-move');
  moveSelect.setAttribute('aria-label', 'نقل إلى مجلد');
  const unfiled = make('option', '', 'غير المصنّف');
  unfiled.value = '';
  moveSelect.append(unfiled);
  for (const folder of folders) {
    const option = make('option', '', folder.name);
    option.value = folder.id;
    moveSelect.append(option);
  }
  moveSelect.value = item.folderId || '';
  moveSelect.addEventListener('change', async () => {
    moveSelect.disabled = true;
    try {
      await api(`/api/bookmarks/${encodeURIComponent(item.postId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ folderId: moveSelect.value || null })
      });
      showMessage('نُقل الحفظ إلى المجلد المطلوب.');
      await loadFolders();
      await loadBookmarks(true);
    } catch (error) {
      showMessage(error.message || 'تعذر نقل الحفظ.', true);
      moveSelect.disabled = false;
    }
  });
  const remove = make('button', 'button button-small button-outline', 'إزالة الحفظ');
  remove.type = 'button';
  remove.addEventListener('click', async () => {
    remove.disabled = true;
    try {
      await api(`/api/bookmarks/${encodeURIComponent(item.postId)}`, { method: 'DELETE' });
      showMessage('أُزيل من محفوظاتك.');
      await loadFolders();
      await loadBookmarks(true);
    } catch (error) {
      remove.disabled = false;
      showMessage(error.message || 'تعذر إزالة الحفظ.', true);
    }
  });
  actions.append(moveSelect, remove);
  card.append(actions);
  return card;
}

async function loadBookmarks(reset = false) {
  if (reset) {
    nextCursor = null;
    listHost.replaceChildren(make('p', 'loading-state', 'جارٍ تحميل المحفوظات...'));
  }
  const params = new URLSearchParams({ limit: '20' });
  if (folderFilter.value) params.set('folderId', folderFilter.value);
  if (nextCursor) params.set('cursor', nextCursor);
  const data = await api(`/api/bookmarks?${params}`);
  if (reset) listHost.replaceChildren();
  nextCursor = data.nextCursor || null;
  loadMoreButton.hidden = !nextCursor;
  if (reset && !(data.items || []).length) {
    listHost.append(make('p', 'empty-state',
      'لا محفوظات هنا بعد. اضغط «حفظ» على أي منشور أو رد ليظهر في هذه الصفحة من أي جهاز.'));
    return;
  }
  for (const item of data.items || []) listHost.append(renderItem(item));
}

folderFilter.addEventListener('change', () => {
  syncFolderButtons();
  loadBookmarks(true).catch((error) => showMessage(error.message, true));
});

loadMoreButton.addEventListener('click', () => {
  loadBookmarks(false).catch((error) => showMessage(error.message, true));
});

document.querySelector('#newFolderForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = document.querySelector('#newFolderName');
  const name = input.value.trim();
  if (!name) return showMessage('اكتب اسم المجلد أولًا.', true);
  try {
    const data = await api('/api/bookmark-folders', {
      method: 'POST',
      body: JSON.stringify({ name })
    });
    input.value = '';
    await loadFolders(false);
    folderFilter.value = data.folder.id;
    syncFolderButtons();
    showMessage('أُنشئ المجلد.');
    await loadBookmarks(true);
  } catch (error) {
    showMessage(error.message || 'تعذر إنشاء المجلد.', true);
  }
});

renameButton.addEventListener('click', async () => {
  const folderId = selectedFolderId();
  const folder = folders.find((entry) => entry.id === folderId);
  if (!folder) return;
  const name = window.prompt('اسم المجلد الجديد:', folder.name);
  if (name === null || !name.trim()) return;
  try {
    await api(`/api/bookmark-folders/${encodeURIComponent(folderId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: name.trim() })
    });
    showMessage('أُعيدت تسمية المجلد.');
    await loadFolders();
    await loadBookmarks(true);
  } catch (error) {
    showMessage(error.message || 'تعذر إعادة التسمية.', true);
  }
});

deleteButton.addEventListener('click', async () => {
  const folderId = selectedFolderId();
  const folder = folders.find((entry) => entry.id === folderId);
  if (!folder) return;
  if (!window.confirm(`حذف مجلد «${folder.name}»؟ لن تُحذف المنشورات المحفوظة، بل تنتقل إلى «غير المصنّف».`)) return;
  try {
    await api(`/api/bookmark-folders/${encodeURIComponent(folderId)}`, { method: 'DELETE' });
    showMessage('حُذف المجلد وانتقلت محفوظاته إلى غير المصنّف.');
    await loadFolders(false);
    await loadBookmarks(true);
  } catch (error) {
    showMessage(error.message || 'تعذر حذف المجلد.', true);
  }
});

async function init() {
  try {
    const me = await api('/api/auth/me');
    if (!me.user) {
      location.replace('/login');
      return;
    }
    intro.textContent = `محفوظات @${me.user.username} ومجلداتها، خاصة بك وحدك وتظهر من أي جهاز تسجّل منه الدخول.`;
    const badge = document.querySelector('#notificationBadge');
    if (badge && Number(me.unreadNotificationCount || 0) > 0) {
      badge.textContent = Number(me.unreadNotificationCount) > 99 ? '99+' : String(me.unreadNotificationCount);
      badge.hidden = false;
    }
    await loadFolders(false);
    await loadBookmarks(true);
  } catch (error) {
    intro.textContent = error.message || 'تعذر تحميل محفوظاتك. حدّث الصفحة وحاول مجددًا.';
  }
}

init();


function openBookmarkLightbox(images, startIndex) {
  let index = startIndex;
  const overlay = make('div', 'media-lightbox');
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', 'عارض الصور');
  const image = document.createElement('img');
  image.className = 'media-lightbox-image';
  const caption = make('p', 'media-lightbox-caption', '');
  const closeButton = make('button', 'media-lightbox-button media-lightbox-close', '×');
  closeButton.type = 'button';
  closeButton.setAttribute('aria-label', 'إغلاق العارض');
  const prevButton = make('button', 'media-lightbox-button', '‹');
  prevButton.type = 'button';
  prevButton.setAttribute('aria-label', 'الصورة السابقة');
  const nextButton = make('button', 'media-lightbox-button', '›');
  nextButton.type = 'button';
  nextButton.setAttribute('aria-label', 'الصورة التالية');
  const sync = () => {
    image.src = images[index].displayUrl || images[index].url;
    image.alt = images[index].alt || 'صورة محفوظة';
    caption.textContent = images.length > 1 ? `${index + 1} / ${images.length}` : '';
    prevButton.hidden = images.length < 2;
    nextButton.hidden = images.length < 2;
  };
  const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey); };
  const step = (delta) => { index = (index + delta + images.length) % images.length; sync(); };
  function onKey(event) {
    if (event.key === 'Escape') close();
    if (event.key === 'ArrowLeft') step(1);
    if (event.key === 'ArrowRight') step(-1);
  }
  closeButton.addEventListener('click', close);
  prevButton.addEventListener('click', () => step(-1));
  nextButton.addEventListener('click', () => step(1));
  overlay.addEventListener('click', (event) => { if (event.target === overlay) close(); });
  document.addEventListener('keydown', onKey);
  overlay.append(closeButton, prevButton, image, nextButton, caption);
  document.body.append(overlay);
  sync();
  closeButton.focus();
}
