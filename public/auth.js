const form = document.querySelector('#authForm');
const title = document.querySelector('#authTitle');
const intro = document.querySelector('#authIntro');
const loginTab = document.querySelector('#loginTab');
const registerTab = document.querySelector('#registerTab');
const displayNameField = document.querySelector('#displayNameField');
const displayNameInput = document.querySelector('#displayName');
const usernameInput = document.querySelector('#username');
const usernameHint = document.querySelector('#usernameHint');
const passwordInput = document.querySelector('#password');
const submitButton = document.querySelector('#authSubmit');
const message = document.querySelector('#authMessage');

let mode = location.pathname === '/register' ? 'register' : 'login';

function setMode(nextMode, { updateUrl = true } = {}) {
  mode = nextMode;
  const isRegister = mode === 'register';
  document.title = isRegister ? 'إنشاء حساب — مدونة 3bot' : 'تسجيل الدخول — مدونة 3bot';
  title.textContent = isRegister ? 'إنشاء حسابك' : 'تسجيل الدخول';
  intro.textContent = isRegister
    ? 'اختر اسم مستخدم واسمًا ظاهرًا، وستحصل فورًا على صفحتك الخاصة للنشر باسمك.'
    : 'سجّل دخولك لتنشر في صفحتك الخاصة وتظهر منشوراتك باسمك.';
  loginTab.classList.toggle('is-active', !isRegister);
  registerTab.classList.toggle('is-active', isRegister);
  loginTab.setAttribute('aria-selected', String(!isRegister));
  registerTab.setAttribute('aria-selected', String(isRegister));
  displayNameField.hidden = !isRegister;
  displayNameInput.required = isRegister;
  usernameHint.hidden = !isRegister;
  passwordInput.autocomplete = isRegister ? 'new-password' : 'current-password';
  submitButton.textContent = isRegister ? 'إنشاء الحساب وفتح صفحتي' : 'تسجيل الدخول';
  message.textContent = '';
  message.className = 'form-message';
  if (updateUrl) {
    history.replaceState(null, '', isRegister ? '/register' : '/login');
  }
}

function showMessage(text, isError = true) {
  message.textContent = text;
  message.className = `form-message ${isError ? 'error' : 'success'}`;
}

loginTab.addEventListener('click', () => setMode('login'));
registerTab.addEventListener('click', () => setMode('register'));

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const username = usernameInput.value.trim().toLowerCase();
  const displayName = displayNameInput.value.trim();
  const password = passwordInput.value;

  if (!/^[a-z0-9_]{3,30}$/.test(username)) {
    return showMessage('اسم المستخدم يجب أن يكون 3 إلى 30 حرفًا إنجليزيًا صغيرًا أو رقمًا أو شرطة سفلية.');
  }
  if (mode === 'register' && !displayName) {
    return showMessage('اكتب الاسم الذي سيظهر على صفحتك ومنشوراتك.');
  }
  if (password.length < 8) {
    return showMessage('كلمة المرور يجب أن تكون 8 أحرف على الأقل.');
  }

  submitButton.disabled = true;
  submitButton.textContent = mode === 'register' ? 'جارٍ إنشاء الحساب...' : 'جارٍ تسجيل الدخول...';
  message.textContent = '';

  try {
    const response = await fetch(mode === 'register' ? '/api/auth/register' : '/api/auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ username, displayName, password })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر إكمال العملية. حاول مجددًا.');
    showMessage(mode === 'register' ? 'تم إنشاء حسابك. جارٍ فتح صفحتك...' : 'تم تسجيل الدخول. جارٍ فتح صفحتك...', false);
    location.href = `/u/${encodeURIComponent(data.user.username)}`;
  } catch (error) {
    showMessage(error.message || 'تعذر الاتصال بالموقع. حاول مجددًا.');
    submitButton.disabled = false;
    submitButton.textContent = mode === 'register' ? 'إنشاء الحساب وفتح صفحتي' : 'تسجيل الدخول';
  }
});

async function redirectIfSignedIn() {
  try {
    const response = await fetch('/api/auth/me', {
      headers: { Accept: 'application/json' },
      credentials: 'same-origin'
    });
    const data = await response.json().catch(() => ({}));
    if (data.user?.username) {
      location.replace(`/u/${encodeURIComponent(data.user.username)}`);
    }
  } catch {
    // Keep the form usable if the session check fails.
  }
}

setMode(mode, { updateUrl: false });
redirectIfSignedIn();
