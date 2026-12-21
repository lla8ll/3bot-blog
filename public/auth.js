const form = document.querySelector('#authForm');
const title = document.querySelector('#authTitle');
const intro = document.querySelector('#authIntro');
const tabs = document.querySelector('.auth-tabs');
const loginTab = document.querySelector('#loginTab');
const registerTab = document.querySelector('#registerTab');
const displayNameField = document.querySelector('#displayNameField');
const displayNameInput = document.querySelector('#displayName');
const usernameInput = document.querySelector('#username');
const usernameHint = document.querySelector('#usernameHint');
const recoveryCodeField = document.querySelector('#recoveryCodeField');
const recoveryCodeInput = document.querySelector('#recoveryCode');
const passwordLabel = document.querySelector('#passwordLabel');
const passwordInput = document.querySelector('#password');
const forgotWrap = document.querySelector('#forgotWrap');
const submitButton = document.querySelector('#authSubmit');
const message = document.querySelector('#authMessage');
const recoveryPanel = document.querySelector('#recoveryPanel');
const recoveryCodeValue = document.querySelector('#recoveryCodeValue');
const recoveryMessage = document.querySelector('#recoveryMessage');

let mode = location.pathname === '/register'
  ? 'register'
  : (location.pathname === '/recover' ? 'recover' : 'login');
let pendingProfileUrl = '/';
let turnstileSiteKey = null;
let turnstileWidgetId = null;

function turnstileRequired() {
  return Boolean(turnstileSiteKey) && (mode === 'register' || mode === 'recover');
}

function renderTurnstile() {
  const host = document.querySelector('#turnstileWidget');
  if (!host) return;
  host.hidden = !turnstileRequired();
  if (!turnstileRequired() || turnstileWidgetId !== null) return;
  const render = () => {
    if (turnstileWidgetId === null && window.turnstile) {
      turnstileWidgetId = window.turnstile.render(host, { sitekey: turnstileSiteKey, language: 'ar' });
    }
  };
  if (window.turnstile) return render();
  const script = document.createElement('script');
  script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  script.async = true;
  script.onload = render;
  document.head.append(script);
}

function resetTurnstile() {
  if (turnstileWidgetId !== null && window.turnstile) window.turnstile.reset(turnstileWidgetId);
}

function setMode(nextMode, { updateUrl = true } = {}) {
  mode = nextMode;
  const isRegister = mode === 'register';
  const isRecover = mode === 'recover';
  document.title = isRegister
    ? 'إنشاء حساب — مدونة 3bot'
    : (isRecover ? 'استعادة الحساب — مدونة 3bot' : 'تسجيل الدخول — مدونة 3bot');
  title.textContent = isRegister ? 'إنشاء حسابك' : (isRecover ? 'استعادة حسابك' : 'تسجيل الدخول');
  intro.textContent = isRegister
    ? 'اختر اسم مستخدم واسمًا ظاهرًا، وستحصل فورًا على صفحتك الخاصة للنشر باسمك ورمز لاستعادة حسابك.'
    : (isRecover
      ? 'اكتب اسم المستخدم ورمز الاستعادة الذي حفظته، واختر كلمة مرور جديدة.'
      : 'سجّل دخولك لتنشر في صفحتك الخاصة وتظهر منشوراتك باسمك.');
  tabs.hidden = isRecover;
  loginTab.classList.toggle('is-active', mode === 'login');
  registerTab.classList.toggle('is-active', isRegister);
  loginTab.setAttribute('aria-selected', String(mode === 'login'));
  registerTab.setAttribute('aria-selected', String(isRegister));
  displayNameField.hidden = !isRegister;
  displayNameInput.required = isRegister;
  usernameHint.hidden = !isRegister;
  recoveryCodeField.hidden = !isRecover;
  recoveryCodeInput.required = isRecover;
  passwordLabel.textContent = isRecover ? 'كلمة المرور الجديدة' : 'كلمة المرور';
  passwordInput.autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  forgotWrap.hidden = mode !== 'login';
  submitButton.textContent = isRegister
    ? 'إنشاء الحساب'
    : (isRecover ? 'استعادة الحساب' : 'تسجيل الدخول');
  message.textContent = '';
  message.className = 'form-message';
  if (updateUrl) {
    history.replaceState(null, '', isRegister ? '/register' : (isRecover ? '/recover' : '/login'));
  }
  renderTurnstile();
}

function showMessage(text, isError = true) {
  message.textContent = text;
  message.className = `form-message ${isError ? 'error' : 'success'}`;
}

function showRecoveryCode(code, username) {
  pendingProfileUrl = `/u/${encodeURIComponent(username)}`;
  recoveryCodeValue.textContent = code;
  form.hidden = true;
  tabs.hidden = true;
  recoveryPanel.hidden = false;
  title.textContent = 'احفظ رمز الاستعادة';
  intro.textContent = 'تم إنشاء حسابك. قبل فتح صفحتك، احفظ هذا الرمز في مكان آمن.';
  recoveryPanel.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

loginTab.addEventListener('click', () => setMode('login'));
registerTab.addEventListener('click', () => setMode('register'));

document.querySelector('#copyRecoveryCode').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(recoveryCodeValue.textContent);
    recoveryMessage.textContent = 'تم نسخ الرمز.';
    recoveryMessage.className = 'form-message success';
  } catch {
    recoveryMessage.textContent = 'تعذر النسخ تلقائيًا. انسخ الرمز يدويًا.';
    recoveryMessage.className = 'form-message error';
  }
});

document.querySelector('#continueAfterRecovery').addEventListener('click', () => {
  location.href = pendingProfileUrl;
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const username = usernameInput.value.trim().toLowerCase();
  const displayName = displayNameInput.value.trim();
  const password = passwordInput.value;
  const recoveryCode = recoveryCodeInput.value.trim();

  if (!/^[a-z0-9_]{3,30}$/.test(username)) {
    return showMessage('اسم المستخدم يجب أن يكون 3 إلى 30 حرفًا إنجليزيًا صغيرًا أو رقمًا أو شرطة سفلية.');
  }
  if (mode === 'register' && !displayName) {
    return showMessage('اكتب الاسم الذي سيظهر على صفحتك ومنشوراتك.');
  }
  if (mode === 'recover' && recoveryCode.replace(/[^A-Za-z0-9]/g, '').length !== 16) {
    return showMessage('اكتب رمز الاستعادة كاملًا كما حفظته.');
  }
  if (password.length < 8) {
    return showMessage('كلمة المرور يجب أن تكون 8 أحرف على الأقل.');
  }

  submitButton.disabled = true;
  submitButton.textContent = mode === 'register'
    ? 'جارٍ إنشاء الحساب...'
    : (mode === 'recover' ? 'جارٍ استعادة الحساب...' : 'جارٍ تسجيل الدخول...');
  message.textContent = '';

  try {
    const endpoint = mode === 'register'
      ? '/api/auth/register'
      : (mode === 'recover' ? '/api/auth/recover' : '/api/auth/login');
    const body = mode === 'recover'
      ? { username, recoveryCode, newPassword: password }
      : { username, displayName, password };
    if (turnstileRequired()) {
      body.turnstileToken = window.turnstile?.getResponse(turnstileWidgetId) || '';
      if (!body.turnstileToken) {
        submitButton.disabled = false;
        setMode(mode, { updateUrl: false });
        return showMessage('أكمل التحقق الأمني ثم حاول مجددًا.');
      }
    }
    const response = await fetch(endpoint, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر إكمال العملية. حاول مجددًا.');
    if (data.recoveryCode) {
      showRecoveryCode(data.recoveryCode, data.user.username);
      return;
    }
    showMessage('تم تسجيل الدخول. جارٍ فتح صفحتك...', false);
    location.href = `/u/${encodeURIComponent(data.user.username)}`;
  } catch (error) {
    resetTurnstile();
    submitButton.disabled = false;
    setMode(mode, { updateUrl: false });
    showMessage(error.message || 'تعذر الاتصال بالموقع. حاول مجددًا.');
  }
});

async function redirectIfSignedIn() {
  try {
    const response = await fetch('/api/auth/me', {
      headers: { Accept: 'application/json' },
      credentials: 'same-origin'
    });
    const data = await response.json().catch(() => ({}));
    turnstileSiteKey = data.turnstileSiteKey || null;
    renderTurnstile();
    if (mode !== 'recover' && data.user?.username) {
      location.replace(`/u/${encodeURIComponent(data.user.username)}`);
    }
  } catch {
    // Keep the form usable if the session check fails.
  }
}

setMode(mode, { updateUrl: false });
redirectIfSignedIn();
