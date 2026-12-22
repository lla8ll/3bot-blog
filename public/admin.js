const main = document.querySelector('#adminMain');
const logoutButton = document.querySelector('#logoutButton');
const modal = document.querySelector('#confirmModal');
const confirmText = document.querySelector('#confirmText');
const confirmDelete = document.querySelector('#confirmDelete');
const cancelDelete = document.querySelector('#cancelDelete');

const TYPE_LABELS = { text: 'منشور نصي', image: 'صورة', video: 'فيديو', poll: 'استطلاع رأي' };
let pendingDeleteId = null;
let adminTotpEnabled = false;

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

async function api(url, options = {}) {
  const response = await fetch(url, {
    credentials: 'same-origin',
    headers: { Accept: 'application/json', ...(options.body && !(options.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
    ...options
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || 'تعذر إكمال الطلب.');
    error.status = response.status;
    throw error;
  }
  return data;
}

function formatDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return '';
  return new Intl.DateTimeFormat('ar', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function previewText(content) {
  const text = String(content || '').trim();
  if (!text) return 'بدون نص';
  return text.length > 160 ? `${text.slice(0, 157)}…` : text;
}

function setWritePostVisible(visible) {
  const writePostButton = document.querySelector('#writePostButton');
  if (writePostButton) writePostButton.hidden = !visible;
}

function renderDisabled() {
  logoutButton.hidden = true;
  setWritePostVisible(false);
  const card = make('section', 'disabled-card');
  card.append(make('p', 'eyebrow', 'غير مفعّلة'));
  card.append(make('h1', '', 'لوحة الإدارة غير مفعّلة'));
  card.append(make('p', '', 'لتفعيلها، أضف المتغيرين ADMIN_PASSWORD وSESSION_SECRET إلى إعدادات البيئة ثم أعد تشغيل الخادم.'));
  main.replaceChildren(card);
}

function renderLogin(message) {
  logoutButton.hidden = true;
  setWritePostVisible(false);
  const card = make('form', 'login-card composer-card');
  card.id = 'loginForm';
  const chrome = make('div', 'composer-chrome');
  chrome.setAttribute('aria-hidden', 'true');
  chrome.append(make('span'), make('span'), make('span'));
  card.append(chrome);
  card.append(make('p', 'eyebrow', 'دخول محمي'));
  card.append(make('h1', '', 'تسجيل الدخول إلى لوحة الإدارة'));
  card.append(make('p', 'login-lead', 'أدخل كلمة مرور الإدارة لمتابعة المشاركات وحذف المحتوى المخالف.'));
  const label = make('label', 'field-label', 'كلمة المرور');
  label.setAttribute('for', 'adminPassword');
  const input = document.createElement('input');
  input.type = 'password';
  input.id = 'adminPassword';
  input.name = 'password';
  input.required = true;
  input.autocomplete = 'current-password';
  let totpInput = null;
  let totpLabel = null;
  if (adminTotpEnabled) {
    totpLabel = make('label', 'field-label', 'رمز التحقق من تطبيق المصادقة');
    totpLabel.setAttribute('for', 'adminTotpCode');
    totpInput = document.createElement('input');
    totpInput.type = 'text';
    totpInput.id = 'adminTotpCode';
    totpInput.name = 'totpCode';
    totpInput.required = true;
    totpInput.inputMode = 'numeric';
    totpInput.autocomplete = 'one-time-code';
    totpInput.maxLength = 6;
    totpInput.placeholder = '123456';
  }
  const button = make('button', 'button button-primary', 'دخول');
  button.type = 'submit';
  button.id = 'loginSubmit';
  const status = make('p', 'form-message');
  status.id = 'loginMessage';
  status.setAttribute('role', 'status');
  if (message) {
    status.textContent = message;
    status.className = 'form-message error';
  }
  card.append(label, input, ...(totpInput ? [totpLabel, totpInput] : []), button, status);
  card.addEventListener('submit', onLogin);
  main.replaceChildren(card);
  input.focus();
}

async function onLogin(event) {
  event.preventDefault();
  const input = document.querySelector('#adminPassword');
  const button = document.querySelector('#loginSubmit');
  const status = document.querySelector('#loginMessage');
  button.disabled = true;
  button.textContent = 'جارٍ التحقق...';
  status.textContent = '';
  try {
    const totpInput = document.querySelector('#adminTotpCode');
    await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ password: input.value, totpCode: totpInput?.value || '' }) });
    showToast('تم تسجيل الدخول بنجاح.', 'success');
    await showDashboard();
  } catch (error) {
    status.textContent = error.message;
    status.className = 'form-message error';
    showToast(error.message, 'error');
  } finally {
    button.disabled = false;
    button.textContent = 'دخول';
  }
}

function mediaPreview(post) {
  const box = make('div', 'admin-media');
  const items = Array.isArray(post.media) && post.media.length
    ? post.media
    : (post.mediaUrl && (post.type === 'image' || post.type === 'video')
      ? [{ type: post.type, url: post.mediaUrl, displayUrl: post.mediaDisplayUrl, posterUrl: post.mediaPosterUrl, alt: post.mediaAlt }]
      : []);
  if (!items.length) {
    box.textContent = TYPE_LABELS[post.type] || 'مشاركة';
    return box;
  }
  const grid = make('div', `media-grid media-grid--${Math.min(items.length, 4)}`);
  for (const item of items) {
    const cell = make('figure', 'media-grid-item');
    if (item.type === 'video') {
      const video = document.createElement('video');
      video.src = item.displayUrl || item.url;
      if (item.posterUrl) video.poster = item.posterUrl;
      video.preload = 'metadata';
      video.muted = true;
      video.controls = true;
      video.setAttribute('aria-label', 'مقطع فيديو');
      cell.append(video);
    } else {
      const image = document.createElement('img');
      image.src = item.displayUrl || item.url;
      image.alt = item.alt || post.mediaAlt || 'صورة منشورة';
      image.width = 640;
      image.height = 480;
      image.loading = 'lazy';
      cell.append(image);
    }
    grid.append(cell);
  }
  box.append(grid);
  if (items.length > 1) box.append(make('p', 'admin-media-count', `${items.length} ملفات وسائط`));
  return box;
}

function isHiddenPost(postOrCard) {
  if (postOrCard instanceof HTMLElement) return postOrCard.dataset.hidden === '1';
  return Boolean(postOrCard?.isHidden);
}

function applyVisibility(card, hidden) {
  card.classList.toggle('admin-post--hidden', hidden);
  card.dataset.hidden = hidden ? '1' : '0';
  const meta = card.querySelector('.admin-post-meta');
  let badge = card.querySelector('.admin-hidden-badge');
  if (hidden && !badge && meta) {
    badge = make('span', 'admin-hidden-badge', 'مخفي');
    const time = meta.querySelector('time');
    if (time) meta.insertBefore(badge, time);
    else meta.append(badge);
  } else if (!hidden && badge) {
    badge.remove();
  }
  const toggle = card.querySelector('[data-action="visibility"]');
  if (toggle) {
    toggle.textContent = hidden ? 'إظهار' : 'إخفاء';
    toggle.setAttribute('aria-pressed', hidden ? 'true' : 'false');
    toggle.setAttribute('aria-label', hidden ? 'إظهار المنشور' : 'إخفاء المنشور');
  }
}

async function onToggleVisibility(post, button) {
  const card = button.closest('.admin-post');
  if (!card) return;
  const nextHidden = !isHiddenPost(card);
  button.disabled = true;
  try {
    const data = await api(`/api/admin/posts/${encodeURIComponent(post.id)}/visibility`, {
      method: 'PATCH',
      body: JSON.stringify({ hidden: nextHidden })
    });
    applyVisibility(card, Boolean(data.isHidden));
    updatePostCount();
    showToast(data.isHidden ? 'تم إخفاء المنشور.' : 'تم إظهار المنشور.', 'success');
  } catch (error) {
    showToast(error.message, 'error');
    if (error.status === 401) {
      renderLogin('انتهت الجلسة. سجّل الدخول مجددًا.');
    }
  } finally {
    button.disabled = false;
  }
}

function updatePostCount() {
  const count = document.querySelector('#postCount');
  const cards = [...document.querySelectorAll('#adminList .admin-post')];
  if (!count) return;
  if (!cards.length) {
    count.textContent = 'لا توجد مشاركات';
    return;
  }
  const hiddenCount = cards.filter((card) => isHiddenPost(card)).length;
  count.textContent = hiddenCount
    ? `${cards.length} مشاركة · ${hiddenCount} مخفي`
    : `${cards.length} مشاركة`;
}

function renderPost(post) {
  const hidden = isHiddenPost(post);
  const card = make('article', hidden ? 'admin-post admin-post--hidden' : 'admin-post');
  card.dataset.type = post.type || '';
  card.dataset.id = post.id;
  card.dataset.hidden = hidden ? '1' : '0';
  card.append(mediaPreview(post));
  const body = make('div', 'admin-post-body');
  const meta = make('div', 'admin-post-meta');
  const kindLabel = TYPE_LABELS[post.type] || 'مشاركة';
  const kind = make('span', 'post-kind', post.isReply ? `رد · ${kindLabel}` : kindLabel);
  meta.append(kind);
  meta.append(make('span', 'admin-post-author', post.author ? `${post.author.displayName} (@${post.author.username})` : 'مدونة 3bot'));
  if (hidden) meta.append(make('span', 'admin-hidden-badge', 'مخفي'));
  if (post.community) {
    meta.append(make('span', 'admin-hidden-badge',
      `${post.community.visibility === 'private' ? '🔒' : '👥'} ${post.community.name || post.community.slug}`));
  }
  meta.append(make('time', '', formatDate(post.createdAt)));
  if (Number(post.replyCount || 0) > 0) meta.append(make('span', 'admin-post-author', `${post.replyCount} رد`));
  const openLink = make('a', 'admin-post-author', 'فتح');
  openLink.href = `/p/${encodeURIComponent(post.id)}`;
  openLink.target = '_blank';
  openLink.rel = 'noopener';
  meta.append(openLink);
  body.append(meta);
  body.append(make('p', 'admin-post-content', previewText(post.content)));
  if (post.type === 'poll') {
    const options = post.options || [];
    const total = options.reduce((sum, option) => sum + Number(option.votes || 0), 0);
    const list = make('ul', 'admin-poll-summary');
    if (!options.length) list.append(make('li', '', 'لا توجد خيارات'));
    for (const option of options) {
      const item = document.createElement('li');
      item.append(make('span', '', option.label));
      const votes = make('b', '', `${option.votes} صوت`);
      item.append(votes);
      list.append(item);
    }
    const totalLine = document.createElement('li');
    totalLine.append(make('span', '', 'إجمالي الأصوات'), make('b', '', String(total)));
    list.append(totalLine);
    body.append(list);
  }
  const actions = make('div', 'admin-post-actions');
  const toggle = make('button', 'button button-outline', hidden ? 'إظهار' : 'إخفاء');
  toggle.type = 'button';
  toggle.dataset.action = 'visibility';
  toggle.setAttribute('aria-pressed', hidden ? 'true' : 'false');
  toggle.setAttribute('aria-label', hidden ? 'إظهار المنشور' : 'إخفاء المنشور');
  toggle.addEventListener('click', () => onToggleVisibility(post, toggle));
  const del = make('button', 'button button-danger', 'حذف');
  del.type = 'button';
  del.addEventListener('click', () => openConfirm(post));
  actions.append(toggle, del);
  card.append(body, actions);
  return card;
}

async function showDashboard() {
  logoutButton.hidden = false;
  setWritePostVisible(true);
  const intro = make('div', 'admin-intro');
  const headingWrap = make('div', 'section-heading admin-toolbar');
  const titles = document.createElement('div');
  titles.append(make('p', 'eyebrow', 'إدارة المحتوى'));
  titles.append(make('h1', '', 'المشاركات'));
  const actions = make('div', 'admin-toolbar-actions');
  const writeLink = make('a', 'button button-primary', 'اكتب منشورًا');
  writeLink.href = '/#composer';
  const count = make('p', 'admin-count', 'جارٍ التحميل...');
  count.id = 'postCount';
  actions.append(writeLink, count);
  headingWrap.append(titles, actions);
  intro.append(headingWrap);
  const list = make('div', 'admin-list');
  list.id = 'adminList';
  list.append(make('p', 'loading-state', 'جارٍ تحميل المشاركات...'));
  const moderation = make('div', 'admin-moderation');
  moderation.id = 'adminModeration';
  main.replaceChildren(intro, list, moderation);
  renderModerationSections(moderation);
  try {
    const data = await api('/api/admin/posts?limit=50');
    list.replaceChildren();
    const posts = data.posts || [];
    let adminCursor = data.nextCursor || null;
    if (!posts.length) {
      count.textContent = 'لا توجد مشاركات';
      list.append(make('p', 'empty-state', 'لا توجد مشاركات حاليًا.'));
      return;
    }
    for (const post of posts) list.append(renderPost(post));
    updatePostCount();
    if (adminCursor) {
      const more = make('button', 'button button-secondary load-more', 'تحميل المزيد');
      more.type = 'button';
      more.addEventListener('click', async () => {
        more.disabled = true;
        try {
          const page = await api(`/api/admin/posts?limit=50&cursor=${encodeURIComponent(adminCursor)}`);
          adminCursor = page.nextCursor || null;
          more.remove();
          for (const post of page.posts || []) list.append(renderPost(post));
          updatePostCount();
          if (adminCursor) list.append(more);
          more.disabled = false;
        } catch (error) {
          more.disabled = false;
          showToast(error.message || 'تعذر تحميل المزيد.', 'error');
        }
      });
      list.append(more);
    }
  } catch (error) {
    if (error.status === 401) {
      renderLogin('انتهت الجلسة. سجّل الدخول مجددًا.');
      showToast(error.message, 'error');
      return;
    }
    list.replaceChildren(make('p', 'empty-state', error.message || 'تعذر تحميل المشاركات.'));
  }
}

function openConfirm(post) {
  pendingDeleteId = post.id;
  const snippet = previewText(post.content);
  confirmText.textContent = `هل تريد حذف هذا المنشور نهائيًا؟ «${snippet}». لا يمكن التراجع عن هذا الإجراء.`;
  modal.hidden = false;
  confirmDelete.focus();
}

function closeConfirm() {
  pendingDeleteId = null;
  modal.hidden = true;
}

cancelDelete.addEventListener('click', closeConfirm);
modal.addEventListener('click', (event) => {
  if (event.target === modal) closeConfirm();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !modal.hidden) closeConfirm();
});

confirmDelete.addEventListener('click', async () => {
  if (!pendingDeleteId) return;
  const id = pendingDeleteId;
  confirmDelete.disabled = true;
  confirmDelete.textContent = 'جارٍ الحذف...';
  try {
    await api(`/api/admin/posts/${encodeURIComponent(id)}`, { method: 'DELETE' });
    closeConfirm();
    showToast('تم حذف المنشور.', 'success');
    const card = main.querySelector(`.admin-post[data-id="${CSS.escape(id)}"]`);
    card?.remove();
    const remaining = main.querySelectorAll('.admin-post').length;
    const count = document.querySelector('#postCount');
    const list = document.querySelector('#adminList');
    if (count) updatePostCount();
    if (list && remaining === 0) list.append(make('p', 'empty-state', 'لا توجد مشاركات حاليًا.'));
  } catch (error) {
    showToast(error.message, 'error');
    if (error.status === 401) {
      closeConfirm();
      renderLogin('انتهت الجلسة. سجّل الدخول مجددًا.');
    }
  } finally {
    confirmDelete.disabled = false;
    confirmDelete.textContent = 'حذف المنشور';
  }
});

logoutButton.addEventListener('click', async () => {
  try { await api('/api/admin/logout', { method: 'POST' }); }
  catch { /* still return to the login screen */ }
  showToast('تم تسجيل الخروج.', 'info');
  renderLogin();
});

async function boot() {
  try {
    const status = await api('/api/admin/status');
    adminTotpEnabled = Boolean(status.totpEnabled);
    if (!status.enabled) return renderDisabled();
    if (status.authenticated) return showDashboard();
    renderLogin();
  } catch (error) {
    main.replaceChildren(make('p', 'empty-state', error.message || 'تعذر الاتصال بالخادم.'));
  }
}

boot();


const AUDIT_ACTION_LABELS = {
  'post.hide': 'إخفاء منشور',
  'post.unhide': 'إظهار منشور',
  'post.delete': 'حذف منشور',
  'user.ban': 'حظر مستخدم',
  'user.unban': 'إلغاء حظر مستخدم',
  'report.hide': 'حسم بلاغ بإخفاء المنشور',
  'report.resolve': 'حسم بلاغ',
  'report.dismiss': 'رفض بلاغ',
  'account-report.ban': 'حسم بلاغ حساب بحظر الحساب',
  'account-report.resolve': 'حسم بلاغ حساب',
  'account-report.dismiss': 'رفض بلاغ حساب',
  'account.delete': 'حذف حساب ذاتي',
  'community.hide': 'إخفاء مجتمع',
  'community.unhide': 'إظهار مجتمع',
  'community.delete': 'حذف مجتمع',
  'community.post.hide': 'إخفاء منشور مجتمع (إشراف المجتمع)'
};

function sectionShell(title, id) {
  const section = make('section', 'admin-section');
  section.setAttribute('aria-label', title);
  const heading = make('div', 'section-heading admin-toolbar');
  const titles = document.createElement('div');
  titles.append(make('h2', 'admin-section-title', title));
  heading.append(titles);
  const body = make('div', 'admin-list');
  body.id = id;
  body.append(make('p', 'loading-state', 'جارٍ التحميل...'));
  section.append(heading, body);
  return { section, heading, body };
}

function renderModerationSections(host) {
  const reports = sectionShell('البلاغات المفتوحة', 'adminReports');
  const communities = sectionShell('المجتمعات', 'adminCommunities');
  const users = sectionShell('المستخدمون', 'adminUsers');
  const audit = sectionShell('سجل التدقيق', 'adminAudit');
  const search = document.createElement('input');
  search.type = 'search';
  search.className = 'auth-input admin-user-search';
  search.placeholder = 'ابحث باسم المستخدم أو الاسم الظاهر...';
  search.setAttribute('aria-label', 'بحث المستخدمين');
  let searchTimer;
  search.addEventListener('input', () => {
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => loadAdminUsers(users.body, search.value.trim()), 300);
  });
  users.heading.append(search);
  host.replaceChildren(reports.section, communities.section, users.section, audit.section);
  loadAdminReports(reports.body);
  loadAdminCommunities(communities.body);
  loadAdminUsers(users.body, '');
  loadAdminAudit(audit.body);
}

async function loadAdminReports(body) {
  try {
    const data = await api('/api/admin/reports?status=open');
    body.replaceChildren();
    const reports = data.reports || [];
    if (!reports.length) {
      body.append(make('p', 'empty-state', 'لا توجد بلاغات مفتوحة.'));
      return;
    }
    for (const report of reports) body.append(renderReport(report, body));
  } catch (error) {
    body.replaceChildren(make('p', 'empty-state', error.message || 'تعذر تحميل البلاغات.'));
  }
}

function renderReport(report, body) {
  const card = make('article', 'admin-post admin-report');
  const content = make('div', 'admin-post-body');
  const meta = make('div', 'admin-post-meta');
  if (report.kind === 'account') {
    meta.append(make('span', 'post-kind', 'بلاغ حساب'));
    const target = report.reportedUser || {};
    const link = make('a', 'admin-post-author', `${target.displayName || target.username} (@${target.username})`);
    link.href = `/u/${encodeURIComponent(target.username || '')}`;
    meta.append(link);
    if (target.isProtected) meta.append(make('span', 'admin-hidden-badge', 'حساب محمي'));
    if (target.isBanned) meta.append(make('span', 'admin-hidden-badge', 'محظور إداريًا'));
    meta.append(make('time', '', formatDate(report.createdAt)));
    content.append(meta);
    content.append(make('p', 'admin-report-reason',
      `سبب البلاغ: ${report.reason || 'بدون سبب'}${report.reporterUsername ? ` · المُبلِّغ @${report.reporterUsername}` : ''}`));
    const actions = make('div', 'admin-post-actions');
    const decisions = [
      ['ban', 'حظر الحساب وحسم البلاغ', 'button button-danger'],
      ['resolve', 'حسم دون حظر', 'button button-outline'],
      ['dismiss', 'رفض البلاغ', 'button button-outline']
    ];
    for (const [action, label, className] of decisions) {
      const button = make('button', className, label);
      button.type = 'button';
      button.addEventListener('click', async () => {
        if (action === 'ban' && !window.confirm('حظر هذا الحساب إداريًا وحسم البلاغ؟')) return;
        button.disabled = true;
        try {
          await api(`/api/admin/account-reports/${encodeURIComponent(report.id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ action })
          });
          showToast('تم حسم بلاغ الحساب.', 'success');
          card.remove();
          if (!body.children.length) body.append(make('p', 'empty-state', 'لا توجد بلاغات مفتوحة.'));
          refreshAdminAudit();
        } catch (error) {
          button.disabled = false;
          showToast(error.message, 'error');
        }
      });
      actions.append(button);
    }
    content.append(actions);
    card.append(content);
    return card;
  }
  meta.append(make('span', 'post-kind', TYPE_LABELS[report.post.type] || 'مشاركة'));
  meta.append(make('span', 'admin-post-author',
    report.post.author ? `${report.post.author.displayName} (@${report.post.author.username})` : 'مدونة 3bot'));
  if (report.post.community) {
    meta.append(make('span', 'admin-hidden-badge',
      `مجتمع ${report.post.community.visibility === 'private' ? 'خاص 🔒' : 'عام'}: ${report.post.community.name} (@${report.post.community.slug})`));
  }
  if (report.post.isHidden) meta.append(make('span', 'admin-hidden-badge', 'مخفي'));
  meta.append(make('time', '', formatDate(report.createdAt)));
  content.append(meta);
  content.append(make('p', 'admin-post-content', previewText(report.post.content)));
  content.append(make('p', 'admin-report-reason',
    `سبب البلاغ: ${report.reason || 'بدون سبب'}${report.reporterUsername ? ` · المُبلِّغ @${report.reporterUsername}` : ' · مُبلِّغ زائر'}`));
  const actions = make('div', 'admin-post-actions');
  const decisions = [
    ['hide', 'إخفاء المنشور وحسم البلاغ', 'button button-danger'],
    ['resolve', 'حسم دون إخفاء', 'button button-outline'],
    ['dismiss', 'رفض البلاغ', 'button button-outline']
  ];
  for (const [action, label, className] of decisions) {
    const button = make('button', className, label);
    button.type = 'button';
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        await api(`/api/admin/reports/${encodeURIComponent(report.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ action })
        });
        showToast('تم حسم البلاغ.', 'success');
        card.remove();
        if (!body.children.length) body.append(make('p', 'empty-state', 'لا توجد بلاغات مفتوحة.'));
        refreshAdminAudit();
        if (action === 'hide') showDashboard();
      } catch (error) {
        button.disabled = false;
        showToast(error.message, 'error');
      }
    });
    actions.append(button);
  }
  content.append(actions);
  card.append(content);
  return card;
}

async function loadAdminUsers(body, query) {
  try {
    const data = await api(`/api/admin/users?q=${encodeURIComponent(query)}`);
    body.replaceChildren();
    const users = data.users || [];
    if (!users.length) {
      body.append(make('p', 'empty-state', 'لا يوجد مستخدمون مطابقون.'));
      return;
    }
    for (const user of users) body.append(renderAdminUser(user, body, query));
  } catch (error) {
    body.replaceChildren(make('p', 'empty-state', error.message || 'تعذر تحميل المستخدمين.'));
  }
}

function renderAdminUser(user, body, query) {
  const card = make('article', `admin-post admin-user${user.isBanned ? ' admin-post--hidden' : ''}`);
  const content = make('div', 'admin-post-body');
  const meta = make('div', 'admin-post-meta');
  const name = make('a', 'admin-post-author', `${user.displayName} (@${user.username})`);
  name.href = `/u/${encodeURIComponent(user.username)}`;
  meta.append(name);
  if (user.isBanned) meta.append(make('span', 'admin-hidden-badge', 'محظور'));
  meta.append(make('time', '', formatDate(user.createdAt)));
  content.append(meta);
  content.append(make('p', 'admin-post-content',
    `${user.postCount} منشور · ${user.replyCount || 0} رد${user.isBanned && user.banReason ? ` · سبب الحظر: ${user.banReason}` : ''}`));
  const actions = make('div', 'admin-post-actions');
  const toggle = make('button', user.isBanned ? 'button button-outline' : 'button button-danger',
    user.isBanned ? 'إلغاء الحظر' : 'حظر المستخدم');
  toggle.type = 'button';
  toggle.addEventListener('click', async () => {
    let reason = '';
    if (!user.isBanned) {
      reason = window.prompt(`حظر @${user.username}؟ ستُخفى منشوراته عن العامة وتُبطل جلساته فورًا. سبب الحظر (اختياري):`, '');
      if (reason === null) return;
    } else if (!window.confirm(`إلغاء حظر @${user.username} وإعادة منشوراته للعامة؟`)) {
      return;
    }
    toggle.disabled = true;
    try {
      await api(`/api/admin/users/${encodeURIComponent(user.id)}/ban`, {
        method: 'PATCH',
        body: JSON.stringify({ banned: !user.isBanned, reason: reason.trim() })
      });
      showToast(user.isBanned ? 'تم إلغاء الحظر.' : 'تم حظر المستخدم.', 'success');
      await loadAdminUsers(body, query);
      refreshAdminAudit();
      showDashboard();
    } catch (error) {
      toggle.disabled = false;
      showToast(error.message, 'error');
    }
  });
  actions.append(toggle);
  content.append(actions);
  card.append(content);
  return card;
}

async function loadAdminAudit(body) {
  try {
    const data = await api('/api/admin/audit');
    body.replaceChildren();
    const entries = data.entries || [];
    if (!entries.length) {
      body.append(make('p', 'empty-state', 'لا توجد إجراءات مسجلة بعد.'));
      return;
    }
    for (const entry of entries) {
      const line = make('p', 'admin-audit-line',
        `${formatDate(entry.createdAt)} · ${AUDIT_ACTION_LABELS[entry.action] || entry.action}` +
        `${entry.targetId ? ` · الهدف ${entry.targetType || ''} ${entry.targetId}` : ''}` +
        ` · الفاعل ${entry.actor}${entry.reason ? ` · ${entry.reason}` : ''}`);
      body.append(line);
    }
  } catch (error) {
    body.replaceChildren(make('p', 'empty-state', error.message || 'تعذر تحميل سجل التدقيق.'));
  }
}

function refreshAdminAudit() {
  const body = document.querySelector('#adminAudit');
  if (body) loadAdminAudit(body);
}

// Community oversight only: metadata, hide/unhide, delete. Direct message
// content is never listed or readable in the admin panel.
async function loadAdminCommunities(body) {
  try {
    const data = await api('/api/admin/communities');
    body.replaceChildren();
    const communities = data.communities || [];
    if (!communities.length) {
      body.append(make('p', 'empty-state', 'لا توجد مجتمعات بعد.'));
      return;
    }
    for (const community of communities) body.append(renderAdminCommunity(community, body));
  } catch (error) {
    body.replaceChildren(make('p', 'empty-state', error.message || 'تعذر تحميل المجتمعات.'));
  }
}

function renderAdminCommunity(community, body) {
  const card = make('article', `admin-post${community.isHidden ? ' admin-post--hidden' : ''}`);
  const content = make('div', 'admin-post-body');
  const meta = make('div', 'admin-post-meta');
  const link = make('a', 'admin-post-author', `${community.name} (@${community.slug})`);
  link.href = `/c/${encodeURIComponent(community.slug)}`;
  meta.append(link);
  meta.append(make('span', 'admin-hidden-badge',
    community.visibility === 'private' ? 'خاص 🔒' : 'عام'));
  if (community.isHidden) meta.append(make('span', 'admin-hidden-badge', 'مخفي إداريًا'));
  meta.append(make('time', '', formatDate(community.createdAt)));
  content.append(meta);
  content.append(make('p', 'admin-post-content',
    `${community.memberCount} عضو · ${community.postCount} منشور`
    + (community.owner ? ` · المالك ${community.owner.displayName} (@${community.owner.username})` : '')
    + (community.description ? ` — ${community.description}` : '')));
  const actions = make('div', 'admin-post-actions');
  const toggle = make('button', 'button button-outline', community.isHidden ? 'إظهار المجتمع' : 'إخفاء المجتمع');
  toggle.type = 'button';
  toggle.addEventListener('click', async () => {
    toggle.disabled = true;
    try {
      await api(`/api/admin/communities/${encodeURIComponent(community.id)}/hidden`, {
        method: 'PATCH',
        body: JSON.stringify({ hidden: !community.isHidden })
      });
      showToast(community.isHidden ? 'أُظهر المجتمع.' : 'أُخفي المجتمع عن الجميع عدا الإدارة.', 'success');
      await loadAdminCommunities(body);
      refreshAdminAudit();
    } catch (error) {
      toggle.disabled = false;
      showToast(error.message, 'error');
    }
  });
  const del = make('button', 'button button-danger', 'حذف المجتمع');
  del.type = 'button';
  del.addEventListener('click', async () => {
    if (!window.confirm(`حذف مجتمع «${community.name}» وكل منشوراته نهائيًا؟ لا يمكن التراجع.`)) return;
    del.disabled = true;
    try {
      await api(`/api/admin/communities/${encodeURIComponent(community.id)}`, { method: 'DELETE' });
      showToast('حُذف المجتمع.', 'success');
      await loadAdminCommunities(body);
      refreshAdminAudit();
      showDashboard();
    } catch (error) {
      del.disabled = false;
      showToast(error.message, 'error');
    }
  });
  actions.append(toggle, del);
  content.append(actions);
  card.append(content);
  return card;
}
