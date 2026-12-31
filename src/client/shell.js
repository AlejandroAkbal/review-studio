import { getStroke } from '/__review/vendor/perfect-freehand.mjs';

const BOOT = window.__REVIEW_STUDIO_BOOT__ || {
  slug: 'preview',
  title: 'Review',
  csrfToken: '',
  pages: [],
  viewports: [],
  checklist: [],
  allTargets: [],
  variants: [],
  previewOrigin: '',
  compareOrigin: '',
};

const titleEl = document.getElementById('target-title');
const targetSelectEl = document.getElementById('target-select');
const variantTabsEl = document.getElementById('variant-tabs');
const compareBtn = document.getElementById('compare-btn');
const sizeGroupEl = document.getElementById('size-group');
const pageSelectEl = document.getElementById('page-select');
const routeDisplayEl = document.getElementById('route-display');
const navBackBtn = document.getElementById('nav-back');
const navReloadBtn = document.getElementById('nav-reload');
const stageEl = document.getElementById('stage');

const checklistBtn = document.getElementById('checklist-btn');
const checklistBadge = document.getElementById('checklist-badge');
const checklistDrawer = document.getElementById('checklist-drawer');
const checklistClose = document.getElementById('checklist-close');
const checklistList = document.getElementById('checklist-list');

const panePrimary = document.getElementById('pane-primary');
const paneCompare = document.getElementById('pane-compare');
const framePrimary = document.getElementById('frame-primary');
const frameCompare = document.getElementById('frame-compare');
const primaryLabelEl = document.getElementById('pane-primary-label');
const compareLabelEl = document.getElementById('pane-compare-label');
const primaryDimsEl = document.getElementById('pane-primary-dims');
const compareDimsEl = document.getElementById('pane-compare-dims');
const primaryLoader = document.getElementById('pane-primary-loader');
const compareLoader = document.getElementById('pane-compare-loader');

const drawCanvas = document.getElementById('draw-canvas');
const drawCtx = drawCanvas.getContext('2d');
const drawToolsEl = document.getElementById('draw-tools');
const colorSwatchesEl = document.getElementById('color-swatches');
const btnUndo = document.getElementById('btn-undo');
const btnClear = document.getElementById('btn-clear');

const notePopover = document.getElementById('note-popover');
const noteInput = document.getElementById('note-input');
const noteCancel = document.getElementById('note-cancel');
const retryBar = document.getElementById('retry-bar');
const retryLabel = document.getElementById('retry-label');
const btnRetrySend = document.getElementById('btn-retry-send');
const btnDownloadBackup = document.getElementById('btn-download-backup');
const btnDiscardBackup = document.getElementById('btn-discard-backup');
const toastEl = document.getElementById('toast');

const btnStart = document.getElementById('btn-start');
const btnStartSilent = document.getElementById('btn-start-silent');
const recStatusEl = document.getElementById('rec-status');
const recTimeEl = document.getElementById('rec-time');
const recCountEl = document.getElementById('rec-count');
const recPausedBadgeEl = document.getElementById('rec-paused-badge');
const recModeBadgeEl = document.getElementById('rec-mode-badge');
const waveCanvas = document.getElementById('wave-canvas');
const waveCtx = waveCanvas.getContext('2d');
const btnPause = document.getElementById('btn-pause');
const btnPauseLabel = document.getElementById('btn-pause-label');
const iconPause = document.getElementById('icon-pause');
const iconResume = document.getElementById('icon-resume');
const btnNote = document.getElementById('btn-note');
const btnDraw = document.getElementById('btn-draw');
const btnStop = document.getElementById('btn-stop');
const btnCancel = document.getElementById('btn-cancel');

const VIEWPORT_ICONS = {
  phone: '<svg class="icon" viewBox="0 0 20 20" fill="none" aria-hidden="true"><rect x="5.75" y="2.25" width="8.5" height="15.5" rx="2" stroke="currentColor" stroke-width="1.6"/><path d="M9 15h2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  tablet: '<svg class="icon" viewBox="0 0 20 20" fill="none" aria-hidden="true"><rect x="3.75" y="2.75" width="12.5" height="14.5" rx="2" stroke="currentColor" stroke-width="1.6"/><path d="M9 14.75h2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  desktop: '<svg class="icon" viewBox="0 0 20 20" fill="none" aria-hidden="true"><rect x="2.25" y="3.25" width="15.5" height="10.75" rx="1.8" stroke="currentColor" stroke-width="1.6"/><path d="M7 16.75h6M10 14v2.75" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
};

function getBaselineVariant() {
  return (
    BOOT.variants.find((v) => v.baseline || v.id === 'live') ||
    BOOT.variants[BOOT.variants.length - 1] ||
    BOOT.variants[0]
  );
}

const viewports = Array.isArray(BOOT.viewports) && BOOT.viewports.length
  ? BOOT.viewports
  : [
      { id: 'phone', label: 'Phone', width: 393, icon: 'phone' },
      { id: 'tablet', label: 'Tablet', width: 768, icon: 'tablet' },
      { id: 'desktop', label: 'Desktop', width: 1280, icon: 'desktop' },
      { id: 'full', label: 'Full', width: 0 },
    ];

let activeVariantId = BOOT.variants[0]?.id || 'preview';
let compareVariantId = getBaselineVariant()?.id || BOOT.variants[0]?.id || 'preview';
let compareOn = false;
const initialRoute = sanitizeRoutePath(BOOT.variants[0]?.initialPath || '/');
let lastCompareRoute = initialRoute;
let viewportWidth = viewports[0]?.width ?? 393;
let currentRoute = initialRoute;
let currentScrollY = 0;

// Unified navigation history so Back moves both panes together in one click
const routeHistory = [initialRoute];
let routeIndex = 0;
let suppressHistoryPushUntil = 0;
const frameReady = { primary: false, compare: false };
const expectedReplace = { primary: null, compare: null };
const loadedVariant = { primary: null, compare: null };
const pendingBridgeNav = { primary: null, compare: null };
let bridgeNavSeq = 0;

// Checklist state
const checklistState = (BOOT.checklist || []).map((item) => ({
  id: item.id,
  label: item.label,
  state: 'open',
  note: '',
}));

// Recorder state
let recording = false;
let silentMode = false;
let paused = false;
let pausedAtMs = 0;
let pausedTotalMs = 0;
let drawMode = false;
let inkColor = '#ef4444';
let strokes = []; // [{ color, points: [[x,y,p], ...] }]
let activeStroke = null;
let startTimeMs = 0;
let timerInt = null;
let waveRaf = null;
let events = [];
let drawings = [];
let lastClickContext = null;
let pendingSubmission = null;
let startingSession = false;

// Audio hardware state
let mediaStream = null;
let audioCtx = null;
let analyser = null;
let freqData = null;
let mediaRecorder = null;
let mediaChunks = [];
let mediaExt = 'wav';
let fallbackProc = null;
let fallbackSource = null;
let fallbackPcm = [];
let fallbackRate = 48000;

let toastTimer = null;
function showToast(text, kind = '', ms = 5000) {
  toastEl.className = `toast ${kind}`.trim();
  toastEl.textContent = String(text || '');
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  if (ms > 0) {
    toastTimer = setTimeout(() => {
      toastEl.hidden = true;
    }, ms);
  }
}

function getVariant(id) {
  return BOOT.variants.find((v) => v.id === id) || BOOT.variants[0];
}

function elapsedSec() {
  if (!recording) return 0;
  const now = paused ? pausedAtMs : Date.now();
  return Math.max(0, (now - startTimeMs - pausedTotalMs) / 1000);
}

function currentWidth() {
  if (window.innerWidth <= 740) return window.innerWidth;
  return viewportWidth || Math.round(panePrimary.querySelector('.frame-shell').clientWidth);
}

function slotOrigin(slot) {
  if (slot === 'compare') return BOOT.compareOrigin || window.location.origin;
  return BOOT.previewOrigin || window.location.origin;
}

function isSandboxedVariant(v) {
  return Boolean(v && (v.kind === 'file' || v.kind === 'html' || v.kind === 'markdown'));
}

function isSlotSandboxed(slot) {
  const loaded = loadedVariant[slot];
  const selected = getVariant(slot === 'compare' ? compareVariantId : activeVariantId);
  return isSandboxedVariant(loaded || selected);
}

function framePostOrigin(slot) {
  return isSlotSandboxed(slot) ? '*' : slotOrigin(slot);
}

function sanitizeRoutePath(rawPath) {
  const raw = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || /^\/\\/.test(raw)) {
    return '/';
  }
  try {
    const sentinel = 'http://review-studio.invalid';
    const parsed = new URL(raw, sentinel);
    if (parsed.origin !== sentinel) return '/';
    const clean = parsed.pathname + parsed.search + parsed.hash;
    if (clean === '/__review' || clean.startsWith('/__review/')) return '/';
    return clean;
  } catch {
    return '/';
  }
}

function buildFrameUrl(variant, slot, routePath = '/') {
  const cleanRoute = sanitizeRoutePath(routePath);
  const baseOrigin = slotOrigin(slot);
  const sig = slot === 'compare' ? variant.compareSig : variant.primarySig;
  if (isSandboxedVariant(variant)) {
    const sigSeg = variant.kind === 'file' && sig ? `/~${encodeURIComponent(sig)}/` : variant.kind === 'file' ? '/' : '';
    const u = new URL(`/__review/render/${encodeURIComponent(BOOT.slug)}/${encodeURIComponent(variant.id)}${sigSeg}`, baseOrigin);
    u.searchParams.set('slot', slot);
    u.searchParams.set('__rev_target', `${BOOT.slug}:${variant.id}`);
    if (sig && !(variant.kind === 'file')) u.searchParams.set('__rev_sig', sig);
    return u.toString();
  }
  const expectedOrigin = new URL(baseOrigin).origin;
  const u = new URL(cleanRoute, expectedOrigin);
  if (u.origin !== expectedOrigin) {
    const fallback = new URL('/', expectedOrigin);
    fallback.searchParams.set('__rev_target', `${BOOT.slug}:${variant.id}`);
    if (sig) fallback.searchParams.set('__rev_sig', sig);
    return fallback.toString();
  }
  u.searchParams.set('__rev_target', `${BOOT.slug}:${variant.id}`);
  if (sig) u.searchParams.set('__rev_sig', sig);
  return u.toString();
}

function syncBackButton() {
  if (navBackBtn) navBackBtn.disabled = routeIndex <= 0;
}

function recordRouteInHistory(routePath) {
  if (!routePath || routePath.startsWith('/__review')) return;
  if (Date.now() < suppressHistoryPushUntil) return;
  if (routeHistory[routeIndex] === routePath) return;
  routeHistory.splice(routeIndex + 1);
  routeHistory.push(routePath);
  routeIndex = routeHistory.length - 1;
  syncBackButton();
}

function updateRouteDisplay(clean) {
  currentRoute = clean;
  routeDisplayEl.textContent = currentRoute;
  routeDisplayEl.title = currentRoute;
  if (pageSelectEl && !pageSelectEl.hidden) {
    let matched = Array.from(pageSelectEl.options).find((o) => o.value === clean);
    if (!matched) {
      let customOpt = pageSelectEl.querySelector('option[data-custom="1"]');
      if (!customOpt) {
        customOpt = document.createElement('option');
        customOpt.dataset.custom = '1';
        pageSelectEl.appendChild(customOpt);
      }
      customOpt.value = clean;
      customOpt.textContent = clean;
      matched = customOpt;
    }
    pageSelectEl.value = matched.value;
  }
}

function cancelPendingBridgeNav(slot) {
  const pending = pendingBridgeNav[slot];
  if (pending) {
    clearTimeout(pending.timer);
    pendingBridgeNav[slot] = null;
  }
}

function scheduleBridgeFallback(slot, onTimeout) {
  cancelPendingBridgeNav(slot);
  const requestId = `nav-${slot}-${++bridgeNavSeq}`;
  const timer = setTimeout(() => {
    if (pendingBridgeNav[slot]?.requestId !== requestId) return;
    pendingBridgeNav[slot] = null;
    onTimeout();
  }, 250);
  pendingBridgeNav[slot] = { requestId, timer };
  return requestId;
}

function loadFrame(slot, variantId, routePath = '/', { replace = false } = {}) {
  const v = getVariant(variantId);
  if (!v) return;
  cancelPendingBridgeNav(slot);
  const prev = loadedVariant[slot];
  const iframe = slot === 'compare' ? frameCompare : framePrimary;
  const labelEl = slot === 'compare' ? compareLabelEl : primaryLabelEl;
  const loader = slot === 'compare' ? compareLoader : primaryLoader;
  labelEl.textContent = v.label;
  loader.classList.add('loading');
  const nextUrl = buildFrameUrl(v, slot, routePath);
  const canReplaceViaBridge =
    replace &&
    frameReady[slot] &&
    iframe.contentWindow &&
    prev &&
    !isSandboxedVariant(prev) &&
    !isSandboxedVariant(v);
  loadedVariant[slot] = v;
  frameReady[slot] = false;
  if (canReplaceViaBridge) {
    expectedReplace[slot] = routePath;
    const requestId = scheduleBridgeFallback(slot, () => {
      iframe.src = nextUrl;
    });
    try {
      iframe.contentWindow.postMessage({ type: 'ob-review-nav-replace', url: nextUrl, requestId }, slotOrigin(slot));
      return;
    } catch (_) {
      cancelPendingBridgeNav(slot);
      expectedReplace[slot] = null;
    }
  }
  if (replace) expectedReplace[slot] = routePath;
  iframe.src = nextUrl;
}

function reloadFrame(slot, variantId) {
  const iframe = slot === 'compare' ? frameCompare : framePrimary;
  const loader = slot === 'compare' ? compareLoader : primaryLoader;
  if (frameReady[slot] && iframe.contentWindow) {
    loader.classList.add('loading');
    frameReady[slot] = false;
    const requestId = scheduleBridgeFallback(slot, () => {
      loadFrame(slot, variantId, currentRoute);
    });
    try {
      iframe.contentWindow.postMessage({ type: 'ob-review-reload', requestId }, framePostOrigin(slot));
      return;
    } catch (_) {
      cancelPendingBridgeNav(slot);
    }
  }
  loadFrame(slot, variantId, currentRoute);
}

function broadcastRecordingState() {
  const activeRec = recording && !paused;
  const activeDraw = drawMode && !paused;
  const msg = { type: 'ob-review-state', recording: activeRec, drawMode: activeDraw };
  try { framePrimary.contentWindow?.postMessage(msg, framePostOrigin('primary')); } catch (_) {}
  if (compareOn) {
    try { frameCompare.contentWindow?.postMessage(msg, framePostOrigin('compare')); } catch (_) {}
  }
}

function applyViewportWidth(w) {
  viewportWidth = w;
  const isFull = w === 0 && !compareOn;
  stageEl.classList.toggle('is-full', isFull);
  const px = isFull ? '' : `${w || 1280}px`;
  panePrimary.querySelector('.frame-shell').style.width = px;
  paneCompare.querySelector('.frame-shell').style.width = px;
  primaryDimsEl.textContent = isFull ? 'Full' : `${w || 1280}px`;
  compareDimsEl.textContent = isFull ? 'Full' : `${w || 1280}px`;
  sizeGroupEl.querySelectorAll('button').forEach((b) => {
    b.setAttribute('aria-pressed', Number(b.dataset.w) === w ? 'true' : 'false');
  });
}

function syncVariantTabs() {
  variantTabsEl.querySelectorAll('button').forEach((b) => {
    b.setAttribute('aria-selected', b.dataset.id === activeVariantId ? 'true' : 'false');
  });
}

function renderChecklist() {
  if (!checklistState.length) {
    checklistBtn.hidden = true;
    return;
  }
  checklistBtn.hidden = false;
  const doneCount = checklistState.filter((c) => c.state !== 'open').length;
  checklistBadge.textContent = `Checklist (${doneCount}/${checklistState.length})`;
  checklistList.innerHTML = '';

  for (const item of checklistState) {
    const li = document.createElement('li');
    li.className = 'checklist-item';

    const lbl = document.createElement('span');
    lbl.className = 'checklist-item-label';
    lbl.textContent = item.label;

    const actions = document.createElement('div');
    actions.className = 'checklist-actions';

    const passBtn = document.createElement('button');
    passBtn.type = 'button';
    passBtn.className = 'check-chip';
    passBtn.textContent = 'Pass';
    if (item.state === 'pass') passBtn.dataset.active = 'pass';
    passBtn.addEventListener('click', () => {
      item.state = item.state === 'pass' ? 'open' : 'pass';
      if (recording && !paused) logEvent({ kind: 'checklist', state: item.state, label: item.label });
      renderChecklist();
    });

    const flagBtn = document.createElement('button');
    flagBtn.type = 'button';
    flagBtn.className = 'check-chip';
    flagBtn.textContent = 'Flag';
    if (item.state === 'flag') flagBtn.dataset.active = 'flag';
    flagBtn.addEventListener('click', () => {
      item.state = item.state === 'flag' ? 'open' : 'flag';
      if (recording && !paused) logEvent({ kind: 'checklist', state: item.state, label: item.label });
      renderChecklist();
    });

    actions.append(passBtn, flagBtn);
    li.append(lbl, actions);
    checklistList.appendChild(li);
  }
}

function initHeader() {
  titleEl.textContent = BOOT.title;
  document.title = `${BOOT.title} — Review Studio`;

  if (Array.isArray(BOOT.allTargets) && BOOT.allTargets.length > 1) {
    targetSelectEl.innerHTML = '';
    for (const t of BOOT.allTargets) {
      const opt = document.createElement('option');
      opt.value = t.slug;
      opt.textContent = t.title;
      opt.selected = t.slug === BOOT.slug;
      targetSelectEl.appendChild(opt);
    }
    targetSelectEl.hidden = false;
    targetSelectEl.addEventListener('change', () => {
      window.location.href = `/__review/p/${encodeURIComponent(targetSelectEl.value)}`;
    });
  }

  variantTabsEl.innerHTML = '';
  for (const v of BOOT.variants) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.role = 'tab';
    btn.dataset.id = v.id;
    btn.textContent = v.label;
    btn.setAttribute('aria-selected', v.id === activeVariantId ? 'true' : 'false');
    btn.addEventListener('click', async () => {
      if (v.id === activeVariantId) return;
      if (recording && strokes.length) await captureAnnotatedSnapshot();
      const baseline = getBaselineVariant();
      if (compareOn && baseline && v.id === baseline.id) {
        compareOn = false;
        compareBtn.setAttribute('aria-pressed', 'false');
        paneCompare.hidden = true;
        applyViewportWidth(viewportWidth);
      }
      activeVariantId = v.id;
      syncVariantTabs();
      loadFrame('primary', activeVariantId, currentRoute || '/', { replace: true });
      if (recording && !paused) {
        logEvent({ kind: 'switch', detail: `Version: ${v.label}` });
      }
    });
    variantTabsEl.appendChild(btn);
  }

  if (BOOT.variants.length < 2) {
    compareBtn.disabled = true;
    compareBtn.title = 'Add a second version to compare side by side';
  }

  compareBtn.addEventListener('click', async () => {
    if (BOOT.variants.length < 2) return;
    if (recording && strokes.length) await captureAnnotatedSnapshot();
    compareOn = !compareOn;
    compareBtn.setAttribute('aria-pressed', compareOn ? 'true' : 'false');
    paneCompare.hidden = !compareOn;
    if (compareOn) {
      const baseline = getBaselineVariant();
      compareVariantId = baseline?.id || BOOT.variants[BOOT.variants.length - 1].id;
      if (activeVariantId === compareVariantId) {
        const alt = BOOT.variants.find((v) => v.id !== compareVariantId);
        if (alt) {
          activeVariantId = alt.id;
          syncVariantTabs();
          loadFrame('primary', activeVariantId, currentRoute || '/', { replace: true });
        }
      }
      if (viewportWidth === 0) applyViewportWidth(viewports[0]?.width || 393);
      else applyViewportWidth(viewportWidth);
      lastCompareRoute = currentRoute || '/';
      loadFrame('compare', compareVariantId, lastCompareRoute, { replace: frameReady.compare });
    } else {
      applyViewportWidth(viewportWidth);
    }
    if (recording && !paused) {
      logEvent({ kind: 'switch', detail: compareOn ? 'Side by side: on' : 'Side by side: off' });
    }
  });

  sizeGroupEl.innerHTML = '';
  viewports.forEach((vp, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.w = String(vp.width);
    btn.setAttribute('aria-pressed', vp.width === viewportWidth ? 'true' : 'false');
    btn.title = vp.width ? `${vp.label} (${vp.width}px) [${idx + 1}]` : `${vp.label} [${idx + 1}]`;
    if (vp.icon && VIEWPORT_ICONS[vp.icon]) {
      btn.insertAdjacentHTML('beforeend', VIEWPORT_ICONS[vp.icon]);
    }
    const span = document.createElement('span');
    span.textContent = vp.label;
    btn.appendChild(span);
    btn.addEventListener('click', async () => {
      const w = Number(btn.dataset.w);
      if (recording && strokes.length) await captureAnnotatedSnapshot();
      if (w === 0 && compareOn) {
        compareOn = false;
        compareBtn.setAttribute('aria-pressed', 'false');
        paneCompare.hidden = true;
      }
      applyViewportWidth(w);
      if (recording && !paused) {
        logEvent({ kind: 'switch', detail: `Viewport: ${vp.label}` });
      }
    });
    sizeGroupEl.appendChild(btn);
  });

  if (Array.isArray(BOOT.pages) && BOOT.pages.length > 0 && pageSelectEl) {
    pageSelectEl.innerHTML = '';
    for (const pg of BOOT.pages) {
      const opt = document.createElement('option');
      opt.value = pg.path;
      opt.textContent = `${pg.label} (${pg.path})`;
      pageSelectEl.appendChild(opt);
    }
    pageSelectEl.hidden = false;
    routeDisplayEl.hidden = true;
    pageSelectEl.addEventListener('change', async () => {
      const nextPath = sanitizeRoutePath(pageSelectEl.value || '/');
      if (recording && strokes.length) await captureAnnotatedSnapshot();
      updateRouteDisplay(nextPath);
      recordRouteInHistory(nextPath);
      if (!isSandboxedVariant(getVariant(activeVariantId))) {
        loadFrame('primary', activeVariantId, nextPath, { replace: true });
      }
      if (compareOn && !isSandboxedVariant(getVariant(compareVariantId))) {
        lastCompareRoute = nextPath;
        loadFrame('compare', compareVariantId, nextPath, { replace: true });
      }
      if (recording && !paused) {
        logEvent({ kind: 'switch', detail: `Page: ${nextPath}` });
      }
    });
  }

  syncBackButton();
  navBackBtn.addEventListener('click', async () => {
    if (routeIndex <= 0) return;
    if (recording && strokes.length) await captureAnnotatedSnapshot();
    routeIndex -= 1;
    const prevPath = routeHistory[routeIndex] || '/';
    syncBackButton();
    suppressHistoryPushUntil = Date.now() + 1200;
    updateRouteDisplay(prevPath);
    if (!isSandboxedVariant(getVariant(activeVariantId))) {
      loadFrame('primary', activeVariantId, prevPath, { replace: true });
    }
    if (compareOn && !isSandboxedVariant(getVariant(compareVariantId))) {
      lastCompareRoute = prevPath;
      loadFrame('compare', compareVariantId, prevPath, { replace: true });
    }
    if (recording && !paused) {
      logEvent({ kind: 'switch', detail: `Back to: ${prevPath}` });
    }
  });

  navReloadBtn.addEventListener('click', () => {
    reloadFrame('primary', activeVariantId);
    if (compareOn) reloadFrame('compare', compareVariantId);
  });

  checklistBtn.addEventListener('click', () => {
    const next = checklistDrawer.hidden;
    checklistDrawer.hidden = !next;
    checklistBtn.setAttribute('aria-pressed', next ? 'true' : 'false');
  });
  checklistClose.addEventListener('click', () => {
    checklistDrawer.hidden = true;
    checklistBtn.setAttribute('aria-pressed', 'false');
  });
  renderChecklist();
}

framePrimary.addEventListener('load', () => {
  primaryLoader.classList.remove('loading');
  broadcastRecordingState();
});

frameCompare.addEventListener('load', () => {
  compareLoader.classList.remove('loading');
  broadcastRecordingState();
});

const pendingCaptures = new Map();

window.addEventListener('message', (ev) => {
  const primarySandboxed = isSlotSandboxed('primary');
  const compareSandboxed = isSlotSandboxed('compare');
  const fromPrimary =
    ev.source === framePrimary.contentWindow &&
    (ev.origin === slotOrigin('primary') || (primarySandboxed && ev.origin === 'null'));
  const fromCompare =
    ev.source === frameCompare.contentWindow &&
    (ev.origin === slotOrigin('compare') || (compareSandboxed && ev.origin === 'null'));
  if (!fromPrimary && !fromCompare) return;

  const msg = ev.data;
  if (!msg || typeof msg !== 'object') return;
  const trustedSlot = fromCompare ? 'compare' : 'primary';

  if (msg.type === 'ob-review-ack') {
    if (msg.requestId && pendingBridgeNav[trustedSlot]?.requestId === msg.requestId) {
      cancelPendingBridgeNav(trustedSlot);
    }
  } else if (msg.type === 'ob-review-route') {
    cancelPendingBridgeNav(trustedSlot);
    const clean = sanitizeRoutePath(msg.path);
    const slot = trustedSlot;
    frameReady[slot] = true;

    const slotFixed = isSlotSandboxed(slot);
    const wasExpected = expectedReplace[slot] === clean;
    if (wasExpected || slotFixed) expectedReplace[slot] = null;

    if (slot === 'primary') {
      if (!slotFixed) {
        const changed = clean !== currentRoute;
        updateRouteDisplay(clean);
        if (changed && !wasExpected) recordRouteInHistory(clean);
        const compareFixed = isSandboxedVariant(getVariant(compareVariantId));
        if (compareOn && !compareFixed && clean !== lastCompareRoute && !clean.startsWith('/__review')) {
          lastCompareRoute = clean;
          loadFrame('compare', compareVariantId, clean, { replace: true });
        }
      }
    } else if (slot === 'compare') {
      if (!slotFixed) {
        const changed = clean !== lastCompareRoute;
        lastCompareRoute = clean;
        const primaryFixed = isSandboxedVariant(getVariant(activeVariantId));
        if (compareOn && changed && !wasExpected && clean !== currentRoute && !clean.startsWith('/__review')) {
          updateRouteDisplay(clean);
          recordRouteInHistory(clean);
          if (!primaryFixed) {
            loadFrame('primary', activeVariantId, clean, { replace: true });
          }
        }
      }
    }
    broadcastRecordingState();
    if (recording && !paused && !wasExpected && !slotFixed) {
      logEvent({
        kind: 'route',
        variant: getVariant(msg.variantId)?.label || msg.variantId,
        route: clean,
        scrollY: msg.scrollY || 0,
      });
    }
  } else if (msg.type === 'ob-review-click') {
    currentScrollY = msg.scrollY || 0;
    if (!recording || paused || drawMode) return;
    lastClickContext = { at: Date.now(), selector: msg.selector || '', label: msg.label || '' };
    logEvent({
      kind: 'click',
      variant: getVariant(msg.variantId)?.label || msg.variantId,
      route: msg.path ? sanitizeRoutePath(msg.path) : currentRoute,
      scrollY: msg.scrollY || 0,
      tag: msg.tag,
      label: msg.label,
      section: msg.section,
      selector: msg.selector,
      rect: msg.rect || null,
      near: msg.near || null,
      x: msg.x,
      y: msg.y,
    });
  } else if (msg.type === 'ob-review-custom') {
    if (!recording || paused) return;
    const safeCustomKind = `custom:${String(msg.kind || 'event').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 32) || 'event'}`;
    logEvent({
      kind: safeCustomKind,
      detail: String(msg.detail || '').slice(0, 500),
      variant: getVariant(msg.variantId)?.label || msg.variantId,
      route: msg.path ? sanitizeRoutePath(msg.path) : currentRoute,
      scrollY: msg.scrollY || 0,
    });
  } else if (msg.type === 'ob-review-scroll') {
    if (trustedSlot === 'primary') currentScrollY = msg.scrollY || 0;
  } else if (msg.type === 'ob-review-capture-result') {
    const resolver = pendingCaptures.get(msg.requestId);
    if (resolver) {
      pendingCaptures.delete(msg.requestId);
      resolver(msg);
    }
  }
});

function logEvent(partial) {
  const activeVar = getVariant(activeVariantId);
  events.push({
    t: Number(elapsedSec().toFixed(2)),
    variant: activeVar?.label || activeVariantId,
    route: currentRoute,
    width: currentWidth(),
    scrollY: currentScrollY,
    ...partial,
  });
  recCountEl.textContent = String(events.filter((e) => e.kind !== 'start').length);
}

// Drawing overlay powered by perfect-freehand (MIT)
function resizeDrawCanvas() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const topOffset = window.innerWidth <= 740 ? 80 : 52;
  const w = window.innerWidth;
  const h = Math.max(1, window.innerHeight - topOffset);
  drawCanvas.width = Math.round(w * dpr);
  drawCanvas.height = Math.round(h * dpr);
  drawCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  renderStrokes();
}

function getSvgPathFromStroke(stroke) {
  if (!stroke.length) return '';
  const d = stroke.reduce(
    (acc, [x0, y0], i, arr) => {
      const [x1, y1] = arr[(i + 1) % arr.length];
      acc.push(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2);
      return acc;
    },
    ['M', ...stroke[0], 'Q'],
  );
  d.push('Z');
  return d.join(' ');
}

function syncDrawButtons() {
  const hasInk = strokes.length > 0;
  btnUndo.disabled = !hasInk;
  btnClear.disabled = !hasInk;
}

function renderStrokes(targetCtx = drawCtx, offsetX = 0, offsetY = 0) {
  if (targetCtx === drawCtx) {
    drawCtx.clearRect(0, 0, drawCanvas.width, drawCanvas.height);
  }
  const all = activeStroke ? [...strokes, activeStroke] : strokes;
  for (const st of all) {
    const outline = getStroke(st.points, {
      size: 7,
      thinning: 0.45,
      smoothing: 0.55,
      streamline: 0.5,
      simulatePressure: true,
    });
    if (!outline.length) continue;
    const p2d = new Path2D(getSvgPathFromStroke(outline));
    targetCtx.save();
    targetCtx.translate(-offsetX, -offsetY);
    targetCtx.lineWidth = 2.5;
    targetCtx.strokeStyle = st.color === '#f8fafc' ? 'rgba(15, 23, 42, 0.85)' : 'rgba(255, 255, 255, 0.9)';
    targetCtx.stroke(p2d);
    targetCtx.fillStyle = st.color || '#ef4444';
    targetCtx.fill(p2d);
    targetCtx.restore();
  }
}

function clearDrawing() {
  strokes = [];
  activeStroke = null;
  renderStrokes();
  syncDrawButtons();
}

function undoStroke() {
  if (!strokes.length) return;
  strokes.pop();
  renderStrokes();
  syncDrawButtons();
}

colorSwatchesEl.querySelectorAll('.swatch').forEach((btn) => {
  btn.addEventListener('click', () => {
    inkColor = btn.dataset.color || '#ef4444';
    colorSwatchesEl.querySelectorAll('.swatch').forEach((b) => {
      b.setAttribute('aria-pressed', b === btn ? 'true' : 'false');
    });
  });
});

btnUndo.addEventListener('click', undoStroke);
btnClear.addEventListener('click', clearDrawing);

let pointerId = null;
drawCanvas.addEventListener('pointerdown', (e) => {
  if (!drawMode) return;
  pointerId = e.pointerId;
  drawCanvas.setPointerCapture(e.pointerId);
  const rect = drawCanvas.getBoundingClientRect();
  activeStroke = { color: inkColor, points: [[e.clientX - rect.left, e.clientY - rect.top, e.pressure || 0.5]] };
  renderStrokes();
});

drawCanvas.addEventListener('pointermove', (e) => {
  if (!drawMode || pointerId !== e.pointerId || !activeStroke) return;
  const rect = drawCanvas.getBoundingClientRect();
  activeStroke.points.push([e.clientX - rect.left, e.clientY - rect.top, e.pressure || 0.5]);
  renderStrokes();
});

function finishStroke(e) {
  if (pointerId !== e.pointerId || !activeStroke) return;
  strokes.push(activeStroke);
  activeStroke = null;
  pointerId = null;
  renderStrokes();
  syncDrawButtons();
}
drawCanvas.addEventListener('pointerup', finishStroke);
drawCanvas.addEventListener('pointercancel', finishStroke);

async function requestIframeScreenshot(slot = 'primary') {
  const targetFrame = slot === 'compare' ? frameCompare : framePrimary;
  const reqId = `cap-${slot}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingCaptures.delete(reqId);
      resolve(null);
    }, 4000);
    pendingCaptures.set(reqId, (res) => {
      clearTimeout(timer);
      resolve(res);
    });
    try {
      targetFrame.contentWindow?.postMessage({ type: 'ob-review-capture', requestId: reqId }, framePostOrigin(slot));
    } catch (_) {
      clearTimeout(timer);
      pendingCaptures.delete(reqId);
      resolve(null);
    }
  });
}

function drawSnapToCanvas(cctx, snap, dx, dy, outW, outH) {
  return new Promise((resolve) => {
    if (!snap || typeof snap.pngDataUrl !== 'string' || !snap.pngDataUrl.startsWith('data:image/png;base64,')) {
      resolve();
      return;
    }
    const img = new Image();
    img.onload = () => {
      const natW = img.naturalWidth || img.width || outW;
      const natH = img.naturalHeight || img.height || outH;
      const docW = Math.max(1, snap.docWidth || snap.viewportW || outW);
      const docH = Math.max(1, snap.docHeight || snap.viewportH || outH);
      const ratioX = natW / docW;
      const ratioY = natH / docH;
      const sx = Math.max(0, Math.round((snap.scrollX || 0) * ratioX));
      const sy = Math.max(0, Math.round((snap.scrollY || 0) * ratioY));
      const sw = Math.min(natW - sx, Math.round(outW * ratioX));
      const sh = Math.min(natH - sy, Math.round(outH * ratioY));
      if (sw > 0 && sh > 0) {
        cctx.drawImage(img, sx, sy, sw, sh, dx, dy, outW, outH);
      } else {
        cctx.drawImage(img, 0, 0, natW, natH, dx, dy, outW, outH);
      }
      resolve();
    };
    img.onerror = resolve;
    img.src = snap.pngDataUrl;
  });
}

async function captureAnnotatedSnapshot() {
  if (!strokes.length) return;
  const canvasRect = drawCanvas.getBoundingClientRect();
  const visibleFrames = [];
  if (compareOn && !paneCompare.hidden) {
    visibleFrames.push({ slot: 'compare', label: compareLabelEl.textContent || 'Baseline', rect: frameCompare.getBoundingClientRect() });
  }
  visibleFrames.push({ slot: 'primary', label: primaryLabelEl.textContent || 'Preview', rect: framePrimary.getBoundingClientRect() });

  let boxLeft = Math.min(...visibleFrames.map((f) => f.rect.left));
  let boxTop = Math.min(...visibleFrames.map((f) => f.rect.top));
  let boxRight = Math.max(...visibleFrames.map((f) => f.rect.right));
  let boxBottom = Math.max(...visibleFrames.map((f) => f.rect.bottom));

  for (const st of strokes) {
    for (const [px, py] of st.points) {
      const vx = canvasRect.left + px;
      const vy = canvasRect.top + py;
      boxLeft = Math.min(boxLeft, vx - 20);
      boxTop = Math.min(boxTop, vy - 20);
      boxRight = Math.max(boxRight, vx + 20);
      boxBottom = Math.max(boxBottom, vy + 20);
    }
  }
  boxLeft = Math.max(canvasRect.left, Math.floor(boxLeft));
  boxTop = Math.max(canvasRect.top, Math.floor(boxTop));
  boxRight = Math.min(canvasRect.right, Math.ceil(boxRight));
  boxBottom = Math.min(canvasRect.bottom, Math.ceil(boxBottom));

  const outW = Math.max(1, Math.round(boxRight - boxLeft));
  const outH = Math.max(1, Math.round(boxBottom - boxTop));

  const comp = document.createElement('canvas');
  comp.width = outW;
  comp.height = outH;
  const cctx = comp.getContext('2d');
  cctx.fillStyle = '#0b0d11';
  cctx.fillRect(0, 0, outW, outH);

  const snaps = await Promise.all(visibleFrames.map((f) => requestIframeScreenshot(f.slot)));
  for (let i = 0; i < visibleFrames.length; i += 1) {
    const f = visibleFrames[i];
    const snap = snaps[i];
    const dx = Math.round(f.rect.left - boxLeft);
    const dy = Math.round(f.rect.top - boxTop);
    const fw = Math.max(1, Math.round(f.rect.width));
    const fh = Math.max(1, Math.round(f.rect.height));
    cctx.fillStyle = '#ffffff';
    cctx.fillRect(dx, dy, fw, fh);
    if (snap?.ok && snap.pngDataUrl) {
      await drawSnapToCanvas(cctx, snap, dx, dy, fw, fh);
    }
    if (visibleFrames.length > 1 && dy >= 18) {
      cctx.fillStyle = '#eef1f6';
      cctx.font = '600 12px -apple-system, BlinkMacSystemFont, sans-serif';
      cctx.fillText(f.label, dx + 2, dy - 6);
    }
  }

  renderStrokes(cctx, boxLeft - canvasRect.left, boxTop - canvasRect.top);

  drawings.push({
    t: Number(elapsedSec().toFixed(2)),
    variant: compareOn
      ? `${compareLabelEl.textContent} vs ${primaryLabelEl.textContent}`
      : (getVariant(activeVariantId)?.label || activeVariantId),
    route: currentRoute,
    width: currentWidth(),
    scrollY: currentScrollY,
    pngBase64: comp.toDataURL('image/png'),
  });
  clearDrawing();
}

function drawLiveWaveform() {
  if (!recording || paused || silentMode || !analyser || !freqData) return;
  analyser.getByteFrequencyData(freqData);
  const w = waveCanvas.width;
  const h = waveCanvas.height;
  waveCtx.clearRect(0, 0, w, h);

  const bars = 7;
  const barW = 2;
  const gap = 4;
  const totalW = bars * barW + (bars - 1) * gap;
  const startX = Math.floor((w - totalW) / 2);

  for (let i = 0; i < bars; i += 1) {
    const bin = Math.min(freqData.length - 1, 2 + i * 3);
    const val = freqData[bin] / 255;
    const barH = Math.max(2, Math.round(2 + val * (h - 2)));
    const x = startX + i * (barW + gap);
    const y = Math.round((h - barH) / 2);
    waveCtx.fillStyle = val > 0.12 ? 'rgba(238, 241, 246, 0.78)' : 'rgba(238, 241, 246, 0.22)';
    waveCtx.beginPath();
    waveCtx.roundRect(x, y, barW, barH, 1);
    waveCtx.fill();
  }
  waveRaf = requestAnimationFrame(drawLiveWaveform);
}

function pickSupportedAudioMime() {
  if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported) return null;
  const candidates = [
    { mime: 'audio/mp4;codecs=mp4a.40.2', ext: 'm4a' },
    { mime: 'audio/mp4', ext: 'm4a' },
    { mime: 'audio/ogg;codecs=opus', ext: 'ogg' },
    { mime: 'audio/webm;codecs=opus', ext: 'webm' },
  ];
  for (const c of candidates) {
    if (MediaRecorder.isTypeSupported(c.mime)) return c;
  }
  return null;
}

function encodeWav16k(chunks, srcRate) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const merged = new Float32Array(total);
  let off = 0;
  for (const c of chunks) {
    merged.set(c, off);
    off += c.length;
  }
  const targetRate = 16000;
  const ratio = srcRate / targetRate;
  const outLen = Math.max(1, Math.floor(merged.length / ratio));
  const samples = new Float32Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const a = Math.floor(i * ratio);
    const b = Math.min(merged.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = a; j < b; j += 1) sum += merged[j];
    samples[i] = sum / Math.max(1, b - a);
  }
  const dataBytes = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const v = new DataView(buf);
  const ws = (p, s) => { for (let i = 0; i < s.length; i += 1) v.setUint8(p + i, s.charCodeAt(i)); };
  ws(0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  ws(8, 'WAVE');
  ws(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, targetRate, true);
  v.setUint32(28, targetRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  ws(36, 'data');
  v.setUint32(40, dataBytes, true);
  let p = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(p, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    p += 2;
  }
  return new Uint8Array(buf);
}

function bytesToBase64(u8) {
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < u8.length; i += step) {
    bin += String.fromCharCode.apply(null, u8.subarray(i, i + step));
  }
  return btoa(bin);
}

function setDrawMode(on) {
  drawMode = on;
  btnDraw.setAttribute('aria-pressed', on ? 'true' : 'false');
  drawCanvas.classList.toggle('active', on && !paused);
  drawToolsEl.hidden = !on;
  if (on) closeNotePopover();
  broadcastRecordingState();
}

function openNotePopover() {
  if (!recording || paused) return;
  if (drawMode) setDrawMode(false);
  notePopover.hidden = false;
  btnNote.setAttribute('aria-pressed', 'true');
  noteInput.focus();
}

function closeNotePopover() {
  notePopover.hidden = true;
  btnNote.setAttribute('aria-pressed', 'false');
}

function setUiPaused(isPaused) {
  recStatusEl.classList.toggle('is-paused', isPaused);
  recPausedBadgeEl.hidden = !isPaused;
  btnPause.setAttribute('aria-pressed', isPaused ? 'true' : 'false');
  btnPauseLabel.textContent = isPaused ? 'Resume' : 'Pause';
  iconPause.toggleAttribute('hidden', isPaused);
  iconResume.toggleAttribute('hidden', !isPaused);
  btnDraw.disabled = isPaused;
  btnNote.disabled = isPaused;
  drawCanvas.classList.toggle('active', drawMode && !isPaused);
  if (isPaused) closeNotePopover();
  broadcastRecordingState();
}

function setUiRecording(on, isSilent = false) {
  btnStart.hidden = on;
  btnStartSilent.hidden = on;
  recStatusEl.hidden = !on;
  recStatusEl.classList.toggle('is-silent', on && isSilent);
  recModeBadgeEl.hidden = !(on && isSilent);
  btnPause.hidden = !on;
  btnNote.hidden = !on;
  btnDraw.hidden = !on;
  btnStop.hidden = !on;
  btnCancel.hidden = !on;
  if (!on) {
    paused = false;
    silentMode = false;
    pausedAtMs = 0;
    pausedTotalMs = 0;
    setUiPaused(false);
    setDrawMode(false);
    closeNotePopover();
    clearDrawing();
  }
  broadcastRecordingState();
}

function releaseAudioHardware() {
  clearInterval(timerInt);
  if (waveRaf) cancelAnimationFrame(waveRaf);
  waveRaf = null;
  try { if (fallbackProc) fallbackProc.disconnect(); } catch (_) {}
  try { if (fallbackSource) fallbackSource.disconnect(); } catch (_) {}
  try { if (audioCtx) audioCtx.close(); } catch (_) {}
  try { if (mediaStream) mediaStream.getTracks().forEach((t) => t.stop()); } catch (_) {}
  fallbackProc = null;
  fallbackSource = null;
  analyser = null;
  freqData = null;
  audioCtx = null;
  mediaStream = null;
  mediaRecorder = null;
}

async function beginSession({ silent = false } = {}) {
  if (startingSession || recording) return;
  if (pendingSubmission) {
    showToast('Retry, download, or discard the previous unsent review first.', 'err', 4000);
    return;
  }
  startingSession = true;
  btnStart.disabled = true;
  btnStartSilent.disabled = true;
  try {
  silentMode = silent;
  mediaChunks = [];
  fallbackPcm = [];

  if (!silent) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      silentMode = true;
      showToast('Mic unavailable (needs HTTPS) — started in Silent click/draw/note mode.', '', 5500);
    } else {
      try {
        mediaStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
        });
        const AC = window.AudioContext || window.webkitAudioContext;
        audioCtx = new AC();
        const micSource = audioCtx.createMediaStreamSource(mediaStream);
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 64;
        analyser.smoothingTimeConstant = 0.72;
        freqData = new Uint8Array(analyser.frequencyBinCount);
        micSource.connect(analyser);

        const picked = pickSupportedAudioMime();
        if (picked) {
          mediaExt = picked.ext;
          mediaRecorder = new MediaRecorder(mediaStream, { mimeType: picked.mime });
          mediaRecorder.ondataavailable = (e) => {
            if (e.data && e.data.size > 0) mediaChunks.push(e.data);
          };
          mediaRecorder.start(500);
        } else {
          mediaExt = 'wav';
          fallbackRate = audioCtx.sampleRate || 48000;
          fallbackSource = micSource;
          fallbackProc = audioCtx.createScriptProcessor(4096, 1, 1);
          fallbackProc.onaudioprocess = (ev) => {
            if (!recording || paused) return;
            fallbackPcm.push(new Float32Array(ev.inputBuffer.getChannelData(0)));
          };
          const zeroGain = audioCtx.createGain();
          zeroGain.gain.value = 0;
          micSource.connect(fallbackProc);
          fallbackProc.connect(zeroGain);
          zeroGain.connect(audioCtx.destination);
        }
      } catch (err) {
        silentMode = true;
        showToast(`Mic blocked (${err?.message || 'permission denied'}) — started in Silent mode.`, '', 5500);
      }
    }
  }

  recording = true;
  paused = false;
  pausedAtMs = 0;
  pausedTotalMs = 0;
  events = [];
  drawings = [];
  lastClickContext = null;
  startTimeMs = Date.now();
  logEvent({ kind: 'start', detail: silentMode ? 'Started silent review' : 'Started voice review' });

  setUiRecording(true, silentMode);
  setUiPaused(false);
  recTimeEl.textContent = '0:00';
  recCountEl.textContent = '0';
  timerInt = setInterval(() => {
    const s = Math.floor(elapsedSec());
    recTimeEl.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }, 250);

  if (!silentMode) {
    drawLiveWaveform();
    showToast('Mic live — click elements, tap Note, or tap Draw.', 'ok', 4000);
  } else if (silent) {
    showToast('Silent review live — click elements, add Notes, or Draw.', 'ok', 4000);
  }
  } finally {
    startingSession = false;
    syncPendingLock();
  }
}

btnStart.addEventListener('click', () => beginSession({ silent: false }));
btnStartSilent.addEventListener('click', () => beginSession({ silent: true }));

btnPause.addEventListener('click', () => {
  if (!recording) return;
  if (!paused) {
    paused = true;
    pausedAtMs = Date.now();
    if (waveRaf) {
      cancelAnimationFrame(waveRaf);
      waveRaf = null;
    }
    try {
      if (mediaRecorder && mediaRecorder.state === 'recording') mediaRecorder.pause();
    } catch (_) {}
    setUiPaused(true);
    showToast('Review paused — clicks and mic paused.', '', 3000);
  } else {
    pausedTotalMs += Date.now() - pausedAtMs;
    pausedAtMs = 0;
    paused = false;
    try {
      if (mediaRecorder && mediaRecorder.state === 'paused') mediaRecorder.resume();
    } catch (_) {}
    setUiPaused(false);
    if (!silentMode) drawLiveWaveform();
    showToast('Resumed recording.', 'ok', 2000);
  }
});

btnNote.addEventListener('click', () => {
  if (notePopover.hidden) openNotePopover();
  else closeNotePopover();
});

noteCancel.addEventListener('click', closeNotePopover);

notePopover.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = noteInput.value.trim();
  if (!text) return;
  const recentClick = lastClickContext && Date.now() - lastClickContext.at < 12_000 ? lastClickContext : null;
  logEvent({
    kind: 'note',
    text,
    selector: recentClick?.selector || '',
    label: recentClick?.label || '',
  });
  noteInput.value = '';
  closeNotePopover();
  showToast('Note added to timeline.', 'ok', 2000);
});

btnDraw.addEventListener('click', async () => {
  if (paused) return;
  if (drawMode && strokes.length) {
    await captureAnnotatedSnapshot();
  }
  setDrawMode(!drawMode);
});

btnCancel.addEventListener('click', () => {
  recording = false;
  paused = false;
  try { if (mediaRecorder && mediaRecorder.state !== 'inactive') mediaRecorder.stop(); } catch (_) {}
  releaseAudioHardware();
  mediaChunks = [];
  fallbackPcm = [];
  events = [];
  drawings = [];
  setUiRecording(false);
  showToast('Review cancelled.', '', 2400);
});

async function uploadSubmission(payload) {
  const resp = await fetch('/__review/api/reviews', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(BOOT.csrfToken ? { 'X-Review-Studio-Csrf': BOOT.csrfToken } : {}),
    },
    body: JSON.stringify(payload),
  });
  const out = await resp.json().catch(() => ({}));
  if (!resp.ok || !out.ok) throw new Error(out.error || `HTTP ${resp.status}`);
  return out;
}

function syncPendingLock() {
  const locked = Boolean(pendingSubmission);
  btnStart.disabled = locked;
  btnStartSilent.disabled = locked;
}

function showRetryBar(errMessage) {
  retryLabel.textContent = `Upload failed (${errMessage}) — recording preserved.`;
  retryBar.hidden = false;
  syncPendingLock();
}

btnRetrySend.addEventListener('click', async () => {
  const payload = pendingSubmission;
  if (!payload) {
    retryBar.hidden = true;
    syncPendingLock();
    return;
  }
  btnRetrySend.disabled = true;
  btnDiscardBackup.disabled = true;
  btnRetrySend.textContent = 'Retrying…';
  try {
    const out = await uploadSubmission(payload);
    const dur = payload.durationSec || 0;
    pendingSubmission = null;
    retryBar.hidden = true;
    syncPendingLock();
    setUiRecording(false);
    showToast(`Review saved (${dur.toFixed(0)}s · ${out.eventCount} events).`, 'ok', 10000);
  } catch (err) {
    showRetryBar(err?.message || 'network error');
  } finally {
    btnRetrySend.disabled = false;
    btnDiscardBackup.disabled = false;
    btnRetrySend.textContent = 'Retry Send';
  }
});

btnDownloadBackup.addEventListener('click', () => {
  if (!pendingSubmission) return;
  const blob = new Blob([JSON.stringify(pendingSubmission, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `review-backup-${BOOT.slug}-${Date.now()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

btnDiscardBackup.addEventListener('click', () => {
  pendingSubmission = null;
  retryBar.hidden = true;
  syncPendingLock();
  setUiRecording(false);
  showToast('Discarded unsent review.', '', 2400);
});

btnStop.addEventListener('click', async () => {
  if (!recording) return;
  btnStop.disabled = true;
  btnCancel.disabled = true;
  btnStop.querySelector('span').textContent = 'Sending…';

  if (strokes.length) {
    await captureAnnotatedSnapshot();
  }

  const durationSec = elapsedSec();
  const wasSilent = silentMode;
  recording = false;
  paused = false;

  let audioBase64 = '';
  if (!wasSilent) {
    let audioBytes = null;
    if (mediaRecorder && mediaRecorder.state !== 'inactive') {
      await new Promise((resolve) => {
        mediaRecorder.onstop = resolve;
        mediaRecorder.stop();
      });
    }
    if (mediaChunks.length > 0) {
      const blob = new Blob(mediaChunks, { type: mediaRecorder?.mimeType || 'audio/mp4' });
      audioBytes = new Uint8Array(await blob.arrayBuffer());
    } else if (fallbackPcm.length) {
      audioBytes = encodeWav16k(fallbackPcm, fallbackRate);
    }
    if (audioBytes && audioBytes.length) {
      audioBase64 = bytesToBase64(audioBytes);
    }
  }

  releaseAudioHardware();
  mediaChunks = [];
  fallbackPcm = [];

  pendingSubmission = {
    previewSlug: BOOT.slug,
    previewTitle: BOOT.title,
    durationSec,
    clientWidth: window.innerWidth,
    clientHeight: window.innerHeight,
    isMobile: window.innerWidth <= 740,
    audioExt: mediaExt,
    audioBase64,
    events: [...events],
    drawings: [...drawings],
    checklist: checklistState.map((c) => ({ ...c })),
  };

  try {
    const out = await uploadSubmission(pendingSubmission);
    pendingSubmission = null;
    retryBar.hidden = true;
    setUiRecording(false);
    const parts = [`${durationSec.toFixed(0)}s`, `${out.eventCount} events`];
    if (out.drawingCount) parts.push(`${out.drawingCount} drawing${out.drawingCount > 1 ? 's' : ''}`);
    if (out.noteCount) parts.push(`${out.noteCount} note${out.noteCount > 1 ? 's' : ''}`);
    const tail = out.notifyingAgent
      ? 'Agent notified.'
      : 'Saved to Review Studio inbox.';
    showToast(`Review saved (${parts.join(' · ')}). ${tail}`, 'ok', 12000);
  } catch (err) {
    setUiRecording(false);
    showRetryBar(err?.message || 'network error');
  } finally {
    btnStop.disabled = false;
    btnCancel.disabled = false;
    btnStop.querySelector('span').innerHTML = '<span class="sr-mobile">Finish &amp; </span>Send';
  }
});

// Keyboard shortcuts (ignored while typing inside an input/textarea/select)
window.addEventListener('keydown', (e) => {
  const tag = (e.target?.tagName || '').toLowerCase();
  const isTyping = tag === 'input' || tag === 'textarea' || tag === 'select';
  if (e.key === 'Escape') {
    if (!notePopover.hidden) { closeNotePopover(); return; }
    if (drawMode) { setDrawMode(false); return; }
    if (!checklistDrawer.hidden) { checklistDrawer.hidden = true; checklistBtn.setAttribute('aria-pressed', 'false'); return; }
  }
  if (isTyping) return;

  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && drawMode) {
    e.preventDefault();
    undoStroke();
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;

  if (recording && e.code === 'Space') {
    e.preventDefault();
    btnPause.click();
  } else if (recording && e.key.toLowerCase() === 'd') {
    e.preventDefault();
    btnDraw.click();
  } else if (recording && e.key.toLowerCase() === 'n') {
    e.preventDefault();
    btnNote.click();
  } else if (e.key.toLowerCase() === 's' && !compareBtn.disabled) {
    e.preventDefault();
    compareBtn.click();
  } else if (/^[1-8]$/.test(e.key)) {
    const idx = Number(e.key) - 1;
    const buttons = sizeGroupEl.querySelectorAll('button');
    if (buttons[idx]) buttons[idx].click();
  }
});

// Boot
initHeader();
applyViewportWidth(viewportWidth);
resizeDrawCanvas();
window.addEventListener('resize', resizeDrawCanvas);
loadFrame('primary', activeVariantId, initialRoute);
