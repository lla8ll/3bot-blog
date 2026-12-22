const intro = document.querySelector('#settingsIntro');
const profileForm = document.querySelector('#profileForm');
const avatarPreview = document.querySelector('#avatarPreview');
const avatarFile = document.querySelector('#avatarFile');
const removeAvatarButton = document.querySelector('#removeAvatar');
const displayNameInput = document.querySelector('#displayName');
const bioInput = document.querySelector('#bio');
const bioCount = document.querySelector('#bioCount');
const isProtectedInput = document.querySelector('#isProtected');
const saveProfileButton = document.querySelector('#saveProfile');
const profileMessage = document.querySelector('#profileMessage');
const passwordForm = document.querySelector('#passwordForm');
const currentPasswordInput = document.querySelector('#currentPassword');
const newPasswordInput = document.querySelector('#newPassword');
const passwordMessage = document.querySelector('#passwordMessage');
const recoveryPanel = document.querySelector('#recoveryPanel');
const recoveryCodeValue = document.querySelector('#recoveryCodeValue');
const recoveryMessage = document.querySelector('#recoveryMessage');

const MAX_AVATAR_BYTES = 25 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

let currentUser = null;
let avatarRemoved = false;

function showMessage(element, text, isError = false) {
  element.textContent = text;
  element.className = `form-message ${isError ? 'error' : 'success'}`;
}

function renderAvatar() {
  avatarPreview.replaceChildren();
  const file = avatarFile.files[0];
  if (file) {
    const image = document.createElement('img');
    image.src = URL.createObjectURL(file);
    image.alt = '';
    avatarPreview.append(image);
  } else if (currentUser?.avatarUrl && !avatarRemoved) {
    const image = document.createElement('img');
    image.src = currentUser.avatarUrl;
    image.alt = '';
    avatarPreview.append(image);
  } else {
    avatarPreview.textContent = (displayNameInput.value || currentUser?.displayName || '?').trim().charAt(0) || '?';
  }
  removeAvatarButton.hidden = !(currentUser?.avatarUrl && !avatarRemoved && !file);
}

function updateBioCount() {
  bioCount.textContent = `${[...bioInput.value].length} / 300 حرف`;
}

async function uploadAvatar(file) {
  if (file.size > MAX_AVATAR_BYTES) throw new Error('حجم الصورة يتجاوز الحد الأقصى وهو 25 ميغابايت.');
  if (file.type && !IMAGE_TYPES.has(file.type)) throw new Error('صيغة الصورة غير مدعومة.');
  const signResponse = await fetch('/api/uploads/sign', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ resourceType: 'image', contentType: file.type })
  });
  const sign = await signResponse.json().catch(() => ({}));
  if (!signResponse.ok) throw new Error(sign.error || 'تعذر تجهيز رفع الصورة.');

  if (sign.provider === 'r2') {
    const putResponse = await fetch(sign.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': sign.contentType },
      body: file
    });
    if (!putResponse.ok) throw new Error('تعذر رفع الملف إلى التخزين الدائم. حاول مجددًا.');
    return { avatarUrl: sign.mediaUrl, avatarPublicId: sign.mediaPublicId };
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
    throw new Error('تعذر رفع الصورة. حاول مجددًا.');
  }
  return { avatarUrl: uploaded.secure_url, avatarPublicId: uploaded.public_id };
}

avatarFile.addEventListener('change', () => {
  avatarRemoved = false;
  renderAvatar();
});
removeAvatarButton.addEventListener('click', () => {
  avatarRemoved = true;
  avatarFile.value = '';
  renderAvatar();
});
displayNameInput.addEventListener('input', renderAvatar);
bioInput.addEventListener('input', updateBioCount);

profileForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const displayName = displayNameInput.value.trim();
  const bio = bioInput.value.trim();
  if (!displayName) return showMessage(profileMessage, 'اكتب الاسم الظاهر.', true);
  if ([...bio].length > 300) return showMessage(profileMessage, 'النبذة يجب ألا تتجاوز 300 حرف.', true);

  saveProfileButton.disabled = true;
  saveProfileButton.textContent = 'جارٍ الحفظ...';
  profileMessage.textContent = '';
  try {
    const body = { displayName, bio, isProtected: Boolean(isProtectedInput?.checked) };
    const file = avatarFile.files[0];
    if (file) Object.assign(body, await uploadAvatar(file));
    else if (avatarRemoved) body.avatarUrl = null;

    const response = await fetch('/api/auth/profile', {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر حفظ الصفحة.');
    currentUser = data.user;
    avatarRemoved = false;
    avatarFile.value = '';
    renderAvatar();
    showMessage(profileMessage, 'تم حفظ صفحتك. افتح «صفحتي» بالأعلى لرؤية النتيجة.');
  } catch (error) {
    showMessage(profileMessage, error.message || 'تعذر حفظ الصفحة.', true);
  } finally {
    saveProfileButton.disabled = false;
    saveProfileButton.textContent = 'حفظ الصفحة';
  }
});

passwordForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const currentPassword = currentPasswordInput.value;
  const newPassword = newPasswordInput.value;
  if (newPassword.length < 8) {
    return showMessage(passwordMessage, 'كلمة المرور الجديدة يجب أن تكون 8 أحرف على الأقل.', true);
  }
  const button = document.querySelector('#changePassword');
  button.disabled = true;
  try {
    const response = await fetch('/api/auth/password', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ currentPassword, newPassword })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر تغيير كلمة المرور.');
    currentPasswordInput.value = '';
    newPasswordInput.value = '';
    showMessage(passwordMessage, 'تم تغيير كلمة المرور.');
  } catch (error) {
    showMessage(passwordMessage, error.message || 'تعذر تغيير كلمة المرور.', true);
  } finally {
    button.disabled = false;
  }
});

document.querySelector('#newRecoveryCode').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const password = currentPasswordInput.value;
  if (!password) {
    return showMessage(passwordMessage, 'اكتب كلمة مرورك الحالية أولًا، ثم أنشئ رمز الاستعادة.', true);
  }
  button.disabled = true;
  try {
    const response = await fetch('/api/auth/recovery-code', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ password })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر إنشاء رمز الاستعادة.');
    recoveryCodeValue.textContent = data.recoveryCode;
    recoveryPanel.hidden = false;
    recoveryMessage.textContent = '';
    showMessage(passwordMessage, 'تم إنشاء رمز استعادة جديد، وبطل الرمز القديم.');
    recoveryPanel.scrollIntoView({ behavior: 'smooth', block: 'center' });
  } catch (error) {
    showMessage(passwordMessage, error.message || 'تعذر إنشاء رمز الاستعادة.', true);
  } finally {
    button.disabled = false;
  }
});

document.querySelector('#copyRecoveryCode').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(recoveryCodeValue.textContent);
    showMessage(recoveryMessage, 'تم نسخ الرمز.');
  } catch {
    showMessage(recoveryMessage, 'تعذر النسخ تلقائيًا. انسخ الرمز يدويًا.', true);
  }
});

async function init() {
  try {
    const response = await fetch('/api/auth/me', {
      headers: { Accept: 'application/json' },
      credentials: 'same-origin'
    });
    const data = await response.json().catch(() => ({}));
    if (!data.user) {
      location.replace('/login');
      return;
    }
    currentUser = data.user;
    document.querySelector('#myPageLink').href = `/u/${encodeURIComponent(currentUser.username)}`;
    const badge = document.querySelector('#notificationBadge');
    if (badge && Number(data.unreadNotificationCount || 0) > 0) {
      badge.textContent = Number(data.unreadNotificationCount) > 99 ? '99+' : String(data.unreadNotificationCount);
      badge.hidden = false;
    }
    intro.textContent = `هذه صفحة @${currentUser.username}. عدّل صورتك ونبذتك واسمك الظاهر، وستظهر على صفحتك ومنشوراتك.`;
    displayNameInput.value = currentUser.displayName || '';
    bioInput.value = currentUser.bio || '';
    if (isProtectedInput) isProtectedInput.checked = Boolean(currentUser.isProtected);
    loadFollowRequests();
    loadRelationList('mutes', '#mutedList', '#mutedMessage', 'إلغاء الكتم', 'لا حسابات مكتومة.');
    loadRelationList('blocks', '#blockedList', '#blockedMessage', 'إلغاء الحظر', 'لا حسابات محظورة.');
    updateBioCount();
    renderAvatar();
    profileForm.hidden = false;
  } catch {
    intro.textContent = 'تعذر تحميل بياناتك. حدّث الصفحة وحاول مجددًا.';
  }
}

async function loadFollowRequests() {
  const host = document.querySelector('#followRequests');
  const message = document.querySelector('#followRequestsMessage');
  if (!host) return;
  try {
    const response = await fetch('/api/auth/follow-requests', {
      headers: { Accept: 'application/json' }, credentials: 'same-origin'
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر تحميل طلبات المتابعة.');
    host.replaceChildren();
    if (!(data.requests || []).length) {
      const empty = document.createElement('p');
      empty.className = 'field-hint';
      empty.textContent = 'لا طلبات متابعة معلّقة.';
      host.append(empty);
      return;
    }
    for (const request of data.requests) {
      const row = document.createElement('div');
      row.className = 'follow-request-row';
      const link = document.createElement('a');
      link.href = `/u/${encodeURIComponent(request.user.username)}`;
      link.textContent = `${request.user.displayName || request.user.username} (@${request.user.username})`;
      const approve = document.createElement('button');
      approve.type = 'button';
      approve.className = 'button button-small button-primary';
      approve.textContent = 'موافقة';
      const reject = document.createElement('button');
      reject.type = 'button';
      reject.className = 'button button-small button-outline';
      reject.textContent = 'رفض';
      const act = async (action, button) => {
        approve.disabled = true;
        reject.disabled = true;
        try {
          const res = await fetch(`/api/auth/follow-requests/${encodeURIComponent(request.user.id)}/${action}`, {
            method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json' }
          });
          const result = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(result.error || 'تعذر تنفيذ الإجراء.');
          showMessage(message, action === 'approve' ? 'تمت الموافقة على طلب المتابعة.' : 'تم رفض طلب المتابعة.');
          await loadFollowRequests();
        } catch (error) {
          approve.disabled = false;
          reject.disabled = false;
          showMessage(message, error.message || 'تعذر تنفيذ الإجراء.', true);
        }
      };
      approve.addEventListener('click', () => act('approve', approve));
      reject.addEventListener('click', () => act('reject', reject));
      row.append(link, approve, reject);
      host.append(row);
    }
  } catch (error) {
    host.replaceChildren();
    const failed = document.createElement('p');
    failed.className = 'field-hint';
    failed.textContent = error.message || 'تعذر تحميل طلبات المتابعة.';
    host.append(failed);
  }
}

async function loadRelationList(kind, hostSelector, messageSelector, actionLabel, emptyText) {
  const host = document.querySelector(hostSelector);
  const message = document.querySelector(messageSelector);
  if (!host) return;
  try {
    const response = await fetch(`/api/auth/${kind}`, {
      headers: { Accept: 'application/json' }, credentials: 'same-origin'
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر تحميل القائمة.');
    host.replaceChildren();
    if (!(data.users || []).length) {
      const empty = document.createElement('p');
      empty.className = 'field-hint';
      empty.textContent = emptyText;
      host.append(empty);
      return;
    }
    for (const user of data.users) {
      const row = document.createElement('div');
      row.className = 'follow-request-row';
      const link = document.createElement('a');
      link.href = `/u/${encodeURIComponent(user.username)}`;
      link.textContent = `${user.displayName || user.username} (@${user.username})`;
      const action = document.createElement('button');
      action.type = 'button';
      action.className = 'button button-small button-outline';
      action.textContent = actionLabel;
      action.addEventListener('click', async () => {
        action.disabled = true;
        try {
          const endpoint = kind === 'mutes' ? 'mute' : 'block';
          const body = kind === 'mutes' ? { muted: false } : { blocked: false };
          const res = await fetch(`/api/users/${encodeURIComponent(user.username)}/${endpoint}`, {
            method: 'POST', credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(body)
          });
          const result = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(result.error || 'تعذر تنفيذ الإجراء.');
          showMessage(message, kind === 'mutes' ? 'أُلغي الكتم.' : 'أُلغي الحظر.');
          await loadRelationList(kind, hostSelector, messageSelector, actionLabel, emptyText);
        } catch (error) {
          action.disabled = false;
          showMessage(message, error.message || 'تعذر تنفيذ الإجراء.', true);
        }
      });
      row.append(link, action);
      host.append(row);
    }
  } catch (error) {
    host.replaceChildren();
    const failed = document.createElement('p');
    failed.className = 'field-hint';
    failed.textContent = error.message || 'تعذر تحميل القائمة.';
    host.append(failed);
  }
}

init();


const exportButton = document.querySelector('#exportData');
const exportMessage = document.querySelector('#exportMessage');
exportButton?.addEventListener('click', async () => {
  exportButton.disabled = true;
  exportMessage.textContent = '';
  try {
    const response = await fetch('/api/auth/export', {
      credentials: 'same-origin',
      headers: { Accept: 'application/json' }
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || 'تعذر تصدير بياناتك الآن.');
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `3bot-blog-${currentUser?.username || 'account'}-export.json`;
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    showMessage(exportMessage, 'تم تنزيل نسخة بياناتك.');
  } catch (error) {
    showMessage(exportMessage, error.message || 'تعذر تصدير بياناتك الآن.', true);
  } finally {
    exportButton.disabled = false;
  }
});

const deleteForm = document.querySelector('#deleteAccountForm');
const deleteMessage = document.querySelector('#deleteMessage');
deleteForm?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const password = document.querySelector('#deletePassword').value;
  const confirmation = document.querySelector('#deleteConfirmation').value.trim();
  if (confirmation !== 'حذف حسابي') {
    return showMessage(deleteMessage, 'اكتب «حذف حسابي» تمامًا للتأكيد. الحذف نهائي ولا يمكن التراجع عنه.', true);
  }
  if (!window.confirm('حذف حسابك وكل منشوراتك نهائيًا؟ لا يمكن التراجع عن هذا الإجراء.')) return;
  const button = document.querySelector('#deleteAccount');
  button.disabled = true;
  button.textContent = 'جارٍ حذف الحساب...';
  deleteMessage.textContent = '';
  try {
    const response = await fetch('/api/auth/delete-account', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ password, confirmation })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر حذف الحساب الآن.');
    location.replace('/');
  } catch (error) {
    showMessage(deleteMessage, error.message || 'تعذر حذف الحساب الآن.', true);
    button.disabled = false;
    button.textContent = 'حذف حسابي نهائيًا';
  }
});
