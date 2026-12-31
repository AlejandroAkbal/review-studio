import { finder } from '/__review/vendor/finder.js';
import { snapdom } from '/__review/vendor/snapdom.mjs';

if (!window.__RS_BRIDGE_LOADED__) {
  window.__RS_BRIDGE_LOADED__ = true;
  const CFG = window.__RS_BRIDGE_CFG__ || { slot: 'primary', slug: '', variantId: '', shellOrigin: '' };
  const allowedShellOrigin = typeof CFG.shellOrigin === 'string' && /^https?:\/\//.test(CFG.shellOrigin)
    ? CFG.shellOrigin
    : '';

  let recording = false;
  let drawMode = false;

  const rippleStyle = document.createElement('style');
  rippleStyle.textContent = `
    .ob-bridge-ripple {
      position: fixed;
      width: 24px;
      height: 24px;
      margin: -12px 0 0 -12px;
      border-radius: 50%;
      border: 2px solid #e54d42;
      box-shadow: 0 0 0 1.5px rgba(255, 255, 255, 0.85);
      background: rgba(229, 77, 66, 0.16);
      pointer-events: none;
      z-index: 2147483640;
      animation: obBridgeRipple 620ms ease-out forwards;
    }
    @keyframes obBridgeRipple {
      0% { transform: scale(0.45); opacity: 1; }
      100% { transform: scale(1.85); opacity: 0; }
    }
  `;
  (document.head || document.documentElement).appendChild(rippleStyle);

  function post(payload) {
    if (!allowedShellOrigin || window.parent === window) return;
    try {
      window.parent.postMessage({ slot: CFG.slot, variantId: CFG.variantId, ...payload }, allowedShellOrigin);
    } catch (_) {}
  }

  function cleanPath() {
    const u = new URL(window.location.href);
    u.searchParams.delete('__rev_target');
    u.searchParams.delete('__rev_shell');
    u.searchParams.delete('__rev_sig');
    if (u.pathname === '/__review' || u.pathname.startsWith('/__review/')) {
      return `/${u.hash}`;
    }
    return u.pathname + u.search + u.hash;
  }

  function notifyRoute() {
    post({
      type: 'ob-review-route',
      path: cleanPath(),
      title: document.title,
      scrollY: Math.round(window.scrollY || 0),
    });
  }

  // Hackable public bridge API for custom review widgets / agent pages
  window.ReviewStudioBridge = {
    getConfig() {
      return { slot: CFG.slot, slug: CFG.slug, variantId: CFG.variantId };
    },
    getState() {
      return { recording, drawMode, path: cleanPath() };
    },
    emitEvent(kind, detail) {
      post({
        type: 'ob-review-custom',
        kind: String(kind || 'event').slice(0, 40),
        detail: String(detail || '').slice(0, 500),
        path: cleanPath(),
        scrollY: Math.round(window.scrollY || 0),
      });
    },
  };

  // Track SPA client-side navigations (SvelteKit, Next.js, Astro, React Router)
  const origPush = history.pushState.bind(history);
  const origReplace = history.replaceState.bind(history);
  history.pushState = function (...args) {
    const r = origPush(...args);
    notifyRoute();
    return r;
  };
  history.replaceState = function (...args) {
    const r = origReplace(...args);
    notifyRoute();
    return r;
  };
  window.addEventListener('popstate', notifyRoute);
  window.addEventListener('hashchange', notifyRoute);

  let scrollTimer = null;
  window.addEventListener('scroll', () => {
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      post({ type: 'ob-review-scroll', scrollY: Math.round(window.scrollY || 0) });
    }, 120);
  }, { passive: true });

  function describeElement(el) {
    if (!el || el.nodeType !== 1) return { tag: 'el', label: '', section: '', selector: '', rect: null };
    const tag = el.tagName.toLowerCase();
    const raw = (
      el.getAttribute('aria-label') ||
      el.innerText ||
      el.textContent ||
      el.getAttribute('placeholder') ||
      el.getAttribute('alt') ||
      ''
    ).replace(/\s+/g, ' ').trim();
    const label = raw.slice(0, 80);

    let section = '';
    let node = el;
    while (node && node !== document.body) {
      if (node.matches && node.matches('section, header, footer, nav, main, article, [data-section]')) {
        const h = node.querySelector('h1, h2, h3');
        if (h && h.textContent) {
          section = h.textContent.replace(/\s+/g, ' ').trim().slice(0, 50);
          break;
        }
        if (node.tagName === 'HEADER' || node.tagName === 'FOOTER' || node.tagName === 'NAV') {
          section = node.tagName.toLowerCase();
          break;
        }
      }
      node = node.parentElement;
    }

    let selector = '';
    try {
      selector = finder(el, { root: document.body, maxNumberOfTries: 200 });
    } catch (_) {}

    const r = el.getBoundingClientRect();
    const rect = r && (r.width || r.height)
      ? { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }
      : null;

    return { tag, label, section, selector, rect };
  }

  function findNearestInteractive(el, x, y) {
    if (el && el.closest && el.closest('a, button, input, select, textarea, summary, [role="button"], [role="tab"]')) {
      return null;
    }
    const candidates = document.querySelectorAll('a, button, input, select, textarea, summary, [role="button"], [role="tab"]');
    let best = null;
    let bestDist = 56;
    for (const node of candidates) {
      const r = node.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const dx = Math.max(r.left - x, 0, x - r.right);
      const dy = Math.max(r.top - y, 0, y - r.bottom);
      const dist = Math.hypot(dx, dy);
      if (dist < bestDist) {
        const lbl = (
          node.getAttribute('aria-label') ||
          node.innerText ||
          node.textContent ||
          node.getAttribute('placeholder') ||
          ''
        ).replace(/\s+/g, ' ').trim().slice(0, 50);
        if (lbl) {
          bestDist = dist;
          best = { tag: node.tagName.toLowerCase(), label: lbl, dist: Math.round(dist) };
        }
      }
    }
    return best;
  }

  document.addEventListener('click', (ev) => {
    if (!recording || drawMode) return;
    const ripple = document.createElement('div');
    ripple.className = 'ob-bridge-ripple';
    ripple.style.left = `${ev.clientX}px`;
    ripple.style.top = `${ev.clientY}px`;
    document.body.appendChild(ripple);
    setTimeout(() => ripple.remove(), 660);

    const info = describeElement(ev.target);
    const near = findNearestInteractive(ev.target, ev.clientX, ev.clientY);
    post({
      type: 'ob-review-click',
      path: cleanPath(),
      scrollY: Math.round(window.scrollY || 0),
      tag: info.tag,
      label: info.label,
      section: info.section,
      selector: info.selector,
      rect: info.rect,
      near,
      x: Math.round(ev.clientX),
      y: Math.round(ev.clientY),
    });
  }, true);

  window.addEventListener('message', async (ev) => {
    // Strictly accept commands only from the authenticated parent Studio shell origin
    if (!allowedShellOrigin || ev.source !== window.parent || ev.origin !== allowedShellOrigin) {
      return;
    }
    const msg = ev.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'ob-review-state') {
      recording = Boolean(msg.recording);
      drawMode = Boolean(msg.drawMode);
    } else if (msg.type === 'ob-review-back') {
      history.back();
    } else if (msg.type === 'ob-review-nav-replace') {
      if (typeof msg.url === 'string' && msg.url) {
        try {
          const parsed = new URL(msg.url, window.location.href);
          if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === window.location.origin) {
            if (msg.requestId) post({ type: 'ob-review-ack', requestId: msg.requestId });
            window.location.replace(parsed.href);
          }
        } catch (_) {}
      }
    } else if (msg.type === 'ob-review-reload') {
      if (msg.requestId) post({ type: 'ob-review-ack', requestId: msg.requestId });
      window.location.reload();
    } else if (msg.type === 'ob-review-capture') {
      try {
        const scale = 1;
        const img = await snapdom.toPng(document.documentElement, {
          scale,
          dpr: 1,
          fast: true,
          embedFonts: false,
        });
        post({
          type: 'ob-review-capture-result',
          requestId: msg.requestId,
          ok: true,
          pngDataUrl: img.src,
          scrollX: Math.round(window.scrollX || 0),
          scrollY: Math.round(window.scrollY || 0),
          docWidth: Math.max(document.documentElement.scrollWidth || 0, window.innerWidth || 1),
          docHeight: Math.max(document.documentElement.scrollHeight || 0, window.innerHeight || 1),
          viewportW: window.innerWidth || 1,
          viewportH: window.innerHeight || 1,
          scale,
        });
      } catch (err) {
        post({
          type: 'ob-review-capture-result',
          requestId: msg.requestId,
          ok: false,
          error: err?.message || 'capture_failed',
        });
      }
    }
  });

  notifyRoute();
}
