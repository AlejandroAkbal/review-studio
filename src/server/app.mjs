import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { TargetStore, safeJsonForScript, writeAtomicFile } from '../core/config.mjs';
import { ReviewStore } from '../core/review-store.mjs';
import { HookRunner } from '../core/hooks.mjs';
import { mimeForPath, renderVariantResponse } from '../core/renderer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '../..');
const CLIENT_DIR = path.join(__dirname, '../client');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8')).version;
const require = createRequire(import.meta.url);

function resolvePackageFile(pkgName, relSubpath) {
  try {
    const pkgJson = require.resolve(`${pkgName}/package.json`);
    const candidate = path.join(path.dirname(pkgJson), relSubpath);
    if (fs.existsSync(candidate)) return candidate;
  } catch (_) {}
  try {
    const entry = require.resolve(pkgName);
    let dir = path.dirname(entry);
    for (let i = 0; i < 5; i += 1) {
      const candidate = path.join(dir, relSubpath);
      if (fs.existsSync(candidate)) return candidate;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch (_) {}
  try {
    return require.resolve(`${pkgName}/${relSubpath}`);
  } catch (_) {}
  return path.join(PKG_ROOT, 'node_modules', pkgName, relSubpath);
}

export const VENDOR_FILES = {
  'finder.js': resolvePackageFile('@medv/finder', 'finder.js'),
  'perfect-freehand.mjs': resolvePackageFile('perfect-freehand', 'dist/esm/index.mjs'),
  'snapdom.mjs': resolvePackageFile('@zumer/snapdom', 'dist/snapdom.mjs'),
};

const MAX_BODY_BYTES = 50 * 1024 * 1024;
const STATIC_ASSET_EXTS = new Set(['.js', '.mjs', '.css']);
const TAILSCALE_HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.ts\.net$/;

function parseCookieValues(cookieHeader, targetName) {
  const values = [];
  if (!cookieHeader) return values;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k !== targetName) continue;
    const v = part.slice(idx + 1).trim();
    try {
      values.push(decodeURIComponent(v));
    } catch {
      values.push(v);
    }
  }
  return values;
}

function parseValidHostHeader(hostHeader) {
  if (typeof hostHeader !== 'string') return null;
  const raw = hostHeader.trim();
  if (!raw || /[\s@/\\?#\0]/.test(raw)) return null;

  let rest = '';
  if (raw.startsWith('[')) {
    const closeIdx = raw.indexOf(']');
    if (closeIdx === -1) return null;
    rest = raw.slice(closeIdx + 1);
  } else {
    const colonIdx = raw.indexOf(':');
    if (colonIdx !== -1) rest = raw.slice(colonIdx);
  }

  let port = '';
  if (rest) {
    if (!/^:\d{1,5}$/.test(rest)) return null;
    const portNum = Number(rest.slice(1));
    if (portNum < 1 || portNum > 65535) return null;
    port = String(portNum);
  }

  let u;
  try {
    u = new URL(`http://${raw}`);
  } catch {
    return null;
  }
  if (u.username || u.password || u.pathname !== '/' || u.search || u.hash) return null;
  const hostname = u.hostname.toLowerCase();
  const bareHostname = hostname.replace(/^\[|\]$/g, '');
  if (!bareHostname || bareHostname.startsWith('.') || bareHostname.endsWith('.')) return null;

  return { hostname, bareHostname, port };
}

function normalizeOrigin(rawOrigin) {
  if (!rawOrigin) return '';
  try {
    const u = new URL(rawOrigin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.origin;
  } catch {
    return '';
  }
}

function isForwardedHttps(c) {
  const raw = c.req.header('x-forwarded-proto') || '';
  const firstHop = raw.split(',')[0].trim().toLowerCase();
  return firstHop === 'https';
}

function formatHostWithPort(hostname, portNum) {
  const bare = hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname;
  return `${bare}:${portNum}`;
}

function constantTimeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function ensureApiToken(dataDir, explicitToken = '') {
  if (explicitToken) return explicitToken;
  if (process.env.REVIEW_API_TOKEN) return process.env.REVIEW_API_TOKEN;
  const tokenPath = path.join(dataDir, '.review-studio-token');
  if (fs.existsSync(tokenPath)) {
    const existing = fs.readFileSync(tokenPath, 'utf8').trim();
    if (existing.length >= 32) return existing;
  }
  const token = crypto.randomBytes(32).toString('hex');
  writeAtomicFile(tokenPath, `${token}\n`, { mode: 0o600 });
  return token;
}

async function readJsonWithLimit(request, maxBytes = MAX_BODY_BYTES) {
  const ct = (request.headers.get('content-type') || '').toLowerCase();
  if (!ct.includes('application/json')) {
    const err = new Error('Content-Type must be application/json');
    err.status = 415;
    throw err;
  }
  const cl = Number(request.headers.get('content-length') || 0);
  if (cl > maxBytes) {
    const err = new Error('Payload too large');
    err.status = 413;
    throw err;
  }
  if (!request.body) {
    const err = new Error('Empty request body');
    err.status = 400;
    throw err;
  }
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch (_) {}
      const err = new Error('Payload too large');
      err.status = 413;
      throw err;
    }
    chunks.push(value);
  }
  const merged = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  let parsed;
  try {
    parsed = JSON.parse(merged.toString('utf8'));
  } catch {
    const err = new Error('Invalid JSON payload');
    err.status = 400;
    throw err;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error('JSON body must be an object');
    err.status = 400;
    throw err;
  }
  return parsed;
}

export function parseByteRange(rangeHeader, total) {
  if (!rangeHeader || !rangeHeader.startsWith('bytes=') || total <= 0) return null;
  const spec = rangeHeader.slice(6).split(',')[0].trim();
  const dash = spec.indexOf('-');
  if (dash === -1) return { invalid: true };
  const startStr = spec.slice(0, dash).trim();
  const endStr = spec.slice(dash + 1).trim();

  if (startStr === '' && endStr !== '') {
    // Suffix byte range: bytes=-500 -> last 500 bytes
    const suffix = parseInt(endStr, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    const len = Math.min(total, suffix);
    return { start: total - len, end: total - 1 };
  }
  const start = parseInt(startStr, 10);
  const end = endStr === '' ? total - 1 : Math.min(total - 1, parseInt(endStr, 10));
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= total) {
    return { invalid: true };
  }
  return { start, end };
}

function serveFileWithRange(c, filePath) {
  const stat = fs.statSync(filePath);
  const total = stat.size;
  const mime = mimeForPath(filePath);
  const artifactHeaders = {
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
  };
  if (mime.startsWith('text/html') || mime === 'image/svg+xml') {
    const safeName = path.basename(filePath).replace(/["\\\r\n]/g, '_');
    artifactHeaders['Content-Disposition'] = `attachment; filename="${safeName}"`;
  }
  const parsedRange = parseByteRange(c.req.header('range'), total);

  if (parsedRange) {
    if (parsedRange.invalid) {
      return c.body(null, 416, { 'Content-Range': `bytes */${total}`, ...artifactHeaders });
    }
    const { start, end } = parsedRange;
    const len = end - start + 1;
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(filePath, 'r');
    try {
      fs.readSync(fd, buf, 0, len, start);
    } finally {
      fs.closeSync(fd);
    }
    return new Response(buf, {
      status: 206,
      headers: {
        'Content-Type': mime,
        'Content-Length': String(len),
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
        ...artifactHeaders,
      },
    });
  }

  return new Response(fs.readFileSync(filePath), {
    status: 200,
    headers: {
      'Content-Type': mime,
      'Content-Length': String(total),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      ...artifactHeaders,
    },
  });
}

function startHttpServer(honoApp, port, hostname) {
  return new Promise((resolve, reject) => {
    const srv = serve({ fetch: honoApp.fetch, port, hostname }, () => {
      resolve(srv);
    });
    srv.once('error', (err) => reject(err));
  });
}

export function createReviewStudioServer(options = {}) {
  const dataDir = path.resolve(options.dataDir || process.cwd());
  const host = options.host || process.env.REVIEW_HOST || '127.0.0.1';
  const port = Number(options.port ?? process.env.REVIEW_PORT ?? 19433);
  const previewPort = Number(options.previewPort ?? process.env.REVIEW_PREVIEW_PORT ?? 19434);
  const comparePort = Number(options.comparePort ?? process.env.REVIEW_COMPARE_PORT ?? 19436);
  const previewHttpsPort = Number(options.previewHttpsPort ?? process.env.REVIEW_PREVIEW_HTTPS_PORT ?? 8443);
  const compareHttpsPort = Number(options.compareHttpsPort ?? process.env.REVIEW_COMPARE_HTTPS_PORT ?? 8444);
  const rawHttpsPort = options.httpsPort ?? process.env.REVIEW_HTTPS_PORT ?? '';
  const explicitHttpsPort =
    rawHttpsPort !== '' && Number.isInteger(Number(rawHttpsPort)) && Number(rawHttpsPort) >= 1 && Number(rawHttpsPort) <= 65535
      ? String(Number(rawHttpsPort))
      : '';
  const observedHttpsPortByHost = new Map();
  const allowRemote = options.allowRemote ?? true;
  const maxBodyBytes = Number(options.maxBodyBytes ?? MAX_BODY_BYTES);
  const explicitShellOrigin = options.shellOrigin || process.env.REVIEW_SHELL_ORIGIN || '';

  const apiToken = ensureApiToken(dataDir, options.apiToken || '');
  // Derive CSRF token deterministically from persistent apiToken so server restarts never break pending retries
  const csrfToken = crypto.createHmac('sha256', apiToken).update('review-studio-csrf-v1').digest('hex');

  function signPreviewTarget(slotName, slug, variantId) {
    return crypto
      .createHmac('sha256', apiToken)
      .update(`review-studio-preview-v1:${slotName}:${slug}:${variantId}`)
      .digest('hex')
      .slice(0, 32);
  }

  function signPreviewCookie(slotName, slug, variantId) {
    return crypto
      .createHmac('sha256', apiToken)
      .update(`review-studio-cookie-v1:${slotName}:${slug}:${variantId}`)
      .digest('hex')
      .slice(0, 32);
  }

  const extraAllowedHosts = new Set(
    [
      ...(Array.isArray(options.allowedHosts) ? options.allowedHosts : []),
      ...(process.env.REVIEW_ALLOWED_HOSTS ? process.env.REVIEW_ALLOWED_HOSTS.split(',') : []),
    ]
      .map((h) => String(h).trim().toLowerCase().replace(/^\[|\]$/g, ''))
      .filter(Boolean),
  );

  function isTailscaleCgnatIp(ip) {
    if (net.isIP(ip) !== 4) return false;
    const parts = ip.split('.').map(Number);
    return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
  }

  function isAllowedHostHeader(hostHeader) {
    if (!hostHeader) return true;
    const parsed = parseValidHostHeader(hostHeader);
    if (!parsed) return false;
    const hostname = parsed.bareHostname;
    if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') return true;
    if (hostname === host.toLowerCase().replace(/^\[|\]$/g, '')) return true;
    if (TAILSCALE_HOST_RE.test(hostname) || isTailscaleCgnatIp(hostname)) return true;
    if (extraAllowedHosts.has(hostname)) return true;
    return false;
  }

  function applyHostGuard(targetApp) {
    targetApp.use('*', async (c, next) => {
      if (!isAllowedHostHeader(c.req.header('host'))) {
        return c.text('Forbidden Host header (DNS rebinding protection)', 403);
      }
      return next();
    });
  }

  const store =
    options.targetStore ||
    new TargetStore({
      targetsPath: options.targetsPath || path.join(dataDir, 'targets.json'),
      allowRemote,
      initialTargets: options.initialTargets || null,
    });

  const reviews =
    options.reviewStore ||
    new ReviewStore({
      reviewsDir: options.reviewsDir || path.join(dataDir, 'reviews'),
    });

  const hooks =
    options.hooks ||
    new HookRunner({
      webhookConfigPath: options.webhookConfigPath || path.join(dataDir, 'webhook.json'),
      webhookUrl: options.webhookUrl || '',
      webhookSecretPath: options.webhookSecretPath || '',
      webhookSecret: options.webhookSecret || '',
      webhookFormat: options.webhookFormat || '',
      onReviewCmd: options.onReviewCmd || '',
      transcribeCmd: options.transcribeCmd || '',
      plugins: options.plugins || [],
    });

  function expectedStudioOrigin(c) {
    if (explicitShellOrigin) return normalizeOrigin(explicitShellOrigin) || explicitShellOrigin.replace(/\/$/, '');
    const proto = isForwardedHttps(c) ? 'https' : 'http';
    const parsedHost = parseValidHostHeader(c.req.header('host') || '');
    const reqHost = parsedHost
      ? (parsedHost.port ? `${parsedHost.hostname}:${parsedHost.port}` : parsedHost.hostname)
      : formatHostWithPort(host, port);
    return normalizeOrigin(`${proto}://${reqHost}`);
  }

  function deriveShellOriginForPreview(c) {
    if (explicitShellOrigin) return normalizeOrigin(explicitShellOrigin) || explicitShellOrigin.replace(/\/$/, '');
    const isHttps = isForwardedHttps(c);
    const parsedHost = parseValidHostHeader(c.req.header('host') || '');
    const hostname = parsedHost ? parsedHost.hostname : host;
    if (isHttps) {
      const bare = parsedHost ? parsedHost.bareHostname : host.toLowerCase().replace(/^\[|\]$/g, '');
      const shellHttpsPort = explicitHttpsPort || observedHttpsPortByHost.get(bare) || '';
      const httpsHost = shellHttpsPort ? formatHostWithPort(hostname, shellHttpsPort) : hostname;
      return normalizeOrigin(`https://${httpsHost}`);
    }
    return normalizeOrigin(`http://${formatHostWithPort(hostname, port)}`);
  }

  function hasValidApiToken(c) {
    const hdr = c.req.header('x-review-studio-token') || '';
    if (constantTimeEq(hdr, apiToken)) return true;
    const auth = c.req.header('authorization') || '';
    const match = auth.match(/^bearer\s+(.+)$/i);
    if (match && constantTimeEq(match[1].trim(), apiToken)) return true;
    return false;
  }

  function verifyOriginMatchesStudio(c) {
    const origin = c.req.header('origin');
    if (!origin) return true;
    const normalized = normalizeOrigin(origin);
    return Boolean(normalized) && normalized === expectedStudioOrigin(c);
  }

  function requireAdminAuth(c) {
    if (!verifyOriginMatchesStudio(c)) {
      return c.json({ ok: false, error: 'Cross-origin request rejected' }, 403);
    }
    if (!hasValidApiToken(c)) {
      return c.json({ ok: false, error: 'Unauthorized: X-Review-Studio-Token required' }, 401);
    }
    return null;
  }

  function requireBrowserOrAdminAuth(c) {
    if (!verifyOriginMatchesStudio(c)) {
      return c.json({ ok: false, error: 'Cross-origin request rejected' }, 403);
    }
    if (hasValidApiToken(c)) return null;
    const csrf = c.req.header('x-review-studio-csrf') || '';
    if (constantTimeEq(csrf, csrfToken)) return null;
    return c.json({ ok: false, error: 'Unauthorized: missing studio CSRF or API token' }, 401);
  }

  function attachVendorRoutes(targetApp, { corsPublic = false } = {}) {
    targetApp.get('/__review/vendor/:file', (c) => {
      const name = c.req.param('file');
      const filePath = VENDOR_FILES[name];
      if (!filePath || !fs.existsSync(filePath)) return c.text('Not found', 404);
      return c.body(fs.readFileSync(filePath, 'utf8'), 200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'public, max-age=3600',
        ...(corsPublic
          ? {
              'Access-Control-Allow-Origin': '*',
              'Cross-Origin-Resource-Policy': 'cross-origin',
            }
          : {}),
      });
    });
  }

  function createPreviewApp(slot, cookieName) {
    const pApp = new Hono();
    applyHostGuard(pApp);
    // Prevent proxied PWAs from registering persistent Service Workers on the preview origin
    pApp.use('*', async (c, next) => {
      if ((c.req.header('service-worker') || '').toLowerCase() === 'script') {
        return c.text('Service workers disabled inside Review Studio preview proxy', 403);
      }
      return next();
    });
    attachVendorRoutes(pApp, { corsPublic: true });

    pApp.get('/__review/iframe-bridge.js', (c) => {
      const body = fs.readFileSync(path.join(CLIENT_DIR, 'iframe-bridge.js'), 'utf8');
      return c.body(body, 200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
        'Cross-Origin-Resource-Policy': 'cross-origin',
      });
    });

    function makePreviewCookie(c, resolved) {
      const secureAttr = isForwardedHttps(c) ? '; Secure' : '';
      const cookieSig = signPreviewCookie(slot, resolved.slug, resolved.variant.id);
      const val = `${resolved.slug}:${resolved.variant.id}:${cookieSig}`;
      return `${cookieName}=${encodeURIComponent(val)}; Path=/; HttpOnly; SameSite=Lax${secureAttr}`;
    }

    function readSignedPreviewCookie(cookieHeader) {
      const values = parseCookieValues(cookieHeader, cookieName);
      if (!values.length) return { ok: false, tampered: false, slug: null, variantId: null };
      let verified = null;
      for (const raw of values) {
        const parts = raw.split(':');
        if (parts.length !== 3) {
          return { ok: false, tampered: true, slug: null, variantId: null };
        }
        const [cSlug, cVar, cSig] = parts;
        if (!cSlug || !cVar || !cSig || !constantTimeEq(cSig, signPreviewCookie(slot, cSlug, cVar))) {
          return { ok: false, tampered: true, slug: null, variantId: null };
        }
        if (verified && (verified.slug !== cSlug || verified.variantId !== cVar)) {
          return { ok: false, tampered: true, slug: null, variantId: null };
        }
        verified = { slug: cSlug, variantId: cVar };
      }
      return { ok: true, tampered: false, slug: verified.slug, variantId: verified.variantId };
    }

    function isAuthorizedTarget(c, slug, variantId, pathSig = '') {
      const qSig = pathSig || new URL(c.req.url).searchParams.get('__rev_sig') || '';
      if (qSig && constantTimeEq(qSig, signPreviewTarget(slot, slug, variantId))) {
        return { authorized: true, viaSig: true };
      }
      const ck = readSignedPreviewCookie(c.req.header('cookie'));
      if (ck.ok && ck.slug === slug && ck.variantId === variantId) {
        return { authorized: true, viaSig: false };
      }
      return { authorized: false, viaSig: false };
    }

    const DIRECT_RENDER_KINDS = new Set(['file', 'html', 'markdown']);

    const handleDirectRender = async (c, subPath = '', pathSig = '') => {
      const slug = c.req.param('slug');
      const variantId = c.req.param('variantId');
      const auth = isAuthorizedTarget(c, slug, variantId, pathSig);
      if (!auth.authorized) {
        return c.text('Forbidden: preview target authorization required', 403);
      }
      const resolved = store.resolveVariantExact(slug, variantId);
      if (!resolved || !DIRECT_RENDER_KINDS.has(resolved.variant.kind)) {
        return c.text('Preview variant not found', 404);
      }
      // Sandboxed direct-render documents run in an opaque null origin and never need preview cookies
      return renderVariantResponse({
        c,
        resolved,
        slot,
        shellOrigin: deriveShellOriginForPreview(c),
        setCookie: null,
        allowRemote,
        hooks,
        subPath,
        dataDir,
      });
    };

    pApp.get('/__review/render/:slug/:variantId', (c) => {
      const slug = c.req.param('slug');
      const variantId = c.req.param('variantId');
      const auth = isAuthorizedTarget(c, slug, variantId);
      if (!auth.authorized) {
        return c.text('Forbidden: preview target authorization required', 403);
      }
      const resolved = store.resolveVariantExact(slug, variantId);
      if (resolved && resolved.variant.kind === 'file' && /\.html?$/i.test(resolved.variant.file || '')) {
        const u = new URL(c.req.url);
        return new Response(null, {
          status: 302,
          headers: { Location: `${u.pathname}/${u.search}` },
        });
      }
      return handleDirectRender(c, '');
    });
    pApp.get('/__review/render/:slug/:variantId/', (c) => handleDirectRender(c, ''));
    pApp.get('/__review/render/:slug/:variantId/*', (c) => {
      const segments = new URL(c.req.url).pathname.split('/');
      const rest = segments.slice(5);
      if (rest.length >= 1 && rest[0].startsWith('~')) {
        const pathSig = rest[0].slice(1);
        const subPath = rest.slice(1).join('/');
        return handleDirectRender(c, subPath, pathSig);
      }
      return handleDirectRender(c, rest.join('/'));
    });
    pApp.get('/__review/static/:slug/:variantId', (c) => handleDirectRender(c, ''));

    pApp.all('*', async (c) => {
      if ((c.req.header('origin') || '').toLowerCase() === 'null') {
        return c.text('Forbidden: opaque origin rejected', 403);
      }
      const reqUrl = new URL(c.req.url);
      const qTarget = reqUrl.searchParams.get('__rev_target');

      let slug = null;
      let variantId = null;
      const hadQueryTarget = Boolean(qTarget && qTarget.includes(':'));

      if (hadQueryTarget) {
        const idx = qTarget.indexOf(':');
        slug = qTarget.slice(0, idx);
        variantId = qTarget.slice(idx + 1);
      } else {
        const ck = readSignedPreviewCookie(c.req.header('cookie'));
        if (ck.tampered) {
          return c.text('Forbidden: invalid preview target cookie', 403);
        }
        if (ck.ok) {
          slug = ck.slug;
          variantId = ck.variantId;
        }
      }

      if (!slug || !variantId) return c.text('No preview target selected', 404);

      let viaSig = false;
      if (hadQueryTarget) {
        const auth = isAuthorizedTarget(c, slug, variantId);
        if (!auth.authorized) {
          return c.text('Forbidden: preview target authorization required', 403);
        }
        viaSig = auth.viaSig;
      }

      const resolved = store.resolveVariantExact(slug, variantId);
      if (!resolved) return c.text('Preview target not found', 404);

      // Only proxy/dir variants use the preview cookie; sandboxed html/markdown/file variants run in opaque null origins
      const setCookie = viaSig && !DIRECT_RENDER_KINDS.has(resolved.variant.kind) ? makePreviewCookie(c, resolved) : null;

      return renderVariantResponse({
        c,
        resolved,
        slot,
        shellOrigin: deriveShellOriginForPreview(c),
        setCookie,
        allowRemote,
        hooks,
        dataDir,
      });
    });

    return pApp;
  }

  // Primary Control Plane App (Shell + Hub + Authenticated API ONLY — zero untrusted preview HTML!)
  const app = new Hono();
  applyHostGuard(app);
  app.use('*', async (c, next) => {
    await next();
    if (!c.res) return;
    c.res.headers.set('X-Content-Type-Options', 'nosniff');
    c.res.headers.set('Cross-Origin-Resource-Policy', 'same-origin');
    c.res.headers.set('Referrer-Policy', 'no-referrer');
    const ct = (c.res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html')) {
      c.res.headers.set('X-Frame-Options', 'DENY');
      const parsedHost = parseValidHostHeader(c.req.header('host') || '');
      const bare = parsedHost ? parsedHost.bareHostname : '';
      if (isForwardedHttps(c) || bare === 'localhost' || bare === '127.0.0.1' || bare === '::1') {
        c.res.headers.set('Cross-Origin-Opener-Policy', 'same-origin');
      }
      if (!c.res.headers.has('Content-Security-Policy')) {
        c.res.headers.set('Content-Security-Policy', "frame-ancestors 'none'");
      }
    }
  });
  attachVendorRoutes(app);

  app.get('/health', (c) => {
    const cfg = store.list();
    return c.json({
      ok: true,
      version: PKG_VERSION,
      targets: Object.keys(cfg.targets),
      defaultTarget: cfg.default,
      reviewCount: reviews.listReviews({ limit: 500 }).length,
    });
  });

  app.get('/__review/assets/:file', (c) => {
    const rawName = c.req.param('file');
    const name = path.basename(rawName);
    if (!name || name !== rawName || name.startsWith('.') || name.includes('\0')) {
      return c.text('Forbidden', 403);
    }
    if (!STATIC_ASSET_EXTS.has(path.extname(name).toLowerCase())) {
      return c.text('Not found', 404);
    }
    const filePath = path.join(CLIENT_DIR, name);
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return c.text('Not found', 404);
    return c.body(fs.readFileSync(filePath, 'utf8'), 200, {
      'Content-Type': mimeForPath(filePath),
      'Cache-Control': 'no-store',
    });
  });

  // Dynamic Targets API (redacted reads; admin-token-authenticated writes)
  app.get('/__review/api/targets', (c) => {
    return c.json(store.listRedacted());
  });

  app.post('/__review/api/targets', async (c) => {
    const denied = requireAdminAuth(c);
    if (denied) return denied;
    let body;
    try {
      body = await readJsonWithLimit(c.req.raw, 5 * 1024 * 1024);
    } catch (err) {
      return c.json({ ok: false, error: err.message }, err.status || 400);
    }
    try {
      // Never accept privileged shell/webhook commands over HTTP API
      const result = store.upsert(body.slug, body, {
        setDefault: Boolean(body.setDefault),
        allowPrivileged: false,
      });
      reviews.emit('target_updated', { action: 'upsert', slug: result.slug, title: result.target.title });
      return c.json({
        ok: true,
        slug: result.slug,
        isDefault: result.isDefault,
        urlPath: `/__review/p/${encodeURIComponent(result.slug)}`,
        target: store.listRedacted().targets[result.slug],
      });
    } catch (err) {
      return c.json({ ok: false, error: err.message }, 400);
    }
  });

  app.delete('/__review/api/targets/:slug', (c) => {
    const denied = requireAdminAuth(c);
    if (denied) return denied;
    const slug = c.req.param('slug');
    const removed = store.remove(slug);
    if (!removed) return c.json({ ok: false, error: 'Target not found' }, 404);
    reviews.emit('target_updated', { action: 'delete', slug });
    return c.json({ ok: true, slug });
  });

  app.post('/__review/api/targets/:slug/default', (c) => {
    const denied = requireAdminAuth(c);
    if (denied) return denied;
    try {
      const slug = store.setDefault(c.req.param('slug'));
      reviews.emit('target_updated', { action: 'default', slug });
      return c.json({ ok: true, default: slug });
    } catch (err) {
      return c.json({ ok: false, error: err.message }, 404);
    }
  });

  // Reviews API
  app.get('/__review/api/reviews', (c) => {
    const slug = c.req.query('slug') || null;
    const status = c.req.query('status') || null;
    const limit = Math.min(200, Math.max(1, Number(c.req.query('limit') || 50)));
    const list = reviews.listReviews({ slug, status, limit });
    return c.json({ reviews: list });
  });

  app.get('/__review/api/reviews/:id', (c) => {
    const rev = reviews.getReview(c.req.param('id'));
    if (!rev) return c.json({ ok: false, error: 'Review not found' }, 404);
    return c.json({ ok: true, review: rev });
  });

  app.patch('/__review/api/reviews/:id', async (c) => {
    const denied = requireBrowserOrAdminAuth(c);
    if (denied) return denied;
    let body;
    try {
      body = await readJsonWithLimit(c.req.raw, 64 * 1024);
    } catch (err) {
      return c.json({ ok: false, error: err.message }, err.status || 400);
    }
    try {
      const updated = reviews.updateStatus(c.req.param('id'), {
        status: body.status,
        note: body.note || '',
        resolvedBy: body.resolvedBy || 'agent',
      });
      if (!updated) return c.json({ ok: false, error: 'Review not found' }, 404);
      return c.json({ ok: true, status: updated });
    } catch (err) {
      return c.json({ ok: false, error: err.message }, 400);
    }
  });

  app.get('/__review/api/reviews/:id/files/:name', (c) => {
    const artifact = reviews.resolveArtifactPath(c.req.param('id'), c.req.param('name'));
    if (!artifact) return c.text('Artifact not found', 404);
    return serveFileWithRange(c, artifact);
  });

  const pendingPostTasks = new Set();

  app.post('/__review/api/reviews', async (c) => {
    const denied = requireBrowserOrAdminAuth(c);
    if (denied) return denied;
    let data;
    try {
      data = await readJsonWithLimit(c.req.raw, maxBodyBytes);
    } catch (err) {
      return c.json({ ok: false, error: err.message }, err.status || 400);
    }

    // Exact target match only — never silently trigger default target's webhook on unknown slug
    const foundTarget = data.previewSlug ? store.getExactTarget(data.previewSlug) : null;
    const target = foundTarget?.target || null;

    let record;
    try {
      // Defer emitting SSE `review_saved` until optional transcription completes
      record = reviews.saveReview(data, target, { emitEvent: false });
    } catch (err) {
      return c.json({ ok: false, error: err.message }, 400);
    }

    const postTask = (async () => {
      let hasTranscript = false;
      try {
        const transcript = await hooks.runTranscribe(record);
        if (transcript) {
          reviews.attachTranscript(record.dirName, transcript);
          hasTranscript = true;
        }
      } catch (err) {
        console.error(`[review-studio] background transcribe error: ${err?.message || err}`);
      }
      reviews.emitReviewSaved(record, { hasTranscript });
      try {
        const hookResults = await hooks.notifyReviewSaved(record, target);
        reviews.attachWebhookResult(record.dirName, hookResults.webhook);
      } catch (err) {
        console.error(`[review-studio] background webhook/hook error: ${err?.message || err}`);
      }
    })();

    pendingPostTasks.add(postTask);
    postTask.finally(() => pendingPostTasks.delete(postTask));

    const hasHookConfigured = Boolean(
      target?.webhook?.url ||
      target?.onReviewCmd ||
      hooks.webhookUrl ||
      hooks.onReviewCmd ||
      (hooks.webhookConfigPath && fs.existsSync(hooks.webhookConfigPath)),
    );

    return c.json({
      ok: true,
      id: record.id,
      dirName: record.dirName,
      dir: record.dir,
      summaryPath: record.summaryPath,
      audioPath: record.audioPath,
      eventCount: record.meta.eventCount,
      drawingCount: record.meta.drawings.length,
      noteCount: record.meta.noteCount,
      notifyingAgent: hasHookConfigured,
    });
  });

  // Live SSE event stream
  app.get('/__review/api/events', (c) => {
    const encoder = new TextEncoder();
    let unsubscribe = null;
    let heartbeat = null;
    const stream = new ReadableStream({
      start(controller) {
        const send = (eventName, payload) => {
          try {
            controller.enqueue(encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`));
          } catch (_) {}
        };
        send('connected', { ok: true, version: PKG_VERSION, at: new Date().toISOString() });
        unsubscribe = reviews.subscribe((evt) => send(evt.event, evt.data));
        heartbeat = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(`: ping ${Date.now()}\n\n`));
          } catch (_) {}
        }, 25_000);
      },
      cancel() {
        if (heartbeat) clearInterval(heartbeat);
        if (unsubscribe) unsubscribe();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      },
    });
  });

  // Studio Hub
  app.get('/__review', (c) => {
    const cfg = store.list();
    const boot = {
      version: PKG_VERSION,
      csrfToken,
      defaultTarget: cfg.default,
      targets: Object.entries(cfg.targets).map(([slug, t]) => ({
        slug,
        title: t.title,
        description: t.description || '',
        kind: t.kind || 'web',
        variantCount: t.variants.length,
        pageCount: t.pages.length,
      })),
      reviews: reviews.listReviews({ limit: 50 }),
    };
    const html = fs
      .readFileSync(path.join(CLIENT_DIR, 'index.html'), 'utf8')
      .replace('/*__HUB_BOOT__*/{}', () => safeJsonForScript(boot));
    return c.body(html, 200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
  });

  function renderShell(c, slugParam) {
    const cfg = store.list();
    const slug = slugParam && cfg.targets[slugParam] ? slugParam : cfg.default;
    const target = slug ? cfg.targets[slug] : null;
    if (!target) return c.redirect('/__review', 302);

    const isHttps = isForwardedHttps(c);
    const parsedHost = parseValidHostHeader(c.req.header('host') || '');
    const hostname = parsedHost ? parsedHost.hostname : host;
    if (isHttps && parsedHost) {
      if (parsedHost.port && parsedHost.port !== '443') {
        if (observedHttpsPortByHost.size >= 64 && !observedHttpsPortByHost.has(parsedHost.bareHostname)) {
          observedHttpsPortByHost.delete(observedHttpsPortByHost.keys().next().value);
        }
        observedHttpsPortByHost.set(parsedHost.bareHostname, parsedHost.port);
      } else {
        observedHttpsPortByHost.delete(parsedHost.bareHostname);
      }
    }
    const previewOrigin = isHttps
      ? `https://${formatHostWithPort(hostname, previewHttpsPort)}`
      : `http://${formatHostWithPort(hostname, previewPort)}`;
    const compareOrigin = isHttps
      ? `https://${formatHostWithPort(hostname, compareHttpsPort)}`
      : `http://${formatHostWithPort(hostname, comparePort)}`;

    const boot = {
      version: PKG_VERSION,
      csrfToken,
      slug,
      title: target.title,
      description: target.description || '',
      kind: target.kind || 'web',
      pages: target.pages || [],
      viewports: target.viewports || [],
      checklist: target.checklist || [],
      allTargets: Object.entries(cfg.targets).map(([s, t]) => ({
        slug: s,
        title: t.title,
        kind: t.kind || 'web',
      })),
      variants: target.variants.map((v) => ({
        id: v.id,
        label: v.label,
        baseline: Boolean(v.baseline || v.id === 'live'),
        kind: v.kind,
        initialPath: v.initialPath || '/',
        primarySig: signPreviewTarget('primary', slug, v.id),
        compareSig: signPreviewTarget('compare', slug, v.id),
      })),
      previewOrigin,
      compareOrigin,
    };

    const html = fs
      .readFileSync(path.join(CLIENT_DIR, 'shell.html'), 'utf8')
      .replace('/*__BOOT_JSON__*/{}', () => safeJsonForScript(boot));
    return c.body(html, 200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
  }

  app.get('/__review/p/:slug', (c) => renderShell(c, c.req.param('slug')));
  app.get('/p/:slug', (c) => c.redirect(`/__review/p/${encodeURIComponent(c.req.param('slug'))}`, 302));
  app.get('/', (c) => {
    const cfg = store.list();
    return c.redirect(cfg.default ? `/__review/p/${encodeURIComponent(cfg.default)}` : '/__review', 302);
  });

  const previewApp = createPreviewApp('primary', 'rs_rev_primary');
  const compareApp = createPreviewApp('compare', 'rs_rev_compare');

  let controlServer = null;
  let previewServer = null;
  let compareServer = null;

  return {
    app,
    previewApp,
    compareApp,
    store,
    reviews,
    hooks,
    apiToken,
    csrfToken,
    signPreviewTarget,
    config: { dataDir, host, port, previewPort, comparePort, previewHttpsPort, compareHttpsPort, allowRemote },
    async flushHooks() {
      await Promise.allSettled([...pendingPostTasks]);
    },
    async start() {
      controlServer = await startHttpServer(app, port, host);
      try {
        previewServer = await startHttpServer(previewApp, previewPort, host);
        compareServer = await startHttpServer(compareApp, comparePort, host);
      } catch (err) {
        await this.stop();
        throw err;
      }
      return {
        primaryUrl: `http://${formatHostWithPort(host, port)}`,
        previewUrl: `http://${formatHostWithPort(host, previewPort)}`,
        compareUrl: `http://${formatHostWithPort(host, comparePort)}`,
      };
    },
    async stop() {
      await this.flushHooks();
      const closeServer = (srv) =>
        new Promise((resolve) => {
          if (!srv) return resolve();
          try { srv.closeAllConnections?.(); } catch (_) {}
          srv.close(() => resolve());
        });
      await Promise.all([closeServer(controlServer), closeServer(previewServer), closeServer(compareServer)]);
      controlServer = null;
      previewServer = null;
      compareServer = null;
    },
  };
}
