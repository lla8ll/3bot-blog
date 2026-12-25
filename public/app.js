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
const MAX_CONTENT_LENGTH = 1000000;
const FEED_PREVIEW_CHARS = 480;
const FEED_PREVIEW_LINES = 8;

const profileMatch = location.pathname.match(/^\/u\/([^/]+)\/?$/);
const profileUsername = profileMatch ? decodeURIComponent(profileMatch[1]).toLowerCase() : null;
const postMatch = location.pathname.match(/^\/p\/(\d{1,20})\/?$/);
const singlePostId = postMatch ? postMatch[1] : null;
const tagMatch = location.pathname.match(/^\/tag\/([^/]+)\/?$/);
const tagName = tagMatch ? decodeURIComponent(tagMatch[1]) : null;
const isSearchPage = location.pathname === '/search';
const searchQuery = isSearchPage ? (new URLSearchParams(location.search).get('q') || '') : '';
const isNotificationsPage = location.pathname === '/notifications';
const isMessagesPage = location.pathname === '/messages';
const conversationMatch = location.pathname.match(/^\/messages\/([^/]+)\/?$/);
const conversationUsername = conversationMatch ? decodeURIComponent(conversationMatch[1]).toLowerCase() : null;
const isCommunitiesPage = location.pathname === '/communities';
const communityMatch = location.pathname.match(/^\/c\/([^/]+)\/?$/);
const communitySlug = communityMatch ? decodeURIComponent(communityMatch[1]).toLowerCase() : null;
const isDiscoveryPage = Boolean(tagName || isSearchPage || isNotificationsPage
  || isMessagesPage || conversationUsername || isCommunitiesPage || communitySlug);
let currentUser = null;
let isAdmin = false;
let unreadNotificationCount = 0;
let unreadMessageCount = 0;
let myCommunities = [];
let currentCommunity = null;
let profileUser = null;
let isProfileOwner = false;
let nextCursor = null;
const PAGE_LIMIT = 20;

const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const VIDEO_TYPES = new Set(['video/mp4', 'video/webm']);

// --- Media privacy disclosure helpers ---
const MEDIA_PRIVACY_WARNING = 'تنبيه: تُعرض الوسائط عبر بوابة المدونة التي تتحقق من صلاحيتك، فلا يفتح رابطها المنسوخ لمن لا يحق له رؤية المحتوى. لكن من يحق له الرؤية يستطيع حفظ الملف وإعادة مشاركته، ولا يوجد تشفير بين الطرفين. لا ترسل وسائط حساسة.';

function composerPrivacyScope({ selectedCommunity = '', communityVisibility = null, protectedAccount = false } = {}) {
  if (selectedCommunity) {
    if (communityVisibility === 'private') return { label: 'مجتمع خاص', note: 'تظهر المشاركة داخل المجتمع الخاص وفق العضوية والصلاحيات داخل المدونة.', restricted: true };
    if (communityVisibility === 'public') return { label: 'مجتمع عام', note: protectedAccount ? 'تظهر المشاركة داخل المجتمع العام وفق إعدادات حماية حسابك.' : 'تظهر المشاركة داخل المجتمع العام ورابطها المباشر، لا في الرئيسية.', restricted: Boolean(protectedAccount) };
    return { label: 'نطاق غير مؤكد', note: 'تعذّر تحديد خصوصية المجتمع المختار. تحقّق من وجهة النشر قبل المشاركة.', restricted: true };
  }
  if (protectedAccount) return { label: 'حساب محمي', note: 'تظهر المشاركة داخل المدونة وفق إعدادات حماية حسابك.', restricted: true };
  return { label: 'منشورات عامة', note: 'منشورك عام ويظهر في صفحتك وفي الصفحة الرئيسية باسمك.', restricted: false };
}

function confirmRestrictedMedia(hasMedia, restricted, ask = (message) => window.confirm(message)) {
  return !hasMedia || !restricted || ask(`${MEDIA_PRIVACY_WARNING} هل تريد المتابعة؟`);
}
// --- End media privacy disclosure helpers ---

function privacyScopeForDestination(selectedCommunity = '') {
  const community = selectedCommunity && (currentCommunity?.slug === selectedCommunity
    ? currentCommunity : myCommunities.find((item) => item.slug === selectedCommunity));
  return composerPrivacyScope({ selectedCommunity, communityVisibility: community?.visibility,
    protectedAccount: Boolean(currentUser?.isProtected) });
}

function syncComposerPrivacy() {
  const scope = privacyScopeForDestination(document.querySelector('#communitySelect')?.value || '');
  const pill = document.querySelector('#visibilityPillLabel');
  if (pill) pill.textContent = scope.label;
  const note = document.querySelector('#privacyNote');
  if (note) note.textContent = `${scope.note} ${scope.restricted ? MEDIA_PRIVACY_WARNING : 'لا تشارك معلومات شخصية أو حساسة.'}`;
}

function mediaPrivacyHint(input, id) {
  const hint = make('p', 'field-hint', MEDIA_PRIVACY_WARNING);
  hint.id = id;
  if (input) input.setAttribute('aria-describedby', id);
  return hint;
}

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


// --- Multi-media picker (up to 8 files) + canvas image editor ---
const MAX_POST_MEDIA = 8;
const MEDIA_ACCEPT = 'image/jpeg,image/png,image/webp,image/gif,video/mp4,video/webm';

function mediaTypeOfFile(file) {
  if (VIDEO_TYPES.has(file.type)) return 'video';
  if (IMAGE_TYPES.has(file.type)) return 'image';
  return null;
}

// Pure editor logic mirrored from the server helpers (unit-tested there).
const IMAGE_FILTER_PRESETS = {
  none: '', bw: 'grayscale(1)',
  warm: 'sepia(0.35) saturate(1.2) hue-rotate(-10deg)',
  cold: 'hue-rotate(15deg) saturate(0.9) brightness(1.05)',
  vintage: 'sepia(0.6) contrast(0.9) brightness(1.05)'
};
function buildImageFilter({ preset = 'none', brightness = 100, contrast = 100, saturate = 100 } = {}) {
  const clamp = (v) => Math.min(200, Math.max(0, Number.isFinite(Number(v)) ? Number(v) : 100));
  const parts = [`brightness(${clamp(brightness) / 100})`, `contrast(${clamp(contrast) / 100})`, `saturate(${clamp(saturate) / 100})`];
  if (IMAGE_FILTER_PRESETS[preset]) parts.push(IMAGE_FILTER_PRESETS[preset]);
  return parts.join(' ');
}
function clampCropRect(rect) {
  const num = (v, f) => (Number.isFinite(Number(v)) ? Number(v) : f);
  const w = Math.min(1, Math.max(0.05, num(rect?.w, 1)));
  const h = Math.min(1, Math.max(0.05, num(rect?.h, 1)));
  return { x: Math.min(1 - w, Math.max(0, num(rect?.x, 0))), y: Math.min(1 - h, Math.max(0, num(rect?.y, 0))), w, h };
}
function cropRectForRatio(imageWidth, imageHeight, ratio) {
  if (!imageWidth || !imageHeight || !ratio) return { x: 0, y: 0, w: 1, h: 1 };
  const imageRatio = imageWidth / imageHeight;
  if (imageRatio > ratio) { const w = ratio / imageRatio; return { x: (1 - w) / 2, y: 0, w, h: 1 }; }
  const h = imageRatio / ratio;
  return { x: 0, y: (1 - h) / 2, w: 1, h };
}

let mediaItemSeq = 0;
function createMediaPicker({ onError = () => {}, showInput = true } = {}) {
  const element = make('div', 'media-picker');
  const items = [];
  const list = make('div', 'media-picker-list');
  const status = make('p', 'media-picker-status', '');
  status.setAttribute('aria-live', 'polite');
  let fileInput = null;
  if (showInput) {
    fileInput = make('input', 'media-picker-input');
    fileInput.type = 'file';
    fileInput.multiple = true;
    fileInput.accept = MEDIA_ACCEPT;
    fileInput.setAttribute('aria-label', 'اختر حتى 8 صور أو فيديوهات');
    fileInput.addEventListener('change', () => {
      addFiles([...fileInput.files]);
      fileInput.value = '';
    });
    element.append(fileInput);
  }
  element.append(list, status);

  function render() {
    list.replaceChildren();
    items.forEach((item, index) => {
      const cell = make('figure', 'media-picker-item');
      if (item.type === 'video') {
        const video = document.createElement('video');
        video.src = item.previewUrl;
        video.muted = true;
        video.playsInline = true;
        video.preload = 'metadata';
        cell.append(video);
      } else {
        const image = document.createElement('img');
        image.src = item.previewUrl;
        image.alt = `معاينة الملف ${index + 1}`;
        cell.append(image);
      }
      cell.append(make('figcaption', 'media-picker-badge', `${index + 1} · ${item.type === 'video' ? 'فيديو' : 'صورة'}`));
      const actions = make('div', 'media-picker-actions');
      const mkBtn = (label, title, handler, disabled = false) => {
        const button = make('button', 'media-picker-button', label);
        button.type = 'button';
        button.title = title;
        button.setAttribute('aria-label', title);
        button.disabled = disabled;
        button.addEventListener('click', handler);
        return button;
      };
      actions.append(
        mkBtn('‹', 'تقديم في الترتيب', () => move(index, -1), index === 0),
        mkBtn('›', 'تأخير في الترتيب', () => move(index, 1), index === items.length - 1)
      );
      if (item.type === 'image' && item.file.type !== 'image/gif') {
        actions.append(mkBtn('تحرير', 'تحرير الصورة قبل الرفع', () => {
          openImageEditor(item, (editedFile) => {
            URL.revokeObjectURL(item.previewUrl);
            item.file = editedFile;
            item.previewUrl = URL.createObjectURL(editedFile);
            item.uploaded = null;
            item.state = 'ready';
            item.error = '';
            render();
          });
        }));
      }
      actions.append(mkBtn('حذف', 'حذف الملف قبل النشر', () => {
        URL.revokeObjectURL(item.previewUrl);
        items.splice(index, 1);
        render();
      }));
      cell.append(actions);
      const stateText = item.state === 'uploading' ? 'جارٍ الرفع…'
        : item.state === 'done' ? 'تم الرفع ✓'
        : item.state === 'error' ? (item.error || 'فشل الرفع — أعد المحاولة')
        : '';
      if (stateText) cell.append(make('p', `media-picker-state${item.state === 'error' ? ' error' : ''}`, stateText));
      list.append(cell);
    });
    status.textContent = items.length
      ? `${items.length} من ${MAX_POST_MEDIA} ملفات — رتّبها بأزرار التقديم والتأخير.`
      : '';
  }

  function move(index, delta) {
    const target = index + delta;
    if (target < 0 || target >= items.length) return;
    [items[index], items[target]] = [items[target], items[index]];
    render();
  }

  function addFiles(files) {
    const errors = [];
    for (const file of files) {
      if (items.length >= MAX_POST_MEDIA) {
        errors.push(`يمكنك إرفاق ${MAX_POST_MEDIA} ملفات وسائط كحد أقصى في المنشور الواحد.`);
        break;
      }
      const type = mediaTypeOfFile(file);
      if (!type) { errors.push('صيغة أحد الملفات غير مدعومة. الصور JPG/PNG/WEBP/GIF والفيديو MP4/WEBM.'); continue; }
      if (file.size > MAX_MEDIA_BYTES) { errors.push('حجم أحد الملفات يتجاوز الحد الأقصى وهو 25 ميغابايت.'); continue; }
      mediaItemSeq += 1;
      items.push({
        id: mediaItemSeq, file, type,
        previewUrl: URL.createObjectURL(file),
        uploaded: null, state: 'ready', error: ''
      });
    }
    render();
    if (errors.length) onError([...new Set(errors)].join(' '));
    return items.length;
  }

  // Bounded-parallel upload (2 at a time). Already-uploaded items are kept,
  // so retrying after a failure re-uploads only what failed and the text
  // and selection survive.
  async function uploadAll(onProgress = () => {}) {
    const pending = items.filter((item) => !item.uploaded);
    let done = items.length - pending.length;
    onProgress(done, items.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < pending.length) {
        const item = pending[cursor];
        cursor += 1;
        item.state = 'uploading';
        item.error = '';
        render();
        try {
          item.uploaded = await uploadMediaToCloudinary(item.file, item.type);
          item.state = 'done';
        } catch (error) {
          item.state = 'error';
          item.error = error.message || 'فشل رفع الملف.';
          render();
          throw error;
        }
        done += 1;
        render();
        onProgress(done, items.length);
      }
    };
    await Promise.all([worker(), worker()]);
    return items.map((item) => ({
      type: item.type,
      url: item.uploaded.mediaUrl,
      publicId: item.uploaded.mediaPublicId
    }));
  }

  function clear() {
    for (const item of items) URL.revokeObjectURL(item.previewUrl);
    items.length = 0;
    render();
  }

  render();
  return {
    element, addFiles, uploadAll, clear,
    get count() { return items.length; },
    get firstType() { return items[0]?.type || null; }
  };
}

// Canvas image editor: crop (free / square / 16:9 / 4:3), rotate 90°,
// filter presets and brightness/contrast/saturation sliders. The edited
// result is saved as a new File that uploads instead of the original.
// Blob URLs are used for previews (CSP already allows blob: in img-src
// and media-src; see README).
function openImageEditor(item, onSave) {
  const overlay = make('div', 'media-editor-overlay');
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', 'محرر الصور');
  const panel = make('div', 'media-editor');
  panel.append(make('h3', 'media-editor-title', 'تحرير الصورة قبل الرفع'));
  const stage = make('div', 'media-editor-stage');
  const canvas = document.createElement('canvas');
  canvas.className = 'media-editor-canvas';
  const cropBox = make('div', 'media-editor-crop');
  const cropHandle = make('span', 'media-editor-crop-handle');
  cropBox.append(cropHandle);
  stage.append(canvas, cropBox);
  const message = make('p', 'media-editor-message', 'جارٍ تحميل الصورة…');
  message.setAttribute('aria-live', 'polite');

  const state = {
    rotation: 0, preset: 'none', brightness: 100, contrast: 100, saturate: 100,
    ratio: null, crop: { x: 0, y: 0, w: 1, h: 1 }
  };
  let source = null; // ImageBitmap or HTMLImageElement
  let rotated = null; // offscreen canvas with rotation applied

  const controls = make('div', 'media-editor-controls');
  const row = (labelText) => {
    const wrap = make('div', 'media-editor-row');
    if (labelText) wrap.append(make('span', 'media-editor-label', labelText));
    controls.append(wrap);
    return wrap;
  };
  const mkBtn = (parent, label, handler) => {
    const button = make('button', 'button button-outline button-small media-editor-button', label);
    button.type = 'button';
    button.addEventListener('click', handler);
    parent.append(button);
    return button;
  };

  const ratioRow = row('القص:');
  for (const [label, ratio] of [['حر', null], ['مربع', 1], ['16:9', 16 / 9], ['4:3', 4 / 3]]) {
    mkBtn(ratioRow, label, () => {
      state.ratio = ratio;
      if (rotated) {
        state.crop = ratio ? cropRectForRatio(rotated.width, rotated.height, ratio) : { x: 0, y: 0, w: 1, h: 1 };
      }
      syncCropBox();
    });
  }
  mkBtn(ratioRow, 'تدوير 90°', () => {
    state.rotation = (state.rotation + 90) % 360;
    buildRotated();
    state.crop = state.ratio && rotated
      ? cropRectForRatio(rotated.width, rotated.height, state.ratio)
      : { x: 0, y: 0, w: 1, h: 1 };
    draw();
  });

  const presetRow = row('فلتر:');
  for (const [label, preset] of [['بلا', 'none'], ['أبيض وأسود', 'bw'], ['دافئ', 'warm'], ['بارد', 'cold'], ['عتيق', 'vintage']]) {
    mkBtn(presetRow, label, () => { state.preset = preset; draw(); });
  }

  const sliders = {};
  for (const [key, label] of [['brightness', 'السطوع'], ['contrast', 'التباين'], ['saturate', 'التشبع']]) {
    const sliderRow = row(`${label}:`);
    const slider = make('input', 'media-editor-slider');
    slider.type = 'range';
    slider.min = '0';
    slider.max = '200';
    slider.value = '100';
    slider.setAttribute('aria-label', label);
    slider.addEventListener('input', () => { state[key] = Number(slider.value); draw(); });
    sliders[key] = slider;
    sliderRow.append(slider);
  }

  const actions = make('div', 'media-editor-actions');
  const resetButton = mkBtn(actions, 'إعادة تعيين', () => {
    Object.assign(state, { rotation: 0, preset: 'none', brightness: 100, contrast: 100, saturate: 100, ratio: null, crop: { x: 0, y: 0, w: 1, h: 1 } });
    for (const slider of Object.values(sliders)) slider.value = '100';
    buildRotated();
    draw();
  });
  resetButton.classList.remove('button-outline');
  const cancelButton = mkBtn(actions, 'إلغاء', close);
  cancelButton.classList.remove('button-outline');
  const saveButton = mkBtn(actions, 'حفظ التحرير', save);
  saveButton.classList.add('button-primary');
  saveButton.classList.remove('button-outline');

  panel.append(stage, message, controls, actions);
  overlay.append(panel);
  document.body.append(overlay);

  function close() {
    overlay.remove();
    document.removeEventListener('keydown', onKey);
  }
  function onKey(event) { if (event.key === 'Escape') close(); }
  document.addEventListener('keydown', onKey);
  overlay.addEventListener('click', (event) => { if (event.target === overlay) close(); });

  function buildRotated() {
    if (!source) return;
    const sw = source.width;
    const sh = source.height;
    const quarter = state.rotation % 180 !== 0;
    rotated = document.createElement('canvas');
    rotated.width = quarter ? sh : sw;
    rotated.height = quarter ? sw : sh;
    const ctx = rotated.getContext('2d');
    ctx.translate(rotated.width / 2, rotated.height / 2);
    ctx.rotate((state.rotation * Math.PI) / 180);
    ctx.drawImage(source, -sw / 2, -sh / 2);
  }

  function draw() {
    if (!rotated) return;
    canvas.width = rotated.width;
    canvas.height = rotated.height;
    const ctx = canvas.getContext('2d');
    ctx.filter = buildImageFilter(state);
    ctx.drawImage(rotated, 0, 0);
    syncCropBox();
  }

  function syncCropBox() {
    const crop = clampCropRect(state.crop);
    state.crop = crop;
    cropBox.style.left = `${crop.x * 100}%`;
    cropBox.style.top = `${crop.y * 100}%`;
    cropBox.style.width = `${crop.w * 100}%`;
    cropBox.style.height = `${crop.h * 100}%`;
  }

  // Drag to move the crop box; drag its corner handle to resize (pointer
  // events cover mouse and touch; touch-action:none in CSS).
  let drag = null;
  const pointerPos = (event) => {
    const rect = stage.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height))
    };
  };
  cropBox.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    cropBox.setPointerCapture(event.pointerId);
    drag = {
      mode: event.target === cropHandle ? 'resize' : 'move',
      start: pointerPos(event),
      crop: { ...state.crop }
    };
  });
  cropBox.addEventListener('pointermove', (event) => {
    if (!drag) return;
    const pos = pointerPos(event);
    const dx = pos.x - drag.start.x;
    const dy = pos.y - drag.start.y;
    if (drag.mode === 'move') {
      state.crop = clampCropRect({ ...drag.crop, x: drag.crop.x + dx, y: drag.crop.y + dy });
    } else {
      let w = drag.crop.w + dx;
      let h = drag.crop.h + dy;
      if (state.ratio && rotated) {
        // Keep the chosen aspect: derive height from width.
        h = (w * rotated.width) / state.ratio / rotated.height;
      }
      state.crop = clampCropRect({ ...drag.crop, w, h });
    }
    syncCropBox();
  });
  const endDrag = () => { drag = null; };
  cropBox.addEventListener('pointerup', endDrag);
  cropBox.addEventListener('pointercancel', endDrag);

  function save() {
    if (!rotated) return;
    const crop = clampCropRect(state.crop);
    const sx = Math.round(crop.x * rotated.width);
    const sy = Math.round(crop.y * rotated.height);
    const sw = Math.max(1, Math.round(crop.w * rotated.width));
    const sh = Math.max(1, Math.round(crop.h * rotated.height));
    const out = document.createElement('canvas');
    out.width = sw;
    out.height = sh;
    const ctx = out.getContext('2d');
    ctx.filter = buildImageFilter(state);
    ctx.drawImage(rotated, sx, sy, sw, sh, 0, 0, sw, sh);
    const keepType = ['image/png', 'image/webp'].includes(item.file.type) ? item.file.type : 'image/jpeg';
    const ext = keepType === 'image/png' ? 'png' : keepType === 'image/webp' ? 'webp' : 'jpg';
    out.toBlob((blob) => {
      if (!blob) { message.textContent = 'تعذر حفظ التحرير. حاول مجددًا.'; return; }
      if (blob.size > MAX_MEDIA_BYTES) { message.textContent = 'الصورة المحررة تتجاوز 25 ميغابايت.'; return; }
      const base = item.file.name.replace(/\.[^.]+$/, '') || 'image';
      onSave(new File([blob], `${base}-edited.${ext}`, { type: keepType }));
      close();
    }, keepType, 0.92);
  }

  (async () => {
    try {
      if (window.createImageBitmap) {
        source = await createImageBitmap(item.file, { imageOrientation: 'from-image' }).catch(() => createImageBitmap(item.file));
      } else {
        source = await new Promise((resolve, reject) => {
          const image = new Image();
          image.onload = () => resolve(image);
          image.onerror = reject;
          image.src = item.previewUrl;
        });
      }
      buildRotated();
      draw();
      message.textContent = 'اسحب إطار القص لتحريكه، واسحب زاويته لتغيير حجمه.';
    } catch {
      message.textContent = 'تعذر فتح الصورة في المحرر. يمكنك رفعها كما هي.';
    }
  })();
}

// --- Media grid display + lightbox ---
function postMediaItems(post) {
  if (Array.isArray(post.media) && post.media.length) return post.media;
  if (post.mediaUrl && (post.type === 'image' || post.type === 'video')) {
    return [{ type: post.type, url: post.mediaUrl, displayUrl: post.mediaDisplayUrl, posterUrl: post.mediaPosterUrl, alt: post.mediaAlt }];
  }
  return [];
}

function openMediaLightbox(images, startIndex) {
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
    image.alt = images[index].alt || 'صورة منشورة';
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

function renderMediaGrid(post, { quoted = false } = {}) {
  const items = postMediaItems(post);
  if (!items.length) return null;
  const grid = make('div', `media-grid media-grid--${Math.min(items.length, 4)}${quoted ? ' media-grid--quoted' : ''}`);
  const images = items.filter((item) => item.type === 'image');
  for (const item of items) {
    const cell = make('figure', 'media-grid-item');
    if (item.type === 'video') {
      const video = document.createElement('video');
      video.className = 'post-video media-grid-video';
      video.src = item.displayUrl || item.url;
      if (item.posterUrl) video.poster = item.posterUrl;
      video.width = 1280;
      video.height = 720;
      video.controls = true;
      video.preload = 'metadata';
      video.playsInline = true;
      cell.append(video);
    } else {
      const button = make('button', 'media-grid-image-button');
      button.type = 'button';
      button.setAttribute('aria-label', 'تكبير الصورة');
      const image = document.createElement('img');
      image.className = 'post-image media-grid-image';
      image.src = item.displayUrl || item.url;
      image.alt = item.alt || post.mediaAlt || 'صورة منشورة';
      image.width = 1200;
      image.height = 900;
      image.loading = 'lazy';
      image.decoding = 'async';
      button.append(image);
      button.addEventListener('click', () => openMediaLightbox(images, images.indexOf(item)));
      cell.append(button);
    }
    grid.append(cell);
  }
  return grid;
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

const mainMediaPicker = createMediaPicker({
  showInput: false,
  onError: (text) => showMessage(text, true)
});
document.querySelector('#mediaPickerHost')?.append(mainMediaPicker.element);
mediaInput.multiple = true;
mediaInput.accept = MEDIA_ACCEPT;
mediaInput.addEventListener('change', () => {
  mainMediaPicker.addFiles([...mediaInput.files]);
  mediaInput.value = '';
});

function syncComposer() {
  const type = typeField.value;
  const isMedia = type === 'image' || type === 'video';
  mediaField.hidden = !isMedia;
  pollField.hidden = type !== 'poll';
  document.querySelector('#mediaLabel').textContent = 'اختر حتى 8 صور أو فيديوهات';
  contentField.placeholder = type === 'poll' ? 'اكتب سؤال الاستطلاع...' : (isMedia ? 'أضف وصفًا اختياريًا...' : 'اكتب فكرتك هنا...');
  contentField.required = type === 'text' || type === 'poll';
  if (type === 'poll' && optionsHost.children.length === 0) { addOption(); addOption(); }
  syncComposerPrivacy();
}

typeField.addEventListener('change', syncComposer);
document.querySelector('#communitySelect')?.addEventListener('change', syncComposerPrivacy);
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

// Mirror of the server hashtag normalization, so a token in the text
// links only when the server actually linked that tag to the post.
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

// Linkify #hashtags and @mentions by building DOM text nodes and
// anchors only — post text is never injected as HTML, so markup in a
// post stays inert. Only server-confirmed tags/mentions become links.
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
      if (tag && tagSet.has(tag)) {
        href = `/tag/${encodeURIComponent(tag)}`;
        className = 'hashtag-link';
      }
    } else {
      const username = match[2].toLowerCase();
      if (/^[a-z0-9_]{3,30}$/.test(username) && mentionSet.has(username)) {
        href = `/u/${encodeURIComponent(username)}`;
        className = 'mention-link';
      }
    }
    if (!href) continue;
    if (match.index > lastIndex) {
      fragment.append(document.createTextNode(source.slice(lastIndex, match.index)));
    }
    const link = make('a', className, match[0]);
    link.href = href;
    fragment.append(link);
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < source.length) {
    fragment.append(document.createTextNode(source.slice(lastIndex)));
  }
  return fragment;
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
  const paragraph = make('p', 'post-content');
  paragraph.append(renderRichText(text, post));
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
        post.hashtags = data.post.hashtags || post.hashtags;
        post.mentions = data.post.mentions || post.mentions;
        post.contentTruncated = false;
        paragraph.replaceChildren(renderRichText(post.content, post));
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
    if (author.isProtected) copy.append(make('span', 'protected-badge', '🔒 حساب محمي'));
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

const REPLY_POLICY_OPTIONS = [
  ['everyone', 'الردود: الكل'],
  ['following', 'الردود: من أتابعهم'],
  ['followers', 'الردود: متابعوني المعتمدون'],
  ['none', 'الردود: لا أحد']
];

function makeReplyPolicySelect(className = 'reply-policy-select') {
  const select = make('select', className);
  select.setAttribute('aria-label', 'من يمكنه الرد على هذا المنشور');
  for (const [value, label] of REPLY_POLICY_OPTIONS) {
    const option = make('option', '', label);
    option.value = value;
    select.append(option);
  }
  return select;
}

async function reportAccount(username, button) {
  if (!requireLoginForSocial()) return;
  const reason = window.prompt('سبب بلاغ الحساب (اختياري). سيصل إلى إدارة المدونة لمراجعته:', '');
  if (reason === null) return;
  button.disabled = true;
  try {
    const response = await fetch(`/api/users/${encodeURIComponent(username)}/report`, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ reason: reason.trim() })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر إرسال البلاغ.');
    showToast('وصل بلاغك عن الحساب إلى إدارة المدونة. شكرًا لك.', 'success');
    button.textContent = 'تم الإبلاغ عن الحساب';
  } catch (error) {
    button.disabled = false;
    showToast(error.message || 'تعذر إرسال البلاغ.', 'error');
  }
}

async function toggleMuteUser(username, currentlyMuted, button) {
  if (!requireLoginForSocial()) return;
  button.disabled = true;
  try {
    const response = await fetch(`/api/users/${encodeURIComponent(username)}/mute`, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ muted: !currentlyMuted })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر تحديث الكتم.');
    showToast(data.muted
      ? 'كتمت هذا الحساب. لن تظهر منشوراته وردوده لك، ولن يُعلم بالكتم.'
      : 'ألغيت كتم هذا الحساب.', 'success');
    await loadPosts();
  } catch (error) {
    button.disabled = false;
    showToast(error.message || 'تعذر تحديث الكتم.', 'error');
  }
}

async function toggleBlockUser(username, currentlyBlocked, button) {
  if (!requireLoginForSocial()) return;
  if (!currentlyBlocked && !window.confirm(
    'حظر هذا الحساب؟ لن يرى أيٌّ منكما محتوى الآخر أو ملفه، وستُلغى المتابعة بينكما، ولن يستطيع الرد أو الإعجاب أو إعادة النشر أو اقتباس منشوراتك.'
  )) return;
  button.disabled = true;
  try {
    const response = await fetch(`/api/users/${encodeURIComponent(username)}/block`, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ blocked: !currentlyBlocked })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر تحديث الحظر.');
    showToast(data.blocked ? 'حظرت هذا الحساب.' : 'ألغيت حظر هذا الحساب.', 'success');
    await loadPosts();
  } catch (error) {
    button.disabled = false;
    showToast(error.message || 'تعذر تحديث الحظر.', 'error');
  }
}

function authorRelationMenu(post) {
  if (!currentUser || !post.author || String(post.author.id) === String(currentUser.id)) return null;
  const details = make('details', 'author-menu');
  const summary = make('summary', 'author-menu-summary', '⋯');
  summary.setAttribute('aria-label', `خيارات حساب ${post.author.displayName || post.author.username}`);
  details.append(summary);
  const menu = make('div', 'author-menu-items');
  const muteButton = make('button', 'author-menu-item',
    post.author.isMutedByViewer ? 'إلغاء كتم الحساب' : 'كتم الحساب');
  muteButton.type = 'button';
  muteButton.addEventListener('click', () => toggleMuteUser(post.author.username, Boolean(post.author.isMutedByViewer), muteButton));
  const blockButton = make('button', 'author-menu-item',
    post.author.isBlockedByViewer ? 'إلغاء حظر الحساب' : 'حظر الحساب');
  blockButton.type = 'button';
  blockButton.addEventListener('click', () => toggleBlockUser(post.author.username, Boolean(post.author.isBlockedByViewer), blockButton));
  const reportButton = make('button', 'author-menu-item', 'بلاغ عن الحساب');
  reportButton.type = 'button';
  reportButton.addEventListener('click', () => reportAccount(post.author.username, reportButton));
  menu.append(muteButton, blockButton, reportButton);
  details.append(menu);
  return details;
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

function requireLoginForSocial() {
  if (currentUser) return true;
  showToast('سجّل الدخول أولًا لتتمكن من التفاعل.', 'error');
  window.setTimeout(() => { location.href = '/login'; }, 700);
  return false;
}

async function toggleLike(post, button) {
  if (!requireLoginForSocial()) return;
  button.disabled = true;
  try {
    const response = await fetch(`/api/posts/${encodeURIComponent(post.id)}/like`, {
      method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json' }
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر تحديث الإعجاب.');
    post.likedByViewer = Boolean(data.liked);
    post.likeCount = Number(data.likeCount || 0);
    syncLikeButton(post, button);
  } catch (error) {
    showToast(error.message || 'تعذر تحديث الإعجاب.', 'error');
  } finally {
    button.disabled = false;
  }
}

function syncLikeButton(post, button) {
  button.textContent = `${post.likedByViewer ? '♥' : '♡'} ${Number(post.likeCount || 0)}`;
  button.classList.toggle('is-active', Boolean(post.likedByViewer));
  button.setAttribute('aria-pressed', String(Boolean(post.likedByViewer)));
  button.setAttribute('aria-label', `${button.textContent} — ${post.likedByViewer ? 'أعجبني — إلغاء الإعجاب' : 'إعجاب'}`);
  button.title = post.likedByViewer ? 'أعجبني' : 'إعجاب';
}

async function toggleRepost(post, button) {
  if (!requireLoginForSocial()) return;
  button.disabled = true;
  try {
    const response = await fetch(`/api/posts/${encodeURIComponent(post.id)}/repost`, {
      method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json' }
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر تحديث إعادة النشر.');
    post.repostedByViewer = Boolean(data.reposted);
    post.repostCount = Number(data.repostCount || 0);
    showToast(data.reposted ? 'أعدت نشر المنشور.' : 'ألغيت إعادة النشر.', 'success');
    if (singlePostId) {
      syncRepostButton(post, button);
      button.disabled = false;
    } else {
      await loadPosts();
    }
  } catch (error) {
    button.disabled = false;
    showToast(error.message || 'تعذر تحديث إعادة النشر.', 'error');
  }
}

function syncRepostButton(post, button) {
  button.textContent = `↻ إعادة نشر ${Number(post.repostCount || 0)}`;
  button.classList.toggle('is-active', Boolean(post.repostedByViewer));
  button.setAttribute('aria-pressed', String(Boolean(post.repostedByViewer)));
}

function syncBookmarkButton(post, button) {
  button.textContent = post.bookmarkedByViewer ? '🔖 محفوظ' : '🔖 حفظ';
  button.classList.toggle('is-active', Boolean(post.bookmarkedByViewer));
  button.setAttribute('aria-pressed', String(Boolean(post.bookmarkedByViewer)));
  button.setAttribute('aria-label', post.bookmarkedByViewer ? 'محفوظ — إزالة من المحفوظات' : 'حفظ في المحفوظات');
}

async function toggleBookmark(post, button) {
  if (!requireLoginForSocial()) return;
  button.disabled = true;
  try {
    const response = await fetch(`/api/posts/${encodeURIComponent(post.id)}/bookmark`, {
      method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json' }
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر تحديث الحفظ.');
    post.bookmarkedByViewer = Boolean(data.bookmarked);
    syncBookmarkButton(post, button);
    showToast(data.bookmarked ? 'حُفظ في محفوظاتك.' : 'أُزيل من محفوظاتك.', 'success');
  } catch (error) {
    showToast(error.message || 'تعذر تحديث الحفظ.', 'error');
  } finally {
    button.disabled = false;
  }
}

function toggleQuoteForm(post, card, button) {
  const existing = card.querySelector('.quote-form');
  if (existing) {
    existing.remove();
    button.setAttribute('aria-expanded', 'false');
    return;
  }
  if (!requireLoginForSocial()) return;
  const formEl = make('form', 'quote-form');
  const textarea = make('textarea', 'quote-content');
  textarea.maxLength = MAX_CONTENT_LENGTH;
  textarea.placeholder = 'اكتب تعليقك على هذا المنشور...';
  textarea.setAttribute('aria-label', 'تعليق الاقتباس');
  const submit = make('button', 'button button-primary button-small', 'نشر الاقتباس');
  submit.type = 'submit';
  const cancel = make('button', 'button button-outline button-small', 'إلغاء');
  cancel.type = 'button';
  cancel.addEventListener('click', () => {
    formEl.remove();
    button.setAttribute('aria-expanded', 'false');
  });
  const policySelect = makeReplyPolicySelect('quote-reply-policy');
  const communitySelect = makeCommunitySelect('quote-community-select');
  const quotePicker = createMediaPicker({ onError: (text) => showToast(text, 'error') });
  const row = make('div', 'quote-form-actions');
  row.append(submit, cancel);
  const quoteMediaHint = mediaPrivacyHint(quotePicker.element.querySelector('input[type="file"]'), `quote-media-privacy-${post.id}`);
  formEl.append(textarea, quotePicker.element, quoteMediaHint, policySelect, communitySelect, row);
  formEl.addEventListener('submit', async (event) => {
    event.preventDefault();
    const content = textarea.value.trim();
    if (!content) {
      showToast('اكتب تعليقك على الاقتباس أولًا.', 'error');
      textarea.focus();
      return;
    }
    // Quoted content may have visibility context not represented in the picker.
    if (!confirmRestrictedMedia(quotePicker.count > 0, true)) return;
    submit.disabled = true;
    submit.textContent = 'جارٍ النشر...';
    try {
      const media = quotePicker.count
        ? await quotePicker.uploadAll((done, total) => { submit.textContent = `جارٍ رفع الوسائط ${done}/${total}…`; })
        : undefined;
      submit.textContent = 'جارٍ النشر...';
      const response = await fetch(`/api/posts/${encodeURIComponent(post.id)}/quote`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ content, replyPolicy: policySelect.value, communitySlug: communitySelect.value || undefined, media })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'تعذر نشر الاقتباس.');
      showToast('تم نشر اقتباسك.', 'success');
      location.href = `/p/${encodeURIComponent(data.id)}`;
    } catch (error) {
      submit.disabled = false;
      submit.textContent = 'نشر الاقتباس';
      showToast(error.message || 'تعذر نشر الاقتباس.', 'error');
    }
  });
  card.append(formEl);
  button.setAttribute('aria-expanded', 'true');
  textarea.focus();
}

function renderQuotedPost(quoted) {
  if (!quoted) return null;
  if (quoted.unavailable) {
    return make('div', 'quoted-post quoted-post--unavailable', 'المنشور الأصلي غير متاح حاليًا.');
  }
  const box = make('section', 'quoted-post');
  box.append(renderAuthor(quoted));
  if (quoted.content) {
    const quotedContent = make('p', 'quoted-post-content');
    quotedContent.append(renderRichText(quoted.content, quoted));
    box.append(quotedContent);
  }
  const quotedGrid = renderMediaGrid(quoted, { quoted: true });
  if (quotedGrid) box.append(quotedGrid);
  if (quoted.type === 'poll' && (quoted.options || []).length) {
    const list = make('ul', 'quoted-poll-options');
    for (const option of quoted.options) {
      list.append(make('li', '', `${option.label} · ${option.votes}`));
    }
    box.append(list);
  }
  const link = make('a', 'quoted-post-link', 'فتح المنشور الأصلي');
  link.href = `/p/${encodeURIComponent(quoted.id)}`;
  box.append(link);
  return box;
}

function renderPost(post, { single = false } = {}) {
  const card = make('article', 'post-card');
  card.id = `post-${post.id}`;
  card.dataset.type = post.type || '';
  if (post.repostedBy) {
    const repostHead = make('p', 'repost-head');
    const reposter = make('a', 'repost-head-link', post.repostedBy.displayName || post.repostedBy.username);
    reposter.href = `/u/${encodeURIComponent(post.repostedBy.username)}`;
    repostHead.append(make('span', '', '↻ أعاد نشرها '), reposter);
    card.append(repostHead);
  }
  card.append(renderAuthor(post));
  const meta = make('div', 'post-meta');
  const mediaCount = postMediaItems(post).length;
  const kindLabel = mediaCount > 1
    ? `وسائط (${mediaCount})`
    : ({text:'منشور نصي',image:'صورة',video:'فيديو',poll:'استطلاع رأي'}[post.type] || 'مشاركة');
  const kind = post.isReply ? `رد · ${kindLabel}` : kindLabel;
  const metaStart = make('span', 'post-meta-start');
  metaStart.append(make('span', 'post-kind', kind));
  if (post.isHidden) metaStart.append(make('span', 'hidden-badge', 'مخفي عن الزوّار'));
  if (post.community) {
    const badge = make('a', 'community-badge',
      `${post.community.visibility === 'private' ? '🔒' : '👥'} ${post.community.name || post.community.slug}`);
    badge.href = `/c/${encodeURIComponent(post.community.slug || '')}`;
    metaStart.append(badge);
  }
  if (post.replyPolicy && post.replyPolicy !== 'everyone') {
    metaStart.append(make('span', 'reply-policy-badge', `الردود: ${post.replyPolicyLabel || post.replyPolicy}`));
  }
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
  if (post.community && currentCommunity
    && currentCommunity.slug === post.community.slug
    && currentCommunity.viewerStatus === 'approved'
    && ['owner', 'moderator'].includes(currentCommunity.viewerRole)
    && !post.isHidden) {
    const hideButton = make('button', 'report-post-button', 'إخفاء (إشراف)');
    hideButton.type = 'button';
    hideButton.addEventListener('click', async () => {
      if (!window.confirm('إخفاء هذا المنشور عن أعضاء المجتمع؟')) return;
      hideButton.disabled = true;
      try {
        const response = await fetch(
          `/api/communities/${encodeURIComponent(post.community.slug)}/posts/${encodeURIComponent(post.id)}/hide`,
          { method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json' } });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || 'تعذر إخفاء المنشور.');
        showToast('أُخفي المنشور عن المجتمع.', 'success');
        card.remove();
      } catch (error) {
        hideButton.disabled = false;
        showToast(error.message || 'تعذر إخفاء المنشور.', 'error');
      }
    });
    metaEnd.append(hideButton);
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
  const relationMenu = authorRelationMenu(post);
  if (relationMenu) metaEnd.append(relationMenu);
  meta.append(metaEnd);
  card.append(meta);
  if (post.content) card.append(renderPostContent(post, { full: single }));
  const mediaGrid = renderMediaGrid(post);
  if (mediaGrid) card.append(mediaGrid);
  if (post.type === 'poll') renderPoll(card, post);
  const quotedBox = renderQuotedPost(post.quotedPost);
  if (quotedBox) card.append(quotedBox);
  const actions = make('div', 'post-actions');
  const replyLink = make('a', 'reply-link', 'رد');
  replyLink.href = single ? '#replyComposer' : `/p/${encodeURIComponent(post.id)}#replyComposer`;
  replyLink.setAttribute('aria-label', 'رد على هذا المنشور');
  if (single) {
    replyLink.addEventListener('click', (event) => {
      const composer = document.querySelector('#replyContent');
      if (composer) { event.preventDefault(); composer.focus(); composer.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
    });
  }
  const countLink = make('a', 'reply-count', replyCountLabel(post.replyCount));
  countLink.href = single ? '#replies' : `/p/${encodeURIComponent(post.id)}#replies`;
  const likeButton = make('button', 'social-button like-button');
  likeButton.type = 'button';
  syncLikeButton(post, likeButton);
  likeButton.addEventListener('click', () => toggleLike(post, likeButton));
  const bookmarkButton = make('button', 'social-button bookmark-button');
  bookmarkButton.type = 'button';
  syncBookmarkButton(post, bookmarkButton);
  bookmarkButton.addEventListener('click', () => toggleBookmark(post, bookmarkButton));
  actions.append(replyLink, countLink, likeButton, bookmarkButton);
  if (!post.isReply) {
    const authorProtected = Boolean(post.author?.isProtected);
    const inCommunity = Boolean(post.community);
    const repostButton = make('button', 'social-button repost-button');
    repostButton.type = 'button';
    syncRepostButton(post, repostButton);
    if (authorProtected || inCommunity) {
      repostButton.disabled = true;
      repostButton.title = inCommunity
        ? 'منشورات المجتمعات حصرية داخل مجتمعها'
        : 'حساب محمي: لا يمكن إعادة نشر منشوراته';
    } else {
      repostButton.addEventListener('click', () => toggleRepost(post, repostButton));
    }
    const quoteButton = make('button', 'social-button quote-button', `اقتباس ${Number(post.quoteCount || 0)}`);
    quoteButton.type = 'button';
    quoteButton.setAttribute('aria-expanded', 'false');
    if (authorProtected || inCommunity) {
      quoteButton.disabled = true;
      quoteButton.title = inCommunity
        ? 'منشورات المجتمعات حصرية داخل مجتمعها'
        : 'حساب محمي: لا يمكن اقتباس منشوراته';
    } else {
      quoteButton.addEventListener('click', () => toggleQuoteForm(post, card, quoteButton));
    }
    actions.append(repostButton, quoteButton);
  }
  card.append(actions);
  if (!single) {
    card.classList.add('is-clickable');
    card.addEventListener('click', (event) => {
      if (event.target.closest('a, button, video, input, select, textarea, label, summary, details')) return;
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

async function toggleFollow(button) {
  if (!requireLoginForSocial()) return;
  button.disabled = true;
  try {
    const response = await fetch(`/api/users/${encodeURIComponent(profileUser.username)}/follow`, {
      method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json' }
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر تحديث المتابعة.');
    const messages = {
      following: 'أنت الآن تتابع هذا الحساب.',
      pending: 'أُرسل طلب المتابعة، وبانتظار موافقة صاحب الحساب.',
      none: 'أُلغيت المتابعة.'
    };
    showToast(messages[data.followState] || 'تم تحديث المتابعة.', 'success');
    await loadPosts();
  } catch (error) {
    button.disabled = false;
    showToast(error.message || 'تعذر تحديث المتابعة.', 'error');
  }
}

async function toggleFollowList(direction, button) {
  const panel = document.querySelector('#followListPanel');
  if (!panel) return;
  if (!panel.hidden && panel.dataset.direction === direction) {
    panel.hidden = true;
    panel.replaceChildren();
    return;
  }
  panel.hidden = false;
  panel.dataset.direction = direction;
  panel.replaceChildren(make('p', 'loading-state', 'جارٍ تحميل القائمة...'));
  try {
    const response = await fetch(`/api/users/${encodeURIComponent(profileUser.username)}/${direction}`, {
      headers: { Accept: 'application/json' }, credentials: 'same-origin'
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر تحميل القائمة.');
    panel.replaceChildren();
    const head = make('div', 'follow-list-head');
    head.append(make('strong', '', direction === 'followers' ? 'المتابِعون' : 'المتابَعون'));
    const close = make('button', 'follow-list-close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', 'إغلاق القائمة');
    close.addEventListener('click', () => { panel.hidden = true; panel.replaceChildren(); });
    head.append(close);
    panel.append(head);
    if (!(data.users || []).length) {
      panel.append(make('p', 'empty-state', direction === 'followers' ? 'لا متابِعين بعد.' : 'لا يتابع أحدًا بعد.'));
      return;
    }
    const list = make('ul', 'follow-list');
    for (const user of data.users) {
      const item = make('li', 'follow-list-item');
      const link = make('a', 'follow-list-link', `${user.displayName || user.username} (@${user.username})`);
      link.href = `/u/${encodeURIComponent(user.username)}`;
      item.append(link);
      if (user.isProtected) item.append(make('span', 'protected-badge', '🔒 حساب محمي'));
      list.append(item);
    }
    panel.append(list);
  } catch (error) {
    panel.replaceChildren(make('p', 'empty-state', error.message || 'تعذر تحميل القائمة.'));
  }
}

function renderProfileSocial(data) {
  const host = document.querySelector('#profileSocial');
  if (!host) return;
  host.replaceChildren();
  host.hidden = false;
  if (profileUser.isProtected) {
    host.append(make('span', 'protected-badge protected-badge--large', '🔒 حساب محمي'));
  }
  if (data.canViewContent && data.followerCount != null) {
    const followers = make('button', 'follow-count-button', `${data.followerCount} متابِع`);
    followers.type = 'button';
    followers.addEventListener('click', () => toggleFollowList('followers', followers));
    const following = make('button', 'follow-count-button', `${data.followingCount} متابَع`);
    following.type = 'button';
    following.addEventListener('click', () => toggleFollowList('following', following));
    host.append(followers, following);
  }
  if (data.isBlocked) {
    host.append(make('p', 'protected-note', 'أنت حاظر هذا الحساب، فلا يظهر محتواه ولا ملفه التفصيلي لك، ولا يظهر محتواك له.'));
    const unblockButton = make('button', 'button button-small button-outline', 'إلغاء الحظر');
    unblockButton.type = 'button';
    unblockButton.addEventListener('click', () => toggleBlockUser(profileUser.username, true, unblockButton));
    host.append(unblockButton);
    return;
  }
  if (!isProfileOwner) {
    const labels = {
      following: 'تتابع ✓ · إلغاء المتابعة',
      pending: 'طلبك قيد المراجعة · إلغاء الطلب',
      none: profileUser.isProtected ? 'طلب متابعة' : 'متابعة'
    };
    const followButton = make('button', 'button button-small button-primary follow-button', labels[data.followState] || labels.none);
    followButton.type = 'button';
    followButton.addEventListener('click', () => toggleFollow(followButton));
    host.append(followButton);
    if (currentUser) {
      const muteButton = make('button', 'button button-small button-outline',
        data.isMuted ? 'إلغاء الكتم' : 'كتم');
      muteButton.type = 'button';
      muteButton.addEventListener('click', () => toggleMuteUser(profileUser.username, Boolean(data.isMuted), muteButton));
      const blockButton = make('button', 'button button-small button-outline', 'حظر');
      blockButton.type = 'button';
      blockButton.addEventListener('click', () => toggleBlockUser(profileUser.username, false, blockButton));
      const reportButton = make('button', 'button button-small button-outline', 'بلاغ عن الحساب');
      reportButton.type = 'button';
      reportButton.addEventListener('click', () => reportAccount(profileUser.username, reportButton));
      const messageButton = make('a', 'button button-small button-outline', '✉ رسالة خاصة');
      messageButton.href = `/messages/${encodeURIComponent(profileUser.username)}`;
      host.append(messageButton, muteButton, blockButton, reportButton);
      if (data.isMuted) {
        host.append(make('p', 'protected-note', 'هذا الحساب مكتوم لديك: لا تظهر منشوراته في الرئيسية وصفحة المنشور والردود، وتراها هنا فقط لأنك زرت صفحته.'));
      }
    }
  }
  if (!data.canViewContent) {
    host.append(make('p', 'protected-note',
      data.followState === 'pending'
        ? 'هذا حساب محمي. طلب متابعتك بانتظار موافقة صاحبه، وستظهر منشوراته لك بعد القبول.'
        : 'هذا حساب محمي. منشوراته وردوده وتفاصيل ملفه متاحة للمتابعين المعتمدين فقط.'));
  }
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
  if (intro) {
    intro.textContent = data.isBlocked
      ? `@${profileUser.username} · حساب محظور لديك`
      : data.canViewContent
        ? `@${profileUser.username} · ${data.postCount} منشور${joinedText}`
        : `@${profileUser.username} · حساب محمي`;
  }
  renderProfileSocial(data);
  const features = document.querySelector('#features');
  if (features) features.hidden = true;
  const feedEyebrow = document.querySelector('#feedEyebrow');
  if (feedEyebrow) feedEyebrow.textContent = data.isBlocked ? 'حساب محظور' : (data.canViewContent ? 'المنشورات وإعادة النشر' : 'حساب محمي');
  const feedTitle = document.querySelector('#feedTitle');
  if (feedTitle) feedTitle.textContent = isProfileOwner ? 'منشوراتك' : `منشورات ${profileUser.displayName}`;
  const composerTitle = document.querySelector('#composerTitle');
  if (composerTitle) composerTitle.textContent = 'اكتب في صفحتك';
  syncPublisherVisibility();
}

function feedUrl(cursor) {
  const params = new URLSearchParams({ limit: String(PAGE_LIMIT) });
  if (cursor) params.set('cursor', cursor);
  if (communitySlug) return `/api/communities/${encodeURIComponent(communitySlug)}?${params}`;
  if (tagName) return `/api/tags/${encodeURIComponent(tagName)}?${params}`;
  if (isSearchPage) {
    params.set('q', searchQuery);
    return `/api/search?${params}`;
  }
  const base = profileUsername ? `/api/users/${encodeURIComponent(profileUsername)}` : '/api/posts';
  return `${base}?${params}`;
}

function setupDiscoveryShell(eyebrow, title) {
  const hero = document.querySelector('.hero');
  if (hero) hero.hidden = true;
  const feedEyebrow = document.querySelector('#feedEyebrow');
  if (feedEyebrow) feedEyebrow.textContent = eyebrow;
  const feedTitle = document.querySelector('#feedTitle');
  if (feedTitle) feedTitle.textContent = title;
  document.title = `${title} — مدونة 3bot`;
}

async function loadTrending() {
  const section = document.querySelector('#trendingSection');
  const host = document.querySelector('#trendingTags');
  if (!section || !host || profileUsername || singlePostId || isDiscoveryPage) return;
  try {
    const response = await fetch('/api/trending?limit=10', {
      headers: { Accept: 'application/json' }, credentials: 'same-origin'
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !(data.tags || []).length) return;
    host.replaceChildren();
    for (const item of data.tags) {
      const link = make('a', 'trending-tag', `#${item.tag} · ${item.count}`);
      link.href = `/tag/${encodeURIComponent(item.tag)}`;
      host.append(link);
    }
    section.hidden = false;
  } catch {
    // Trending is decorative; the feed still loads without it.
  }
}

async function loadTagPage() {
  setupDiscoveryShell('وسم', `#${tagName}`);
  nextCursor = null;
  feed.replaceChildren(make('p', 'loading-state', 'جارٍ تحميل منشورات الوسم...'));
  try {
    const response = await fetch(feedUrl(null), { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر تحميل صفحة الوسم.');
    setupDiscoveryShell('وسم', `#${data.tag} (${data.postCount})`);
    nextCursor = data.nextCursor || null;
    feed.replaceChildren();
    if (!(data.posts || []).length) {
      feed.append(make('p', 'empty-state', 'لا منشورات ظاهرة بهذا الوسم بعد.'));
      return;
    }
    for (const post of data.posts) feed.append(renderPost(post));
    appendLoadMoreButton();
  } catch (error) {
    feed.replaceChildren(make('p', 'empty-state', error.message || 'تعذر تحميل صفحة الوسم.'));
  }
}

function renderSearchUsers(users) {
  if (!users.length) return null;
  const section = make('section', 'search-section');
  section.append(make('h3', 'search-section-title', 'المستخدمون'));
  const list = make('ul', 'search-user-list');
  for (const user of users) {
    const item = make('li', 'search-user-item');
    const link = make('a', 'search-user-link', `${user.displayName || user.username} (@${user.username})`);
    link.href = `/u/${encodeURIComponent(user.username)}`;
    item.append(link);
    if (user.isProtected) item.append(make('span', 'protected-badge', '🔒 حساب محمي'));
    list.append(item);
  }
  section.append(list);
  return section;
}

function renderSearchHashtags(hashtags) {
  if (!hashtags.length) return null;
  const section = make('section', 'search-section');
  section.append(make('h3', 'search-section-title', 'الهاشتاقات'));
  const row = make('div', 'trending-tags');
  for (const item of hashtags) {
    const link = make('a', 'trending-tag', `#${item.tag} · ${item.count}`);
    link.href = `/tag/${encodeURIComponent(item.tag)}`;
    row.append(link);
  }
  section.append(row);
  return section;
}

async function loadSearchPage() {
  const input = document.querySelector('#headerSearchInput');
  if (input) input.value = searchQuery;
  setupDiscoveryShell('بحث', searchQuery ? `نتائج البحث عن «${searchQuery}»` : 'البحث');
  nextCursor = null;
  if (!searchQuery.trim()) {
    feed.replaceChildren(make('p', 'empty-state', 'اكتب كلمة في خانة البحث بالأعلى، أو وسمًا مثل #تقنية.'));
    return;
  }
  feed.replaceChildren(make('p', 'loading-state', 'جارٍ البحث...'));
  try {
    const response = await fetch(feedUrl(null), { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر تنفيذ البحث.');
    nextCursor = data.nextCursor || null;
    feed.replaceChildren();
    const usersSection = renderSearchUsers(data.users || []);
    if (usersSection) feed.append(usersSection);
    const hashtagsSection = renderSearchHashtags(data.hashtags || []);
    if (hashtagsSection) feed.append(hashtagsSection);
    const communitiesSection = renderSearchCommunities(data.communities || []);
    if (communitiesSection) feed.append(communitiesSection);
    feed.append(make('h3', 'search-section-title', 'المنشورات'));
    if (!(data.posts || []).length) {
      feed.append(make('p', 'empty-state', 'لا منشورات مطابقة لبحثك.'));
    }
    for (const post of data.posts || []) feed.append(renderPost(post));
    appendLoadMoreButton();
  } catch (error) {
    feed.replaceChildren(make('p', 'empty-state', error.message || 'تعذر تنفيذ البحث.'));
  }
}

function notificationIcon(type) {
  return {
    like: '♥', reply: '↩', repost: '↻', quote: '❝', follow: '＋',
    follow_request: '؟', follow_approved: '✓', mention: '@', direct_message: '✉'
  }[type] || '🔔';
}

async function markNotificationRead(item, element) {
  try {
    const response = await fetch(`/api/notifications/${encodeURIComponent(item.id)}/read`, {
      method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json' }
    });
    const data = await response.json().catch(() => ({}));
    if (response.ok) {
      unreadNotificationCount = Number(data.unreadCount || 0);
      renderAccountActions();
    }
  } catch {
    // Navigation still proceeds; the badge refreshes on next load.
  }
  if (element) element.classList.remove('is-unread');
}

function renderNotification(item) {
  const card = make('article', `notification-item${item.readAt ? '' : ' is-unread'}`);
  const icon = make('span', 'notification-icon', notificationIcon(item.type));
  icon.setAttribute('aria-hidden', 'true');
  const copy = make('div', 'notification-copy');
  const link = make('a', 'notification-text', item.text);
  link.href = item.targetPath || '/notifications';
  link.addEventListener('click', (event) => {
    event.preventDefault();
    markNotificationRead(item, card).then(() => { location.href = link.href; });
  });
  copy.append(link);
  const date = new Date(item.createdAt);
  copy.append(make('time', 'notification-time',
    Number.isNaN(date.valueOf()) ? '' : new Intl.DateTimeFormat('ar', { dateStyle: 'medium', timeStyle: 'short' }).format(date)));
  card.append(icon, copy);
  if (!item.readAt) {
    const readButton = make('button', 'button button-small button-outline notification-read', 'تعليم كمقروء');
    readButton.type = 'button';
    readButton.addEventListener('click', async () => {
      readButton.disabled = true;
      await markNotificationRead(item, card);
      readButton.remove();
    });
    card.append(readButton);
  }
  card.addEventListener('click', (event) => {
    if (event.target.closest('a, button')) return;
    markNotificationRead(item, card).then(() => { location.href = item.targetPath || '/notifications'; });
  });
  return card;
}

async function loadNotificationsPage() {
  setupDiscoveryShell('إشعاراتك', 'الإشعارات');
  nextCursor = null;
  if (!currentUser) {
    feed.replaceChildren();
    const box = make('div', 'empty-state empty-cta');
    box.append(make('p', '', 'سجّل الدخول أولًا لعرض إشعاراتك.'));
    const login = make('a', 'button button-primary', 'تسجيل الدخول');
    login.href = '/login';
    const register = make('a', 'button button-outline', 'إنشاء حساب');
    register.href = '/register';
    box.append(login, register);
    feed.append(box);
    return;
  }
  feed.replaceChildren(make('p', 'loading-state', 'جارٍ تحميل الإشعارات...'));
  let cursor = null;
  const appendPage = async (first) => {
    const params = new URLSearchParams({ limit: String(PAGE_LIMIT) });
    if (cursor) params.set('cursor', cursor);
    const response = await fetch(`/api/notifications?${params}`, {
      headers: { Accept: 'application/json' }, credentials: 'same-origin'
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر تحميل الإشعارات.');
    unreadNotificationCount = Number(data.unreadCount || 0);
    renderAccountActions();
    if (first) {
      feed.replaceChildren();
      const toolbar = make('div', 'notifications-toolbar');
      const summary = make('p', 'notifications-summary',
        unreadNotificationCount ? `لديك ${unreadNotificationCount} إشعار غير مقروء` : 'لا إشعارات غير مقروءة');
      const readAll = make('button', 'button button-small button-outline', 'تعليم الكل كمقروء');
      readAll.type = 'button';
      readAll.disabled = unreadNotificationCount === 0;
      readAll.addEventListener('click', async () => {
        readAll.disabled = true;
        try {
          const readResponse = await fetch('/api/notifications/read-all', {
            method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json' }
          });
          const readData = await readResponse.json().catch(() => ({}));
          if (!readResponse.ok) throw new Error(readData.error || 'تعذر تعليم الإشعارات كمقروءة.');
          showToast('عُلّمت كل الإشعارات كمقروءة.', 'success');
          await loadNotificationsPage();
        } catch (error) {
          readAll.disabled = false;
          showToast(error.message || 'تعذر تعليم الإشعارات كمقروءة.', 'error');
        }
      });
      toolbar.append(summary, readAll);
      feed.append(toolbar);
      if (!(data.notifications || []).length) {
        feed.append(make('p', 'empty-state', 'لا إشعارات بعد. ستظهر هنا الإعجابات والردود والمتابعات والمنشنات.'));
      }
    }
    cursor = data.nextCursor || null;
    for (const item of data.notifications || []) feed.append(renderNotification(item));
    feed.querySelector('#loadMoreNotifications')?.remove();
    if (cursor) {
      const more = make('button', 'button button-secondary load-more', 'تحميل المزيد من الإشعارات');
      more.type = 'button';
      more.id = 'loadMoreNotifications';
      more.addEventListener('click', async () => {
        more.disabled = true;
        try { await appendPage(false); }
        catch (error) {
          more.disabled = false;
          showToast(error.message || 'تعذر تحميل المزيد من الإشعارات.', 'error');
        }
      });
      feed.append(more);
    }
  };
  try {
    await appendPage(true);
  } catch (error) {
    feed.replaceChildren(make('p', 'empty-state', error.message || 'تعذر تحميل الإشعارات.'));
  }
}

// --- Direct messages + communities pages ---

function makeCommunitySelect(className) {
  const select = make('select', className);
  select.setAttribute('aria-label', 'النشر في مجتمع');
  const general = make('option', '', 'المدونة العامة');
  general.value = '';
  select.append(general);
  for (const community of myCommunities) {
    if (community.viewerStatus !== 'approved') continue;
    const option = make('option', '',
      `${community.visibility === 'private' ? '🔒' : '👥'} ${community.name}`);
    option.value = community.slug;
    select.append(option);
  }
  if (communitySlug) select.value = communitySlug;
  return select;
}

async function loadMyCommunities() {
  if (!currentUser) { myCommunities = []; return; }
  try {
    const response = await fetch('/api/communities', {
      headers: { Accept: 'application/json' }, credentials: 'same-origin'
    });
    const data = await response.json().catch(() => ({}));
    if (response.ok) myCommunities = data.mine || [];
  } catch {
    myCommunities = [];
  }
  const select = document.querySelector('#communitySelect');
  if (select) {
    const current = select.value;
    select.replaceChildren();
    const general = make('option', '', 'المدونة العامة (صفحتي والرئيسية)');
    general.value = '';
    select.append(general);
    const available = [...myCommunities];
    if (currentCommunity?.viewerStatus === 'approved' && !available.some((item) => item.slug === currentCommunity.slug)) {
      available.push(currentCommunity);
    }
    for (const community of available) {
      if (community.viewerStatus !== 'approved') continue;
      const option = make('option', '',
        `${community.visibility === 'private' ? '🔒' : '👥'} ${community.name} (مجتمع)`);
      option.value = community.slug;
      select.append(option);
    }
    select.value = communitySlug || current || '';
    syncComposerPrivacy();
  }
}

function loginPromptBox(text) {
  const box = make('div', 'empty-state empty-cta');
  box.append(make('p', '', text));
  const login = make('a', 'button button-primary', 'تسجيل الدخول');
  login.href = '/login';
  const register = make('a', 'button button-outline', 'إنشاء حساب');
  register.href = '/register';
  box.append(login, register);
  return box;
}

function formatDateTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? ''
    : new Intl.DateTimeFormat('ar', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

async function loadMessagesPage() {
  setupDiscoveryShell('رسائلك الخاصة', 'الرسائل');
  nextCursor = null;
  if (!currentUser) {
    feed.replaceChildren(loginPromptBox('سجّل الدخول أولًا لعرض رسائلك الخاصة.'));
    return;
  }
  feed.replaceChildren(make('p', 'loading-state', 'جارٍ تحميل المحادثات...'));
  try {
    const response = await fetch('/api/messages', {
      headers: { Accept: 'application/json' }, credentials: 'same-origin'
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر تحميل المحادثات.');
    unreadMessageCount = Number(data.unreadCount || 0);
    renderAccountActions();
    feed.replaceChildren();
    feed.append(make('p', 'protected-note',
      'الرسائل الخاصة بينك وبين الطرف الآخر فقط، ولا تظهر في البحث أو الإشعارات بنصها. لبدء محادثة افتح صفحة المستخدم واضغط «رسالة خاصة».'));
    if (!(data.conversations || []).length) {
      feed.append(make('p', 'empty-state', 'لا محادثات بعد.'));
      return;
    }
    for (const conversation of data.conversations) {
      const card = make('article', `notification-item${conversation.unreadCount ? ' is-unread' : ''}`);
      const icon = make('span', 'notification-icon', '✉');
      icon.setAttribute('aria-hidden', 'true');
      const copy = make('div', 'notification-copy');
      const link = make('a', 'notification-text',
        `${conversation.user.displayName || conversation.user.username} (@${conversation.user.username})`
        + (conversation.isMuted ? ' · مكتوم' : '')
        + (conversation.isBlocked ? ' · محظور لديك' : ''));
      link.href = `/messages/${encodeURIComponent(conversation.user.username)}`;
      copy.append(link);
      const excerpt = conversation.lastMessage.mediaType
        ? (conversation.lastMessage.excerpt
          || (conversation.lastMessage.mediaType === 'video' ? '🎬 فيديو' : '🖼 صورة'))
        : conversation.lastMessage.excerpt;
      copy.append(make('span', 'notification-time',
        `${conversation.lastMessage.mine ? 'أنت: ' : ''}${excerpt} · ${formatDateTime(conversation.lastMessage.createdAt)}`));
      card.append(icon, copy);
      if (conversation.unreadCount) {
        const badge = make('span', 'notification-badge',
          conversation.unreadCount > 99 ? '99+' : String(conversation.unreadCount));
        badge.setAttribute('aria-label', `${conversation.unreadCount} رسالة غير مقروءة`);
        card.append(badge);
      }
      card.addEventListener('click', (event) => {
        if (event.target.closest('a, button')) return;
        location.href = link.href;
      });
      feed.append(card);
    }
  } catch (error) {
    feed.replaceChildren(make('p', 'empty-state', error.message || 'تعذر تحميل المحادثات.'));
  }
}

function renderDirectMessage(message) {
  const bubble = make('article', `dm-bubble${message.mine ? ' dm-bubble--mine' : ''}`);
  if (message.content) bubble.append(make('p', 'dm-content', message.content));
  if (message.mediaType === 'image' && message.mediaUrl) {
    const image = document.createElement('img');
    image.className = 'post-image dm-media';
    image.src = message.mediaDisplayUrl || message.mediaUrl;
    image.alt = 'صورة في رسالة خاصة';
    image.loading = 'lazy';
    bubble.append(image);
  }
  if (message.mediaType === 'video' && message.mediaUrl) {
    const video = document.createElement('video');
    video.className = 'post-video dm-media';
    video.src = message.mediaDisplayUrl || message.mediaUrl;
    if (message.mediaPosterUrl) video.poster = message.mediaPosterUrl;
    video.controls = true;
    video.preload = 'metadata';
    bubble.append(video);
  }
  const meta = make('div', 'dm-meta');
  meta.append(make('time', '', formatDateTime(message.createdAt)
    + (message.mine ? (message.readAt ? ' · قُرئت' : ' · أُرسلت') : '')));
  if (message.mine) {
    const deleteButton = make('button', 'delete-post-button', 'حذف');
    deleteButton.type = 'button';
    deleteButton.addEventListener('click', async () => {
      if (!window.confirm('حذف هذه الرسالة نهائيًا من المحادثة لدى الطرفين؟')) return;
      deleteButton.disabled = true;
      try {
        const response = await fetch(`/api/messages/by-id/${encodeURIComponent(message.id)}`, {
          method: 'DELETE', credentials: 'same-origin', headers: { Accept: 'application/json' }
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || 'تعذر حذف الرسالة.');
        bubble.remove();
        showToast('حُذفت الرسالة.', 'success');
      } catch (error) {
        deleteButton.disabled = false;
        showToast(error.message || 'تعذر حذف الرسالة.', 'error');
      }
    });
    meta.append(deleteButton);
  }
  bubble.append(meta);
  return bubble;
}

async function loadConversationPage() {
  setupDiscoveryShell('رسالة خاصة', `محادثة @${conversationUsername}`);
  nextCursor = null;
  if (!currentUser) {
    feed.replaceChildren(loginPromptBox('سجّل الدخول أولًا لعرض هذه المحادثة.'));
    return;
  }
  feed.replaceChildren(make('p', 'loading-state', 'جارٍ تحميل المحادثة...'));
  try {
    const response = await fetch(`/api/messages/${encodeURIComponent(conversationUsername)}?limit=30`, {
      headers: { Accept: 'application/json' }, credentials: 'same-origin'
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر تحميل المحادثة.');
    unreadMessageCount = Number(data.unreadCount || 0);
    // Opening a conversation still marks its incoming messages and notices
    // as read, but only through an explicit same-origin state-changing POST.
    try {
      const readResponse = await fetch(`/api/messages/${encodeURIComponent(conversationUsername)}/read`, {
        method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json' }
      });
      if (readResponse.ok) {
        const read = await readResponse.json();
        unreadMessageCount = Number(read.unreadCount || 0);
        unreadNotificationCount = Number(read.unreadNotificationCount || 0);
      }
    } catch {
      // A failed read receipt does not prevent the conversation rendering.
    }
    renderAccountActions();
    setupDiscoveryShell('رسالة خاصة',
      `${data.user.displayName || data.user.username} (@${data.user.username})`);
    feed.replaceChildren();
    const back = make('a', 'button button-small button-outline', '→ كل المحادثات');
    back.href = '/messages';
    const profile = make('a', 'button button-small button-outline', 'صفحة المستخدم');
    profile.href = `/u/${encodeURIComponent(data.user.username)}`;
    const toolbar = make('div', 'notifications-toolbar');
    toolbar.append(back, profile);
    feed.append(toolbar);
    const list = make('div', 'dm-list');
    if (data.nextBeforeId) {
      const more = make('button', 'button button-secondary load-more', 'تحميل رسائل أقدم');
      more.type = 'button';
      let beforeId = data.nextBeforeId;
      more.addEventListener('click', async () => {
        more.disabled = true;
        try {
          const olderResponse = await fetch(
            `/api/messages/${encodeURIComponent(conversationUsername)}?limit=30&before=${encodeURIComponent(beforeId)}`,
            { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
          const older = await olderResponse.json().catch(() => ({}));
          if (!olderResponse.ok) throw new Error(older.error || 'تعذر تحميل الرسائل الأقدم.');
          const fragment = document.createDocumentFragment();
          for (const message of older.messages || []) fragment.append(renderDirectMessage(message));
          list.insertBefore(fragment, more.nextSibling);
          beforeId = older.nextBeforeId;
          if (!beforeId) more.remove();
          else more.disabled = false;
        } catch (error) {
          more.disabled = false;
          showToast(error.message || 'تعذر تحميل الرسائل الأقدم.', 'error');
        }
      });
      list.append(more);
    }
    if (!(data.messages || []).length) {
      list.append(make('p', 'empty-state', 'لا رسائل بعد. اكتب أول رسالة بالأسفل.'));
    }
    for (const message of data.messages || []) list.append(renderDirectMessage(message));
    feed.append(list);

    if (!data.canSend) {
      const reasons = {
        blocked_by_sender: 'أنت حاظر هذا الحساب، فلا يمكنك مراسلته. ألغِ الحظر من صفحته أولًا.',
        protected: 'هذا حساب محمي، ولا يستقبل الرسائل إلا من متابعيه المعتمدين أو من يتابعهم.',
        recipient_banned: 'هذا الحساب غير متاح للمراسلة.',
        self: 'لا يمكنك مراسلة نفسك.'
      };
      feed.append(make('p', 'protected-note',
        reasons[data.sendBlockReason] || 'لا يمكنك إرسال رسائل إلى هذا الحساب حاليًا.'));
      return;
    }
    const formEl = make('form', 'reply-form dm-form');
    const textarea = make('textarea', 'reply-content');
    textarea.maxLength = 10000;
    textarea.placeholder = 'اكتب رسالتك الخاصة... (حتى 10000 حرف)';
    textarea.setAttribute('aria-label', 'نص الرسالة');
    const fileInput = make('input', 'reply-file');
    fileInput.type = 'file';
    fileInput.accept = 'image/jpeg,image/png,image/webp,image/gif,video/mp4,video/webm';
    fileInput.setAttribute('aria-label', 'إرفاق صورة أو فيديو');
    const mediaHint = mediaPrivacyHint(fileInput, 'dm-media-privacy');
    const message = make('p', 'form-message', '');
    message.setAttribute('role', 'status');
    message.setAttribute('aria-live', 'polite');
    const submit = make('button', 'button button-primary', 'إرسال');
    submit.type = 'submit';
    formEl.addEventListener('submit', async (event) => {
      event.preventDefault();
      const content = textarea.value.trim();
      const file = fileInput.files[0];
      const fail = (text) => {
        message.textContent = text;
        message.className = 'form-message error';
        showToast(text, 'error');
      };
      if (!content && !file) return fail('اكتب رسالة أو أرفق صورة أو فيديو أولًا.');
      if (file && file.size > MAX_MEDIA_BYTES) return fail('حجم الملف يتجاوز الحد الأقصى وهو 25 ميغابايت.');
      if (!confirmRestrictedMedia(Boolean(file), true)) return;
      submit.disabled = true;
      submit.textContent = 'جارٍ الإرسال...';
      message.textContent = '';
      try {
        let body = { content };
        if (file) {
          const mediaType = VIDEO_TYPES.has(file.type) ? 'video' : 'image';
          const uploaded = await uploadMediaToCloudinary(file, mediaType);
          body = { ...body, mediaType, mediaUrl: uploaded.mediaUrl, mediaPublicId: uploaded.mediaPublicId };
        }
        const sendResponse = await fetch(`/api/messages/${encodeURIComponent(conversationUsername)}`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(body)
        });
        const result = await sendResponse.json().catch(() => ({}));
        if (!sendResponse.ok) throw new Error(result.error || 'تعذر إرسال الرسالة.');
        list.querySelector('.empty-state')?.remove();
        list.append(renderDirectMessage(result.message));
        formEl.reset();
        showToast('أُرسلت الرسالة.', 'success');
      } catch (error) {
        fail(error.message || 'حدث خطأ أثناء الإرسال.');
      } finally {
        submit.disabled = false;
        submit.textContent = 'إرسال';
      }
    });
    formEl.append(textarea, fileInput, mediaHint, submit, message);
    feed.append(formEl);
  } catch (error) {
    feed.replaceChildren(make('p', 'empty-state', error.message || 'تعذر تحميل المحادثة.'));
  }
}

function renderCommunityCard(community) {
  const card = make('article', 'notification-item community-card');
  const icon = make('span', 'notification-icon', community.visibility === 'private' ? '🔒' : '👥');
  icon.setAttribute('aria-hidden', 'true');
  const copy = make('div', 'notification-copy');
  const link = make('a', 'notification-text', community.name);
  link.href = `/c/${encodeURIComponent(community.slug)}`;
  copy.append(link);
  const statusLabels = {
    approved: community.viewerRole === 'owner' ? 'أنت المالك'
      : community.viewerRole === 'moderator' ? 'أنت مشرف' : 'أنت عضو',
    pending: 'طلبك قيد المراجعة',
    invited: 'لديك دعوة للانضمام'
  };
  copy.append(make('span', 'notification-time',
    `@${community.slug} · ${community.visibility === 'private' ? 'مجتمع خاص' : 'مجتمع عام'}`
    + (community.memberCount != null ? ` · ${community.memberCount} عضو` : '')
    + (community.isHidden ? ' · مخفي إداريًا' : '')
    + (statusLabels[community.viewerStatus] ? ` · ${statusLabels[community.viewerStatus]}` : '')
    + (community.description ? ` — ${community.description}` : '')));
  card.append(icon, copy);
  card.addEventListener('click', (event) => {
    if (event.target.closest('a, button')) return;
    location.href = link.href;
  });
  return card;
}

function renderSearchCommunities(communities) {
  if (!communities.length) return null;
  const section = make('section', 'search-section');
  section.append(make('h3', 'search-section-title', 'المجتمعات'));
  for (const community of communities) section.append(renderCommunityCard(community));
  return section;
}

async function loadCommunitiesPage() {
  setupDiscoveryShell('اكتشف وانضم', 'المجتمعات');
  nextCursor = null;
  feed.replaceChildren(make('p', 'loading-state', 'جارٍ تحميل المجتمعات...'));
  try {
    const response = await fetch('/api/communities', {
      headers: { Accept: 'application/json' }, credentials: 'same-origin'
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر تحميل المجتمعات.');
    myCommunities = data.mine || myCommunities;
    feed.replaceChildren();
    if (currentUser) {
      const formEl = make('form', 'reply-form community-create-form');
      formEl.append(make('h3', 'reply-composer-title', 'أنشئ مجتمعًا جديدًا'));
      const name = make('input', 'option-input');
      name.placeholder = 'اسم المجتمع (حتى 60 حرفًا)';
      name.maxLength = 60;
      name.required = true;
      name.setAttribute('aria-label', 'اسم المجتمع');
      const slug = make('input', 'option-input');
      slug.placeholder = 'المعرّف بالإنجليزية مثل tech-talk (3 إلى 30 حرفًا)';
      slug.maxLength = 30;
      slug.required = true;
      slug.dir = 'ltr';
      slug.setAttribute('aria-label', 'معرّف المجتمع');
      const description = make('textarea', 'reply-content');
      description.placeholder = 'وصف المجتمع (اختياري، حتى 500 حرف)';
      description.maxLength = 500;
      description.setAttribute('aria-label', 'وصف المجتمع');
      const visibility = make('select', 'reply-type');
      visibility.setAttribute('aria-label', 'خصوصية المجتمع');
      for (const [value, label] of [
        ['public', 'عام: يراه الجميع وينضم إليه أي مسجّل'],
        ['private', 'خاص: لا يرى محتواه وأعضاءه إلا أعضاؤه، والانضمام بطلب وموافقة']
      ]) {
        const option = make('option', '', label);
        option.value = value;
        visibility.append(option);
      }
      const message = make('p', 'form-message', '');
      message.setAttribute('role', 'status');
      const submit = make('button', 'button button-primary', 'إنشاء المجتمع');
      submit.type = 'submit';
      formEl.addEventListener('submit', async (event) => {
        event.preventDefault();
        submit.disabled = true;
        submit.textContent = 'جارٍ الإنشاء...';
        try {
          const createResponse = await fetch('/api/communities', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
              name: name.value, slug: slug.value,
              description: description.value, visibility: visibility.value
            })
          });
          const result = await createResponse.json().catch(() => ({}));
          if (!createResponse.ok) throw new Error(result.error || 'تعذر إنشاء المجتمع.');
          showToast('أُنشئ المجتمع بنجاح.', 'success');
          location.href = `/c/${encodeURIComponent(result.community.slug)}`;
        } catch (error) {
          submit.disabled = false;
          submit.textContent = 'إنشاء المجتمع';
          message.textContent = error.message || 'تعذر إنشاء المجتمع.';
          message.className = 'form-message error';
          showToast(message.textContent, 'error');
        }
      });
      formEl.append(name, slug, description, visibility, submit, message);
      feed.append(formEl);
    } else {
      feed.append(loginPromptBox('سجّل الدخول لإنشاء مجتمع أو الانضمام إلى مجتمع. المجتمعات العامة ظاهرة للزوّار بالأسفل.'));
    }
    if ((data.mine || []).length) {
      feed.append(make('h3', 'search-section-title', 'مجتمعاتي وطلباتي ودعواتي'));
      for (const community of data.mine) feed.append(renderCommunityCard(community));
    }
    feed.append(make('h3', 'search-section-title', 'المجتمعات العامة'));
    if (!(data.communities || []).length) {
      feed.append(make('p', 'empty-state', 'لا مجتمعات عامة بعد.'));
    }
    for (const community of data.communities || []) feed.append(renderCommunityCard(community));
  } catch (error) {
    feed.replaceChildren(make('p', 'empty-state', error.message || 'تعذر تحميل المجتمعات.'));
  }
}

async function communityAction(path, { method = 'POST', body, confirmText, successText } = {}) {
  if (confirmText && !window.confirm(confirmText)) return false;
  try {
    const response = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر تنفيذ الإجراء.');
    if (successText) showToast(successText, 'success');
    return data;
  } catch (error) {
    showToast(error.message || 'تعذر تنفيذ الإجراء.', 'error');
    return false;
  }
}

async function loadCommunityPage() {
  setupDiscoveryShell('مجتمع', `@${communitySlug}`);
  nextCursor = null;
  feed.replaceChildren(make('p', 'loading-state', 'جارٍ تحميل المجتمع...'));
  try {
    const response = await fetch(feedUrl(null), {
      headers: { Accept: 'application/json' }, credentials: 'same-origin'
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'المجتمع غير موجود.');
    const firstCommunityLoad = !currentCommunity;
    currentCommunity = data.community;
    const community = data.community;
    const select = document.querySelector('#communitySelect');
    if (select && community.viewerStatus === 'approved') {
      // A missing/failed list response must never silently route a private
      // community's first publication to the public blog.
      if (![...select.options].some((option) => option.value === community.slug)) {
        const option = make('option', '', `${community.visibility === 'private' ? '🔒' : '👥'} ${community.name} (مجتمع)`);
        option.value = community.slug;
        select.append(option);
      }
      if (firstCommunityLoad) select.value = community.slug;
    }
    syncComposerPrivacy();
    setupDiscoveryShell(
      community.visibility === 'private' ? 'مجتمع خاص 🔒' : 'مجتمع عام 👥',
      community.name);
    feed.replaceChildren();
    const head = make('section', 'community-head');
    head.append(make('p', 'protected-note',
      `@${community.slug} · ${community.visibility === 'private' ? 'خاص' : 'عام'}`
      + (community.memberCount != null ? ` · ${community.memberCount} عضو` : '')
      + (community.postCount != null ? ` · ${community.postCount} منشور` : '')
      + (community.owner ? ` · المالك ${community.owner.displayName} (@${community.owner.username})` : '')));
    if (community.description) head.append(make('p', 'profile-bio', community.description));
    const actions = make('div', 'community-actions');
    const reload = async () => { await loadMyCommunities(); await loadCommunityPage(); syncPublisherVisibility(); };
    if (!currentUser) {
      const login = make('a', 'button button-small button-primary', 'سجّل الدخول للانضمام');
      login.href = '/login';
      actions.append(login);
    } else if (community.viewerStatus === 'approved') {
      const roleLabels = { owner: 'أنت المالك', moderator: 'أنت مشرف', member: 'أنت عضو' };
      actions.append(make('span', 'protected-badge', roleLabels[community.viewerRole] || 'أنت عضو'));
      if (community.viewerRole !== 'owner') {
        const leave = make('button', 'button button-small button-outline', 'مغادرة المجتمع');
        leave.type = 'button';
        leave.addEventListener('click', async () => {
          if (await communityAction(`/api/communities/${encodeURIComponent(community.slug)}/leave`,
            { confirmText: 'مغادرة هذا المجتمع؟', successText: 'غادرت المجتمع.' })) await reload();
        });
        actions.append(leave);
      } else {
        const del = make('button', 'button button-small button-outline', 'حذف المجتمع');
        del.type = 'button';
        del.addEventListener('click', async () => {
          const result = await communityAction(`/api/communities/${encodeURIComponent(community.slug)}`,
            { method: 'DELETE', confirmText: 'حذف المجتمع وكل منشوراته نهائيًا؟ لا يمكن التراجع.', successText: 'حُذف المجتمع.' });
          if (result) location.href = '/communities';
        });
        actions.append(del);
      }
    } else if (community.viewerStatus === 'pending') {
      actions.append(make('span', 'protected-badge', 'طلب انضمامك قيد المراجعة'));
      const cancel = make('button', 'button button-small button-outline', 'إلغاء الطلب');
      cancel.type = 'button';
      cancel.addEventListener('click', async () => {
        if (await communityAction(`/api/communities/${encodeURIComponent(community.slug)}/leave`,
          { successText: 'أُلغي طلب الانضمام.' })) await reload();
      });
      actions.append(cancel);
    } else {
      const join = make('button', 'button button-small button-primary',
        community.viewerStatus === 'invited' ? 'قبول الدعوة والانضمام'
          : community.visibility === 'private' ? 'طلب الانضمام' : 'الانضمام إلى المجتمع');
      join.type = 'button';
      join.addEventListener('click', async () => {
        const result = await communityAction(`/api/communities/${encodeURIComponent(community.slug)}/join`,
          { body: {}, successText: community.visibility === 'private' && community.viewerStatus !== 'invited'
            ? 'أُرسل طلب الانضمام.' : 'انضممت إلى المجتمع.' });
        if (result) await reload();
      });
      actions.append(join);
      if (community.viewerStatus === 'invited') {
        const decline = make('button', 'button button-small button-outline', 'رفض الدعوة');
        decline.type = 'button';
        decline.addEventListener('click', async () => {
          if (await communityAction(`/api/communities/${encodeURIComponent(community.slug)}/leave`,
            { successText: 'رُفضت الدعوة.' })) await reload();
        });
        actions.append(decline);
      }
    }
    head.append(actions);
    if (!data.canViewContent) {
      head.append(make('p', 'protected-note',
        'هذا مجتمع خاص: منشوراته وأعضاؤه متاحون لأعضائه المعتمدين فقط. اطلب الانضمام ليراجع المالك أو المشرفون طلبك.'));
    }
    feed.append(head);

    const isModerator = community.viewerStatus === 'approved'
      && ['owner', 'moderator'].includes(community.viewerRole);
    if (isModerator) {
      const panel = make('section', 'community-panel');
      panel.append(make('h3', 'search-section-title', 'إدارة المجتمع'));
      const inviteForm = make('form', 'community-invite-form');
      const inviteInput = make('input', 'option-input');
      inviteInput.placeholder = 'اسم مستخدم لدعوته';
      inviteInput.setAttribute('aria-label', 'اسم مستخدم للدعوة');
      const inviteButton = make('button', 'button button-small button-outline', 'دعوة');
      inviteButton.type = 'submit';
      inviteForm.append(inviteInput, inviteButton);
      inviteForm.addEventListener('submit', async (event) => {
        event.preventDefault();
        const result = await communityAction(`/api/communities/${encodeURIComponent(community.slug)}/invite`,
          { body: { username: inviteInput.value }, successText: 'أُرسلت الدعوة.' });
        if (result) inviteInput.value = '';
      });
      panel.append(inviteForm);
      if ((data.requests || []).length) {
        panel.append(make('h4', 'search-section-title', 'طلبات الانضمام'));
        for (const request of data.requests) {
          const row = make('div', 'community-member-row');
          const link = make('a', 'follow-list-link',
            `${request.user.displayName || request.user.username} (@${request.user.username})`);
          link.href = `/u/${encodeURIComponent(request.user.username)}`;
          row.append(link);
          for (const [action, label] of [['approve', 'موافقة'], ['reject', 'رفض']]) {
            const button = make('button', 'button button-small button-outline', label);
            button.type = 'button';
            button.addEventListener('click', async () => {
              if (await communityAction(
                `/api/communities/${encodeURIComponent(community.slug)}/requests/${encodeURIComponent(request.user.id)}/${action}`,
                { body: {}, successText: action === 'approve' ? 'قُبل العضو.' : 'رُفض الطلب.' })) await reload();
            });
            row.append(button);
          }
          panel.append(row);
        }
      }
      if ((data.bannedMembers || []).length) {
        panel.append(make('h4', 'search-section-title', 'المحظورون من المجتمع'));
        for (const banned of data.bannedMembers) {
          const row = make('div', 'community-member-row');
          row.append(make('span', '', `${banned.user.displayName || banned.user.username} (@${banned.user.username})`));
          const unban = make('button', 'button button-small button-outline', 'إلغاء الحظر');
          unban.type = 'button';
          unban.addEventListener('click', async () => {
            if (await communityAction(
              `/api/communities/${encodeURIComponent(community.slug)}/members/${encodeURIComponent(banned.user.id)}/unban`,
              { body: {}, successText: 'أُلغي حظر العضو من المجتمع.' })) await reload();
          });
          row.append(unban);
          panel.append(row);
        }
      }
      feed.append(panel);
    }

    if (data.canViewContent && (data.members || []).length) {
      const membersSection = make('section', 'community-panel');
      membersSection.append(make('h3', 'search-section-title', `الأعضاء (${data.members.length})`));
      for (const member of data.members) {
        const row = make('div', 'community-member-row');
        const link = make('a', 'follow-list-link',
          `${member.user.displayName || member.user.username} (@${member.user.username}) · ${member.roleLabel}`);
        link.href = `/u/${encodeURIComponent(member.user.username)}`;
        row.append(link);
        const isSelf = currentUser && String(member.user.id) === String(currentUser.id);
        if (!isSelf && community.viewerRole === 'owner' && member.role !== 'owner') {
          const roleButton = make('button', 'button button-small button-outline',
            member.role === 'moderator' ? 'إلغاء الإشراف' : 'تعيين مشرفًا');
          roleButton.type = 'button';
          roleButton.addEventListener('click', async () => {
            if (await communityAction(
              `/api/communities/${encodeURIComponent(community.slug)}/members/${encodeURIComponent(member.user.id)}/role`,
              { body: { role: member.role === 'moderator' ? 'member' : 'moderator' },
                successText: 'حُدّث دور العضو.' })) await reload();
          });
          const transferButton = make('button', 'button button-small button-outline', 'نقل الملكية');
          transferButton.type = 'button';
          transferButton.addEventListener('click', async () => {
            if (await communityAction(`/api/communities/${encodeURIComponent(community.slug)}/transfer`,
              { body: { userId: member.user.id },
                confirmText: `نقل ملكية المجتمع إلى @${member.user.username}؟ ستصبح مشرفًا.`,
                successText: 'نُقلت الملكية.' })) await reload();
          });
          row.append(roleButton, transferButton);
        }
        const canModerate = !isSelf && isModerator && member.role !== 'owner'
          && (community.viewerRole === 'owner' || member.role === 'member');
        if (canModerate) {
          for (const [action, label, confirmText] of [
            ['remove', 'إزالة', 'إزالة هذا العضو من المجتمع؟'],
            ['ban', 'حظر من المجتمع', 'حظر هذا العضو من المجتمع؟ لن يستطيع الانضمام أو النشر فيه.']
          ]) {
            const button = make('button', 'button button-small button-outline', label);
            button.type = 'button';
            button.addEventListener('click', async () => {
              if (await communityAction(
                `/api/communities/${encodeURIComponent(community.slug)}/members/${encodeURIComponent(member.user.id)}/${action}`,
                { body: {}, confirmText, successText: 'تم تنفيذ الإجراء.' })) await reload();
            });
            row.append(button);
          }
        }
        membersSection.append(row);
      }
      feed.append(membersSection);
    }

    if (data.canViewContent) {
      feed.append(make('h3', 'search-section-title', 'منشورات المجتمع'));
      nextCursor = data.nextCursor || null;
      if (!(data.posts || []).length) {
        feed.append(make('p', 'empty-state',
          community.viewerStatus === 'approved'
            ? 'لا منشورات في هذا المجتمع بعد. انشر أول منشور من نموذج النشر واختر هذا المجتمع.'
            : 'لا منشورات في هذا المجتمع بعد.'));
      }
      for (const post of data.posts || []) feed.append(renderPost(post));
      appendLoadMoreButton();
    }
    syncPublisherVisibility();
  } catch (error) {
    feed.replaceChildren(make('p', 'empty-state', error.message || 'تعذر تحميل المجتمع.'));
  }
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
  const firstImage = postMediaItems(post).find((item) => item.type === 'image');
  if (firstImage) {
    setMeta('meta[property="og:image"]', 'content', firstImage.url);
    setMeta('meta[name="twitter:image"]', 'content', firstImage.url);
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
  if (post.parent.content) {
    const parentContent = make('p', 'parent-context-content');
    parentContent.append(renderRichText(post.parent.content, post.parent));
    box.append(parentContent);
  }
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
  if (!post.canViewerReply) {
    section.append(make('p', 'reply-login-prompt',
      `صاحب المنشور حدّد الردود لـ«${post.replyPolicyLabel || 'لا أحد'}» فقط، فلا يمكنك الرد على هذا المنشور.`));
    return section;
  }
  const formEl = make('form', 'reply-form');
  const typeSelect = make('select', 'reply-type');
  typeSelect.setAttribute('aria-label', 'نوع الرد');
  for (const [value, label] of [['text', 'رد نصي'], ['image', 'صور وفيديوهات (حتى 8)']]) {
    const option = make('option', '', label);
    option.value = value;
    typeSelect.append(option);
  }
  const textarea = make('textarea', 'reply-content');
  textarea.id = 'replyContent';
  textarea.maxLength = MAX_CONTENT_LENGTH;
  textarea.placeholder = 'اكتب ردك هنا...';
  textarea.setAttribute('aria-label', 'نص الرد');
  const replyPicker = createMediaPicker({
    onError: (text) => { message.textContent = text; message.className = 'form-message error'; showToast(text, 'error'); }
  });
  replyPicker.element.hidden = true;
  const replyMediaHint = mediaPrivacyHint(replyPicker.element.querySelector('input[type="file"]'), 'reply-media-privacy');
  replyMediaHint.hidden = true;
  const policySelect = makeReplyPolicySelect('reply-reply-policy');
  const message = make('p', 'form-message', '');
  message.setAttribute('role', 'status');
  message.setAttribute('aria-live', 'polite');
  const submit = make('button', 'button button-primary', 'نشر الرد');
  submit.type = 'submit';
  const syncReplyForm = () => {
    const isMedia = typeSelect.value === 'image';
    replyPicker.element.hidden = !isMedia;
    replyMediaHint.hidden = !isMedia;
    textarea.placeholder = isMedia ? 'أضف وصفًا اختياريًا لردك...' : 'اكتب ردك هنا...';
  };
  typeSelect.addEventListener('change', syncReplyForm);
  syncReplyForm();
  formEl.addEventListener('submit', async (event) => {
    event.preventDefault();
    const content = textarea.value.trim();
    const fail = (text) => { message.textContent = text; message.className = 'form-message error'; showToast(text, 'error'); };
    const hasMedia = typeSelect.value === 'image' && replyPicker.count > 0;
    if (!hasMedia && !content) return fail('اكتب نص الرد أولًا.');
    if (content.length > MAX_CONTENT_LENGTH) return fail('النص أطول من الحد المسموح.');
    if (typeSelect.value === 'image' && !replyPicker.count) return fail('اختر ملفًا واحدًا على الأقل قبل نشر الرد.');
    // Replies inherit their parent's community and may have protected ancestors.
    if (!confirmRestrictedMedia(hasMedia, true)) return;
    submit.disabled = true;
    submit.textContent = 'جارٍ نشر الرد...';
    message.textContent = '';
    try {
      let body = { type: hasMedia ? replyPicker.firstType : 'text', content, replyPolicy: policySelect.value };
      if (hasMedia) {
        const media = await replyPicker.uploadAll((done, total) => {
          submit.textContent = `جارٍ رفع الوسائط ${done}/${total}…`;
          message.textContent = `رُفع ${done} من ${total} ملفات…`;
          message.className = 'form-message';
        });
        body = { ...body, media };
        submit.textContent = 'جارٍ نشر الرد...';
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
  formEl.append(typeSelect, textarea, replyPicker.element, replyMediaHint, policySelect, submit, message);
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
  if (tagName) return loadTagPage();
  if (isSearchPage) return loadSearchPage();
  if (isNotificationsPage) return loadNotificationsPage();
  if (isMessagesPage) return loadMessagesPage();
  if (conversationUsername) return loadConversationPage();
  if (isCommunitiesPage) return loadCommunitiesPage();
  if (communitySlug) return loadCommunityPage();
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
        const emptyText = data.isBlocked
          ? 'حظرت هذا الحساب، فلا تظهر منشوراته لك. يمكنك إلغاء الحظر من الأعلى.'
          : data.canViewContent === false
            ? '🔒 هذا حساب محمي، فلا تظهر منشوراته إلا للمتابعين المعتمدين.'
          : isProfileOwner
            ? 'لا توجد منشورات في صفحتك بعد. اكتب أول منشور لك.'
            : 'لا توجد منشورات في هذه الصفحة بعد.';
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
  const replyPolicy = document.querySelector('#replyPolicy')?.value || 'everyone';
  const selectedCommunity = document.querySelector('#communitySelect')?.value || '';
  const isMediaType = type === 'image' || type === 'video';
  if (isMediaType && !mainMediaPicker.count) return showMessage('اختر ملفًا واحدًا على الأقل قبل النشر.', true);
  if (!confirmRestrictedMedia(isMediaType, privacyScopeForDestination(selectedCommunity).restricted)) return;

  submitButton.disabled = true; submitButton.textContent = 'جارٍ النشر...'; formMessage.textContent = '';
  try {
    let response;
    if (isMediaType) {
      const media = await mainMediaPicker.uploadAll((done, total) => {
        submitButton.textContent = `جارٍ رفع الوسائط ${done}/${total}…`;
        formMessage.textContent = `رُفع ${done} من ${total} ملفات…`;
        formMessage.className = 'form-message';
      });
      submitButton.textContent = 'جارٍ النشر...';
      response = await fetch('/api/posts', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: mainMediaPicker.firstType, content, replyPolicy, communitySlug: selectedCommunity || undefined, media })
      });
    } else {
      response = await fetch('/api/posts', {method:'POST', credentials:'same-origin', headers:{'Content-Type':'application/json'}, body:JSON.stringify({type, content, options, replyPolicy, communitySlug: selectedCommunity || undefined})});
    }
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'تعذر نشر المشاركة.');
    form.reset(); optionsHost.replaceChildren(); mainMediaPicker.clear(); syncComposer();
    const communitySelectEl = document.querySelector('#communitySelect');
    if (communitySelectEl) communitySelectEl.value = communitySlug || selectedCommunity || '';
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
  if (communitySlug) {
    return Boolean(currentUser && currentCommunity
      && currentCommunity.viewerStatus === 'approved');
  }
  if (singlePostId || isDiscoveryPage) return false;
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
    const notifications = make('a', 'button button-small button-outline notifications-link', '🔔 الإشعارات');
    notifications.href = '/notifications';
    if (unreadNotificationCount > 0) {
      const badge = make('span', 'notification-badge',
        unreadNotificationCount > 99 ? '99+' : String(unreadNotificationCount));
      badge.setAttribute('aria-label', `${unreadNotificationCount} إشعار غير مقروء`);
      notifications.append(badge);
    }
    const messages = make('a', 'button button-small button-outline notifications-link', '✉ الرسائل');
    messages.href = '/messages';
    if (unreadMessageCount > 0) {
      const badge = make('span', 'notification-badge',
        unreadMessageCount > 99 ? '99+' : String(unreadMessageCount));
      badge.setAttribute('aria-label', `${unreadMessageCount} رسالة غير مقروءة`);
      messages.append(badge);
    }
    const communities = make('a', 'button button-small button-outline', '👥 المجتمعات');
    communities.href = '/communities';
    const bookmarks = make('a', 'button button-small button-outline', 'المحفوظات');
    bookmarks.href = '/bookmarks';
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
    host.append(mine, notifications, messages, communities, bookmarks, settings, logout);
    return;
  }
  if (isAdmin) {
    const admin = make('a', 'button button-small button-outline', 'لوحة الإدارة');
    admin.href = '/admin';
    host.append(admin);
    return;
  }
  const communities = make('a', 'button button-small button-outline', '👥 المجتمعات');
  communities.href = '/communities';
  const login = make('a', 'button button-small button-outline', 'تسجيل الدخول');
  login.href = '/login';
  const register = make('a', 'button button-small button-primary', 'إنشاء حساب');
  register.href = '/register';
  host.append(communities, login, register);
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
    unreadNotificationCount = Number(data.unreadNotificationCount || 0);
    unreadMessageCount = Number(data.unreadMessageCount || 0);
  } catch {
    currentUser = null;
    isAdmin = false;
  }
  renderAccountActions();
  await loadMyCommunities();
  syncPublisherVisibility();
  loadTrending();
  await loadPosts();
  syncPublisherVisibility();
  if (canPublishHere() && location.hash === '#composer') {
    document.getElementById('composer')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

init();
