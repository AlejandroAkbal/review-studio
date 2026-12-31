import fs from 'node:fs';
import path from 'node:path';
import MarkdownIt from 'markdown-it';
import {
  assertPathInside,
  escapeHtml,
  hasDotSegment,
  safeJsonForScript,
  validateUpstreamUrl,
  verifyUpstreamDns,
} from './config.mjs';

const md = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true,
});

const HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
  'content-encoding',
  'x-frame-options',
  'content-security-policy',
  'content-security-policy-report-only',
  'cross-origin-embedder-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
  'strict-transport-security',
  'etag',
  'last-modified',
  'expires',
  'cache-control',
]);

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.ogg': 'audio/ogg',
  '.webm': 'audio/webm',
  '.mp3': 'audio/mpeg',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.avif', '.gif', '.svg']);
const MARKDOWN_EXTS = new Set(['.md', '.markdown']);
const HTML_EXTS = new Set(['.html', '.htm']);
const SAFE_SIBLING_ASSET_EXTS = new Set([
  '.css',
  '.js',
  '.mjs',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.avif',
  '.gif',
  '.svg',
  '.ico',
  '.woff',
  '.woff2',
  '.wasm',
  '.mp4',
  '.webm',
]);

export function mimeForPath(filePath) {
  return MIME_BY_EXT[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function resolveNearestExisting(p) {
  const abs = path.resolve(p);
  let probe = abs;
  while (true) {
    if (fs.existsSync(probe)) {
      const realProbe = fs.realpathSync(probe);
      const suffix = path.relative(probe, abs);
      return suffix ? path.resolve(realProbe, suffix) : realProbe;
    }
    const parent = path.dirname(probe);
    if (parent === probe) return abs;
    probe = parent;
  }
}

export function isPathInsideDir(parentDir, candidatePath) {
  if (!parentDir || !candidatePath) return false;
  const root = resolveNearestExisting(parentDir);
  const target = resolveNearestExisting(candidatePath);
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function lastTagIndex(html, regex) {
  let idx = -1;
  for (const m of html.matchAll(regex)) idx = m.index;
  return idx;
}

export function stripRevQueryParams(rawSearch) {
  if (!rawSearch || rawSearch === '?') return '';
  const body = rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch;
  const kept = body
    .split('&')
    .filter((part) => part !== '' && !/^__rev_(target|shell|sig)(=|$)/.test(part));
  return kept.length ? `?${kept.join('&')}` : '';
}

export function injectBridge(html, { slot, slug, variantId, shellOrigin, theme = null, injectCss = '', injectJs = '' }) {
  let out = String(html).replace(/<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi, '');

  if (theme) {
    const safeTheme = escapeHtml(theme);
    if (/data-theme="[^"]*"/i.test(out)) {
      out = out.replace(/data-theme="[^"]*"/i, () => `data-theme="${safeTheme}"`);
    } else if (/<html\b/i.test(out)) {
      out = out.replace(/<html(\b[^>]*)>/i, (_, attrs) => `<html${attrs} data-theme="${safeTheme}">`);
    }
  }

  if (injectCss) {
    const styleTag = `<style data-review-studio-css>${injectCss.replace(/<\/style/gi, '<\\/style')}</style>`;
    const headIdx = lastTagIndex(out, /<\/head\s*>/gi);
    out = headIdx !== -1 ? out.slice(0, headIdx) + styleTag + out.slice(headIdx) : styleTag + out;
  }

  const cfg = safeJsonForScript({ slot, slug, variantId, shellOrigin });
  const customJs = injectJs
    ? `<script data-review-studio-js>${injectJs.replace(/<\/script/gi, '<\\/script')}</script>`
    : '';
  const snippet = `<script>window.__RS_BRIDGE_CFG__=${cfg};</script><script type="module" src="/__review/iframe-bridge.js"></script>${customJs}`;
  const idx = lastTagIndex(out, /<\/body\s*>/gi);
  if (idx !== -1) return out.slice(0, idx) + snippet + out.slice(idx);
  return out + snippet;
}

export function wrapMarkdownDocument(markdownText, title) {
  const rendered = md.render(String(markdownText || ''));
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: light; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 32px 24px 72px;
      background: #ffffff;
      color: #0f172a;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
      font-size: 16px;
      line-height: 1.65;
    }
    article { max-width: 720px; margin: 0 auto; }
    h1, h2, h3, h4 { color: #0f172a; line-height: 1.25; margin-top: 1.75em; margin-bottom: 0.6em; }
    h1 { font-size: 1.85rem; margin-top: 0; }
    p, ul, ol, blockquote, pre { margin: 0 0 1em; }
    a { color: #0369a1; text-underline-offset: 2px; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; background: #f1f5f9; padding: 2px 5px; border-radius: 5px; }
    pre { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 14px 16px; overflow-x: auto; }
    pre code { background: none; padding: 0; }
    blockquote { border-left: 3px solid #cbd5e1; padding-left: 14px; color: #475569; }
    table { width: 100%; border-collapse: collapse; margin: 1.25em 0; font-size: 0.95em; }
    th, td { border: 1px solid #e2e8f0; padding: 8px 10px; text-align: left; }
    th { background: #f8fafc; }
    img { max-width: 100%; height: auto; border-radius: 8px; }
    hr { border: 0; border-top: 1px solid #e2e8f0; margin: 2em 0; }
  </style>
</head>
<body><article>${rendered}</article></body>
</html>`;
}

export function wrapImageDocument(dataUrl, title, ext) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 24px;
      background-color: #f8fafc;
      background-image:
        linear-gradient(45deg, #e2e8f0 25%, transparent 25%),
        linear-gradient(-45deg, #e2e8f0 25%, transparent 25%),
        linear-gradient(45deg, transparent 75%, #e2e8f0 75%),
        linear-gradient(-45deg, transparent 75%, #e2e8f0 75%);
      background-size: 20px 20px;
      background-position: 0 0, 0 10px, 10px -10px, -10px 0px;
      font-family: -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
    }
    .canvas-card {
      max-width: 100%;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 12px;
    }
    img {
      display: block;
      max-width: 100%;
      height: auto;
      border-radius: 8px;
      box-shadow: 0 8px 30px rgba(15, 23, 42, 0.12);
    }
    .meta {
      font-size: 12px;
      color: #475569;
      background: rgba(255, 255, 255, 0.92);
      border: 1px solid #e2e8f0;
      border-radius: 8px;
      padding: 4px 10px;
    }
  </style>
</head>
<body>
  <main class="canvas-card">
    <img id="artifact-image" src="${dataUrl}" alt="${escapeHtml(title)}">
    <div id="artifact-meta" class="meta">${escapeHtml(title)} (${escapeHtml(ext.replace('.', '').toUpperCase())})</div>
  </main>
  <script>
    const img = document.getElementById('artifact-image');
    const meta = document.getElementById('artifact-meta');
    img.addEventListener('load', () => {
      if (img.naturalWidth && img.naturalHeight) {
        meta.textContent = ${safeJsonForScript(title)} + ' · ' + img.naturalWidth + '×' + img.naturalHeight;
      }
    });
  </script>
</body>
</html>`;
}

export function wrapPlainTextDocument(text, title) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    body { margin: 0; padding: 28px 24px 72px; background: #ffffff; color: #0f172a; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13.5px; line-height: 1.6; }
    pre { max-width: 900px; margin: 0 auto; white-space: pre-wrap; word-break: break-word; }
  </style>
</head>
<body><pre>${escapeHtml(text)}</pre></body>
</html>`;
}

export function renderLocalFileAsHtml(filePath, title) {
  const ext = path.extname(filePath).toLowerCase();
  if (HTML_EXTS.has(ext)) {
    return fs.readFileSync(filePath, 'utf8');
  }
  if (MARKDOWN_EXTS.has(ext)) {
    return wrapMarkdownDocument(fs.readFileSync(filePath, 'utf8'), title);
  }
  if (IMAGE_EXTS.has(ext)) {
    const mime = mimeForPath(filePath);
    const b64 = fs.readFileSync(filePath).toString('base64');
    return wrapImageDocument(`data:${mime};base64,${b64}`, title, ext);
  }
  return wrapPlainTextDocument(fs.readFileSync(filePath, 'utf8'), title);
}

export function buildSafeUpstreamUrl(upstreamBase, reqPathname, reqSearch) {
  // Construct safely against origin so `//evil.com/` can NEVER override the validated host
  // and preserve raw valueless query flags (e.g. Vite `?svelte&type=style&lang.css`)
  const cleanPath = String(reqPathname || '/').replace(/^\/+/, '/');
  const safePath = cleanPath.startsWith('/') ? cleanPath : `/${cleanPath}`;
  const cleanSearch = stripRevQueryParams(reqSearch || '');
  const forwardUrl = new URL(`${upstreamBase.origin}${safePath}${cleanSearch}`);
  if (forwardUrl.origin !== upstreamBase.origin) {
    throw new Error('Upstream origin mismatch');
  }
  return forwardUrl;
}

function parseConnectionHeader(val) {
  return new Set(
    String(val || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

export async function renderVariantResponse({
  c,
  resolved,
  slot,
  shellOrigin,
  setCookie = null,
  allowRemote = true,
  hooks = null,
  subPath = '',
  dataDir = '',
}) {
  const { slug, target, variant } = resolved;
  const injectOpts = {
    slot,
    slug,
    variantId: variant.id,
    shellOrigin: shellOrigin || '',
    theme: variant.headers?.['x-review-theme'] || variant.theme || null,
    injectCss: [target.injectCss, variant.injectCss].filter(Boolean).join('\n'),
    injectJs: [target.injectJs, variant.injectJs].filter(Boolean).join('\n'),
  };

  const baseHeaders = (contentType, extra = {}) => {
    const h = new Headers({
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
      ...extra,
    });
    if (setCookie) h.append('Set-Cookie', setCookie);
    return h;
  };
  const SANDBOX_DOC_HEADERS = {
    'Content-Security-Policy': 'sandbox allow-scripts allow-forms',
    'Cross-Origin-Resource-Policy': 'same-origin',
  };

  async function finalizeHtml(rawHtml, urlForHook) {
    let html = rawHtml;
    if (hooks) {
      const modified = await hooks.runBeforeProxyResponse({
        slug,
        variant,
        url: urlForHook,
        status: 200,
        html,
      });
      if (typeof modified?.html === 'string') html = modified.html;
    }
    return injectBridge(html, injectOpts);
  }

  // 1. Inline HTML (isolated in opaque sandbox origin so untrusted HTML cannot access preview origin cookies)
  if (variant.kind === 'html') {
    const html = await finalizeHtml(variant.html, `inline://${slug}/${variant.id}`);
    return new Response(html, { status: 200, headers: baseHeaders('text/html; charset=utf-8', SANDBOX_DOC_HEADERS) });
  }

  // 2. Inline Markdown (isolated in opaque sandbox origin)
  if (variant.kind === 'markdown') {
    const doc = wrapMarkdownDocument(variant.markdown, `${target.title} — ${variant.label}`);
    const html = await finalizeHtml(doc, `markdown://${slug}/${variant.id}`);
    return new Response(html, { status: 200, headers: baseHeaders('text/html; charset=utf-8', SANDBOX_DOC_HEADERS) });
  }

  // 3. Single local file (sibling web assets allowed only for HTML files, never inside dataDir)
  if (variant.kind === 'file') {
    if (!fs.existsSync(variant.file) || !fs.statSync(variant.file).isFile()) {
      return c.text(`Preview file not found: ${path.basename(variant.file)}`, 404);
    }
    if (dataDir && isPathInsideDir(dataDir, variant.file)) {
      return c.text('Forbidden: file inside studio data directory', 403);
    }
    if (subPath) {
      if (!HTML_EXTS.has(path.extname(variant.file).toLowerCase())) {
        return c.text('Not found', 404);
      }
      let decodedSub;
      try {
        decodedSub = decodeURIComponent(subPath).replace(/^\/+/, '');
      } catch {
        return c.text('Bad path encoding', 400);
      }
      if (hasDotSegment(decodedSub)) return c.text('Forbidden path', 403);
      let sibling;
      try {
        sibling = assertPathInside(path.dirname(variant.file), decodedSub);
      } catch {
        return c.text('Forbidden path', 403);
      }
      if (dataDir && isPathInsideDir(dataDir, sibling)) {
        return c.text('Forbidden path', 403);
      }
      if (!SAFE_SIBLING_ASSET_EXTS.has(path.extname(sibling).toLowerCase())) {
        return c.text('Forbidden asset type', 403);
      }
      if (!fs.existsSync(sibling) || !fs.statSync(sibling).isFile()) {
        return c.text('Asset not found', 404);
      }
      return new Response(fs.readFileSync(sibling), {
        status: 200,
        headers: baseHeaders(mimeForPath(sibling), {
          'Access-Control-Allow-Origin': '*',
          'Cross-Origin-Resource-Policy': 'cross-origin',
        }),
      });
    }
    const rawHtml = renderLocalFileAsHtml(variant.file, `${target.title} — ${variant.label}`);
    const html = await finalizeHtml(rawHtml, `file://${variant.file}`);
    return new Response(html, { status: 200, headers: baseHeaders('text/html; charset=utf-8', SANDBOX_DOC_HEADERS) });
  }

  // 4. Local static directory (blocks dotfiles, symlink escapes, and studio dataDir)
  if (variant.kind === 'dir') {
    if (!fs.existsSync(variant.dir) || !fs.statSync(variant.dir).isDirectory()) {
      return c.text('Preview directory not found', 404);
    }
    const reqUrl = new URL(c.req.url);
    let relPath;
    try {
      relPath = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, '');
    } catch {
      return c.text('Bad path encoding', 400);
    }
    if (!relPath) relPath = variant.entry || 'index.html';
    if (hasDotSegment(relPath)) return c.text('Forbidden path', 403);

    let targetFile;
    try {
      targetFile = assertPathInside(variant.dir, relPath);
    } catch {
      return c.text('Forbidden path', 403);
    }
    if (fs.existsSync(targetFile) && fs.statSync(targetFile).isDirectory()) {
      try {
        targetFile = assertPathInside(variant.dir, path.join(relPath, 'index.html'));
      } catch {
        return c.text('Forbidden path', 403);
      }
    }
    if (!fs.existsSync(targetFile) || !fs.statSync(targetFile).isFile()) {
      if (!path.extname(relPath)) {
        const fallbackEntry = variant.entry || 'index.html';
        if (hasDotSegment(fallbackEntry)) {
          return c.text('Forbidden path', 403);
        }
        let fallback;
        try {
          fallback = assertPathInside(variant.dir, fallbackEntry);
        } catch {
          return c.text('Forbidden path', 403);
        }
        if (fs.existsSync(fallback) && fs.statSync(fallback).isFile()) {
          targetFile = fallback;
        } else {
          return c.text('File not found', 404);
        }
      } else {
        return c.text('File not found', 404);
      }
    }
    if (dataDir && isPathInsideDir(dataDir, targetFile)) {
      return c.text('Forbidden: path inside studio data directory', 403);
    }
    const mime = mimeForPath(targetFile);
    const dirExtra = { 'Cross-Origin-Resource-Policy': 'same-origin' };
    if (mime.startsWith('text/html')) {
      const html = await finalizeHtml(fs.readFileSync(targetFile, 'utf8'), `dir://${targetFile}`);
      return new Response(html, { status: 200, headers: baseHeaders('text/html; charset=utf-8', dirExtra) });
    }
    return new Response(fs.readFileSync(targetFile), { status: 200, headers: baseHeaders(mime, dirExtra) });
  }

  // 5. Live HTTP/HTTPS reverse proxy
  if (variant.kind === 'proxy' && variant.url) {
    let upstreamBase;
    try {
      upstreamBase = validateUpstreamUrl(variant.url, { allowRemote });
      await verifyUpstreamDns(upstreamBase);
    } catch (err) {
      return c.text(`Blocked upstream URL: ${err.message}`, 403);
    }

    const reqUrl = new URL(c.req.url);
    let forwardUrl;
    try {
      forwardUrl = buildSafeUpstreamUrl(upstreamBase, reqUrl.pathname, reqUrl.search);
    } catch (err) {
      return c.text(`Blocked upstream path: ${err.message}`, 403);
    }

    const reqHeaders = c.req.header();
    const reqConnectionTokens = parseConnectionHeader(reqHeaders.connection);
    const outHeaders = new Headers();
    for (const [k, v] of Object.entries(reqHeaders)) {
      const lk = k.toLowerCase();
      if (
        HOP_HEADERS.has(lk) ||
        reqConnectionTokens.has(lk) ||
        lk === 'accept-encoding' ||
        lk === 'cookie' ||
        lk === 'if-none-match' ||
        lk === 'if-modified-since' ||
        lk === 'forwarded' ||
        lk.startsWith('x-forwarded-') ||
        lk.startsWith('tailscale-') ||
        lk.startsWith('x-webauth-') ||
        lk.startsWith('x-review-studio-')
      ) {
        continue;
      }
      if (lk === 'origin') {
        outHeaders.set('origin', upstreamBase.origin);
        continue;
      }
      if (lk === 'referer') {
        outHeaders.set('referer', `${upstreamBase.origin}/`);
        continue;
      }
      outHeaders.set(k, v);
    }
    outHeaders.set('accept-encoding', 'identity');
    if (variant.headers) {
      for (const [hk, hv] of Object.entries(variant.headers)) {
        outHeaders.set(hk, String(hv));
      }
    }

    const method = c.req.method.toUpperCase();
    const hasBody = method !== 'GET' && method !== 'HEAD';
    const bodyBuf = hasBody ? await c.req.arrayBuffer() : undefined;

    let upstreamRes;
    try {
      upstreamRes = await fetch(forwardUrl.toString(), {
        method,
        headers: outHeaders,
        body: bodyBuf,
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      return c.text(`Upstream unreachable: ${err?.message || 'fetch failed'}`, 502);
    }

    const respConnectionTokens = parseConnectionHeader(upstreamRes.headers.get('connection'));
    const respHeaders = new Headers();
    upstreamRes.headers.forEach((v, k) => {
      const lk = k.toLowerCase();
      if (HOP_HEADERS.has(lk) || respConnectionTokens.has(lk) || lk === 'set-cookie') return;
      if (lk === 'location') {
        const trimmed = v.trim();
        if (!trimmed || trimmed.startsWith('//')) return;
        try {
          const loc = new URL(trimmed, forwardUrl);
          if (loc.protocol !== 'http:' && loc.protocol !== 'https:') return;
          if (loc.origin === upstreamBase.origin) {
            const safePath = loc.pathname.replace(/^\/+/, '/') || '/';
            respHeaders.set('location', safePath + loc.search + loc.hash);
            return;
          }
          respHeaders.set('location', loc.href);
        } catch (_) {}
        return;
      }
      respHeaders.set(k, v);
    });
    // Force no-store and same-origin CORP on all proxied responses so switching variants never serves stale cached assets
    // and opaque-origin sandboxed documents cannot embed proxied resources
    respHeaders.set('cache-control', 'no-store');
    respHeaders.set('cross-origin-resource-policy', 'same-origin');
    if (setCookie) respHeaders.append('set-cookie', setCookie);

    const noBody =
      method === 'HEAD' ||
      upstreamRes.status === 204 ||
      upstreamRes.status === 205 ||
      upstreamRes.status === 304;
    if (noBody) {
      return new Response(null, { status: upstreamRes.status, headers: respHeaders });
    }

    const ct = (upstreamRes.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html')) {
      let html = await upstreamRes.text();
      if (hooks) {
        const modified = await hooks.runBeforeProxyResponse({
          slug,
          variant,
          url: forwardUrl.toString(),
          status: upstreamRes.status,
          html,
          headers: respHeaders,
        });
        if (typeof modified?.html === 'string') html = modified.html;
      }
      html = injectBridge(html, injectOpts);
      return new Response(html, { status: upstreamRes.status, headers: respHeaders });
    }

    const buf = await upstreamRes.arrayBuffer();
    return new Response(buf, { status: upstreamRes.status, headers: respHeaders });
  }

  return c.text('Unsupported variant configuration', 400);
}
