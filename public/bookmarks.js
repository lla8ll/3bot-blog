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
    if (post.content) card.append(make('p', 'bookmark-content', post.content));
    if (post.type === 'image' && post.mediaUrl) {
      const image = document.createElement('img');
      image.className = 'bookmark-image';
      image.src = post.mediaDisplayUrl || post.mediaUrl;
      image.alt = post.mediaAlt || 'صورة محفوظة';
      image.loading = 'lazy';
      card.append(image);
    }
    if (post.quotedPost && !post.quotedPost.unavailable && post.quotedPost.content) {
      card.append(make('p', 'bookmark-quoted', `اقتباس: ${post.quotedPost.content}`));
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
    await loadFolders(false);
    await loadBookmarks(true);
  } catch (error) {
    intro.textContent = error.message || 'تعذر تحميل محفوظاتك. حدّث الصفحة وحاول مجددًا.';
  }
}

init();
