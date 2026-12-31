import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';

export const DEFAULT_VIEWPORTS = [
  { id: 'phone', label: 'Phone', width: 393, icon: 'phone' },
  { id: 'tablet', label: 'Tablet', width: 768, icon: 'tablet' },
  { id: 'desktop', label: 'Desktop', width: 1280, icon: 'desktop' },
  { id: 'full', label: 'Full', width: 0, icon: 'full' },
];

const SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const BLOCKED_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.goog',
  '100.100.100.200',
  'fd00:ec2::254',
]);

export function sanitizeSlug(raw, fallback = 'preview') {
  const cleaned = String(raw || '')
    .trim()
    .replace(/\.\./g, '-')
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[^a-zA-Z0-9]+/, '')
    .slice(0, 64);
  return cleaned && SLUG_RE.test(cleaned) && !cleaned.includes('..') ? cleaned : fallback;
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const FORBIDDEN_VARIANT_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-length',
  'upgrade',
  'te',
  'trailer',
]);

export function writeAtomicFile(filePath, content, { mode } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    const opts = { encoding: 'utf8' };
    if (mode !== undefined) opts.mode = mode;
    fs.writeFileSync(tmp, content, opts);
    if (mode !== undefined) fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch (_) {}
    throw err;
  }
}

export function assertPathInside(rootDir, targetPath) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(rootDir, targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path escapes allowed directory: ${targetPath}`);
  }
  // Walk up to the nearest existing ancestor so symlinked parent dirs and dangling symlinks cannot escape
  if (fs.existsSync(resolvedRoot)) {
    const realRoot = fs.realpathSync(resolvedRoot);
    let probe = resolvedTarget;
    while (true) {
      let lstat = null;
      try {
        lstat = fs.lstatSync(probe);
      } catch (_) {}
      if (lstat) {
        if (!fs.existsSync(probe)) {
          throw new Error(`Symlink escapes allowed directory: ${targetPath}`);
        }
        const realProbe = fs.realpathSync(probe);
        const suffix = path.relative(probe, resolvedTarget);
        const effectiveTarget = suffix ? path.resolve(realProbe, suffix) : realProbe;
        const realRel = path.relative(realRoot, effectiveTarget);
        if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
          throw new Error(`Symlink escapes allowed directory: ${targetPath}`);
        }
        return probe === resolvedTarget ? realProbe : resolvedTarget;
      }
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  return resolvedTarget;
}

export function hasDotSegment(relPath) {
  return String(relPath || '')
    .split(/[\\/]+/)
    .some((seg) => seg.startsWith('.') && seg !== '.');
}

function isMetadataIpv4Octets(a, b, c, d) {
  if (a === 169 && b === 254) return true;
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  return false;
}

function parseIpv6Groups(ip) {
  if (net.isIP(ip) !== 6) return null;
  const halves = ip.split('::');
  if (halves.length > 2) return null;

  const parseSide = (side) => {
    if (!side) return [];
    const parts = side.split(':');
    const out = [];
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (part.includes('.')) {
        if (i !== parts.length - 1 || net.isIP(part) !== 4) return null;
        const octs = part.split('.').map(Number);
        out.push((octs[0] << 8) | octs[1], (octs[2] << 8) | octs[3]);
      } else {
        const val = parseInt(part, 16);
        if (!Number.isFinite(val) || val < 0 || val > 0xffff) return null;
        out.push(val);
      }
    }
    return out;
  };

  const left = parseSide(halves[0]);
  const right = halves.length === 2 ? parseSide(halves[1]) : [];
  if (!left || !right) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

export function isMetadataIp(ipRaw) {
  const ip = String(ipRaw || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/%.*$/, '')
    .replace(/\.+$/, '');
  if (!ip) return false;
  if (BLOCKED_HOSTS.has(ip)) return true;

  const ipVer = net.isIP(ip);
  if (ipVer === 4) {
    const [a, b, c, d] = ip.split('.').map(Number);
    return isMetadataIpv4Octets(a, b, c, d);
  }
  if (ipVer === 6) {
    const g = parseIpv6Groups(ip);
    if (!g) return false;
    // fe80::/10 link-local IPv6
    if ((g[0] & 0xffc0) === 0xfe80) return true;
    // fd00:ec2::254 AWS IPv6 IMDS
    if (
      g[0] === 0xfd00 &&
      g[1] === 0x0ec2 &&
      g[2] === 0 &&
      g[3] === 0 &&
      g[4] === 0 &&
      g[5] === 0 &&
      g[6] === 0 &&
      g[7] === 0x0254
    ) {
      return true;
    }
    // Embedded IPv4 prefixes: ::ffff:0:0/96, ::/96, 64:ff9b::/96, ::ffff:0:0:0/96
    const isMapped = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff;
    const isCompat = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    const isNat64 = g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    const isTranslated = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0;
    if (isMapped || isCompat || isNat64 || isTranslated) {
      const a = g[6] >> 8;
      const b = g[6] & 0xff;
      const c = g[7] >> 8;
      const d = g[7] & 0xff;
      return isMetadataIpv4Octets(a, b, c, d);
    }
  }
  return false;
}

export function isLoopbackHost(hostRaw) {
  const host = String(hostRaw || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
  return net.isIP(host) === 4 && host.startsWith('127.');
}

export function validateUpstreamUrl(rawUrl, { allowRemote = true } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Upstream URL must not contain credentials');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host || isMetadataIp(host)) {
    throw new Error(`Blocked cloud metadata host: ${host}`);
  }
  if (!allowRemote && !isLoopbackHost(host)) {
    throw new Error(`Remote upstream disabled by configuration: ${host}`);
  }
  return parsed;
}

export async function verifyUpstreamDns(parsedUrl) {
  const host = parsedUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (isLoopbackHost(host)) return;
  if (isMetadataIp(host)) {
    throw new Error(`Blocked cloud metadata host: ${host}`);
  }
  // Skip DNS lookup if already an IP literal
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) return;
  try {
    const records = await dns.lookup(host, { all: true });
    for (const rec of records) {
      if (isMetadataIp(rec.address)) {
        throw new Error(`Host "${host}" resolves to blocked metadata IP ${rec.address}`);
      }
    }
  } catch (err) {
    if (err?.message?.includes('blocked metadata')) throw err;
  }
}

function normalizeVariant(v, idx, { allowRemote = true } = {}) {
  if (!v || typeof v !== 'object') {
    throw new Error(`Variant #${idx + 1} must be an object`);
  }
  const id = sanitizeSlug(v.id || `v${idx + 1}`, `v${idx + 1}`);
  const label = String(v.label || id).trim().slice(0, 80);
  const out = {
    id,
    label,
    baseline: Boolean(v.baseline || id === 'live'),
  };

  let sourceCount = 0;
  if (typeof v.url === 'string' && v.url.trim()) {
    const parsed = validateUpstreamUrl(v.url.trim(), { allowRemote });
    out.url = v.url.trim();
    out.kind = 'proxy';
    if (parsed.pathname && parsed.pathname !== '/') {
      out.initialPath = parsed.pathname + parsed.search;
    }
    sourceCount += 1;
  }
  if (typeof v.file === 'string' && v.file.trim()) {
    out.file = path.resolve(v.file.trim());
    out.kind = 'file';
    sourceCount += 1;
  }
  if (typeof v.dir === 'string' && v.dir.trim()) {
    out.dir = path.resolve(v.dir.trim());
    out.kind = 'dir';
    sourceCount += 1;
  }
  if (typeof v.html === 'string') {
    out.html = v.html;
    out.kind = 'html';
    sourceCount += 1;
  }
  if (typeof v.markdown === 'string') {
    out.markdown = v.markdown;
    out.kind = 'markdown';
    sourceCount += 1;
  }

  if (sourceCount !== 1) {
    throw new Error(`Variant "${id}" must define exactly one source: url, file, dir, html, or markdown`);
  }

  if (v.headers && typeof v.headers === 'object' && !Array.isArray(v.headers)) {
    const cleanHeaders = {};
    for (const [rawKey, rawVal] of Object.entries(v.headers)) {
      const k = String(rawKey).trim();
      const val = String(rawVal);
      if (!k || !HEADER_NAME_RE.test(k) || FORBIDDEN_VARIANT_HEADERS.has(k.toLowerCase())) {
        throw new Error(`Invalid header name "${k}" for variant "${id}"`);
      }
      if (/[\r\n\0]/.test(val)) {
        throw new Error(`Invalid header value for "${k}" in variant "${id}"`);
      }
      cleanHeaders[k] = val;
    }
    out.headers = cleanHeaders;
  }
  if (typeof v.theme === 'string' && v.theme.trim()) out.theme = v.theme.trim().slice(0, 40);
  if (typeof v.injectCss === 'string' && v.injectCss.trim()) out.injectCss = v.injectCss;
  if (typeof v.injectJs === 'string' && v.injectJs.trim()) out.injectJs = v.injectJs;
  if (typeof v.entry === 'string' && v.entry.trim()) {
    const entry = v.entry.trim();
    if (
      entry.includes('\0') ||
      path.isAbsolute(entry) ||
      entry.startsWith('/') ||
      entry.includes('\\') ||
      entry.split('/').some((seg) => seg === '..' || seg === '.') ||
      hasDotSegment(entry)
    ) {
      throw new Error(`Invalid entry path for variant "${id}": ${entry}`);
    }
    out.entry = entry;
  }

  return out;
}

function normalizeViewports(list) {
  if (!Array.isArray(list) || !list.length) return DEFAULT_VIEWPORTS;
  return list
    .filter((vp) => vp && typeof vp === 'object')
    .slice(0, 8)
    .map((vp, i) => ({
      id: sanitizeSlug(vp.id || vp.label || `vp${i + 1}`, `vp${i + 1}`),
      label: String(vp.label || (vp.width ? `${vp.width}px` : 'Full')).trim().slice(0, 24),
      width: Number.isFinite(Number(vp.width)) ? Math.max(0, Math.min(3840, Math.round(Number(vp.width)))) : 0,
      icon: ['phone', 'tablet', 'desktop', 'full'].includes(vp.icon) ? vp.icon : undefined,
    }));
}

function normalizePages(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((p) => p && typeof p === 'object' && typeof p.path === 'string' && p.path.trim())
    .slice(0, 50)
    .map((p) => {
      const rawPath = p.path.trim();
      const safePath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
      return {
        label: String(p.label || safePath).trim().slice(0, 80),
        path: safePath,
        ...(typeof p.note === 'string' && p.note.trim() ? { note: p.note.trim().slice(0, 200) } : {}),
        ...(Number.isFinite(Number(p.viewport)) ? { viewport: Number(p.viewport) } : {}),
      };
    });
}

function normalizeChecklist(list) {
  if (!Array.isArray(list)) return [];
  return list
    .slice(0, 30)
    .map((item, i) => {
      if (typeof item === 'string' && item.trim()) {
        return { id: `item-${i + 1}`, label: item.trim().slice(0, 160) };
      }
      if (item && typeof item === 'object' && typeof item.label === 'string' && item.label.trim()) {
        return {
          id: sanitizeSlug(item.id || `item-${i + 1}`, `item-${i + 1}`),
          label: item.label.trim().slice(0, 160),
        };
      }
      return null;
    })
    .filter(Boolean);
}

export function normalizeTarget(slugRaw, input, { allowPrivileged = false, allowRemote = true } = {}) {
  const slug = sanitizeSlug(slugRaw, '');
  if (!slug) throw new Error('Target slug is required (alphanumeric, -, _, .)');
  if (!input || typeof input !== 'object') throw new Error('Target definition must be an object');
  if (!Array.isArray(input.variants) || !input.variants.length) {
    throw new Error(`Target "${slug}" must include at least one variant`);
  }

  const variants = input.variants.map((v, idx) => normalizeVariant(v, idx, { allowRemote }));
  const target = {
    title: String(input.title || slug).trim().slice(0, 120),
    description: typeof input.description === 'string' ? input.description.trim().slice(0, 400) : '',
    kind: typeof input.kind === 'string' ? input.kind.trim().slice(0, 40) : 'web',
    pages: normalizePages(input.pages),
    viewports: normalizeViewports(input.viewports),
    checklist: normalizeChecklist(input.checklist),
    variants,
  };

  const meta =
    input.meta && typeof input.meta === 'object' && !Array.isArray(input.meta)
      ? { ...input.meta }
      : {};
  if (typeof input.channelId === 'string' && input.channelId.trim()) {
    target.channelId = input.channelId.trim();
    if (!meta.channelId) meta.channelId = target.channelId;
  }
  if (Object.keys(meta).length) target.meta = meta;

  if (typeof input.injectCss === 'string' && input.injectCss.trim()) target.injectCss = input.injectCss;
  if (typeof input.injectJs === 'string' && input.injectJs.trim()) target.injectJs = input.injectJs;

  if (allowPrivileged && input.webhook && typeof input.webhook === 'object') {
    target.webhook = {
      url: typeof input.webhook.url === 'string' ? input.webhook.url.trim() : '',
      secretPath: typeof input.webhook.secretPath === 'string' ? input.webhook.secretPath.trim() : '',
      secret: typeof input.webhook.secret === 'string' ? input.webhook.secret : '',
      ...(input.webhook.format ? { format: input.webhook.format === 'openbot' ? 'openbot' : 'generic' } : {}),
      ...(typeof input.webhook.eventType === 'string' && input.webhook.eventType.trim()
        ? { eventType: input.webhook.eventType.trim().slice(0, 120) }
        : {}),
    };
  }
  if (allowPrivileged && typeof input.onReviewCmd === 'string' && input.onReviewCmd.trim()) {
    target.onReviewCmd = input.onReviewCmd.trim();
  }

  return { slug, target };
}

function redactUrlCredentials(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (!u.username && !u.password) return rawUrl;
    u.username = '';
    u.password = '';
    return u.toString();
  } catch {
    return rawUrl;
  }
}

export function redactTargetForApi(target) {
  if (!target) return null;
  const out = {
    title: target.title,
    description: target.description || '',
    kind: target.kind || 'web',
    pages: target.pages || [],
    viewports: target.viewports || DEFAULT_VIEWPORTS,
    checklist: target.checklist || [],
    variants: (target.variants || []).map((v) => ({
      id: v.id,
      label: v.label,
      kind: v.kind,
      baseline: Boolean(v.baseline),
      ...(v.url ? { url: redactUrlCredentials(v.url) } : {}),
      ...(v.initialPath ? { initialPath: v.initialPath } : {}),
      ...(v.theme ? { theme: v.theme } : {}),
    })),
    ...(target.meta ? { meta: target.meta } : {}),
  };
  return out;
}

export class TargetStore {
  constructor({ targetsPath, allowRemote = true, initialTargets = null } = {}) {
    this.targetsPath = targetsPath ? path.resolve(targetsPath) : null;
    this.allowRemote = allowRemote;
    this._memoryConfig = initialTargets
      ? this._normalizeConfig(initialTargets)
      : { default: null, targets: {} };
  }

  _normalizeConfig(raw) {
    const out = { default: null, targets: {} };
    if (!raw || typeof raw !== 'object') return out;
    const rawTargets = raw.targets && typeof raw.targets === 'object' ? raw.targets : {};
    for (const [slugKey, def] of Object.entries(rawTargets)) {
      try {
        const { slug, target } = normalizeTarget(slugKey, def, { allowPrivileged: true });
        out.targets[slug] = target;
      } catch (err) {
        console.error(`[review-studio] skipping invalid target "${slugKey}": ${err.message}`);
      }
    }
    const keys = Object.keys(out.targets);
    out.default = raw.default && out.targets[raw.default] ? raw.default : keys[0] || null;
    return out;
  }

  load() {
    if (this.targetsPath && fs.existsSync(this.targetsPath)) {
      const raw = JSON.parse(fs.readFileSync(this.targetsPath, 'utf8'));
      this._memoryConfig = this._normalizeConfig(raw);
    }
    return this._memoryConfig;
  }

  _persist(cfg) {
    this._memoryConfig = cfg;
    if (!this.targetsPath) return;
    writeAtomicFile(this.targetsPath, JSON.stringify(cfg, null, 2) + '\n');
  }

  list() {
    return this.load();
  }

  listRedacted() {
    const cfg = this.load();
    const targets = {};
    for (const [slug, t] of Object.entries(cfg.targets)) {
      targets[slug] = redactTargetForApi(t);
    }
    return { default: cfg.default, targets };
  }

  getExactTarget(slugRaw) {
    const cfg = this.load();
    const slug = sanitizeSlug(slugRaw, '');
    if (!slug || !cfg.targets[slug]) return null;
    return { slug, target: cfg.targets[slug] };
  }

  getTarget(slug) {
    const cfg = this.load();
    const effSlug = slug && cfg.targets[slug] ? slug : cfg.default;
    if (!effSlug || !cfg.targets[effSlug]) return null;
    return { slug: effSlug, target: cfg.targets[effSlug] };
  }

  resolveVariantExact(slugRaw, variantId) {
    const found = this.getExactTarget(slugRaw);
    if (!found) return null;
    const variant = found.target.variants.find((v) => v.id === variantId);
    if (!variant) return null;
    return { slug: found.slug, target: found.target, variant };
  }

  resolveVariant(slug, variantId) {
    const found = this.getTarget(slug);
    if (!found) return null;
    const variant =
      (variantId && found.target.variants.find((v) => v.id === variantId)) ||
      found.target.variants[0];
    if (!variant) return null;
    return { slug: found.slug, target: found.target, variant };
  }

  upsert(slugRaw, input, { setDefault = false, allowPrivileged = false } = {}) {
    const cfg = this.load();
    const existing = cfg.targets[sanitizeSlug(slugRaw, '')];
    const { slug, target } = normalizeTarget(slugRaw, input, {
      allowPrivileged,
      allowRemote: this.allowRemote,
    });
    // Preserve config-only privileged fields when updated via non-privileged API/MCP
    if (!allowPrivileged && existing) {
      if (existing.webhook) target.webhook = existing.webhook;
      if (existing.onReviewCmd) target.onReviewCmd = existing.onReviewCmd;
    }
    cfg.targets[slug] = target;
    if (setDefault || !cfg.default || !cfg.targets[cfg.default]) {
      cfg.default = slug;
    }
    this._persist(cfg);
    return { slug, target, isDefault: cfg.default === slug };
  }

  remove(slugRaw) {
    const cfg = this.load();
    const slug = sanitizeSlug(slugRaw, '');
    if (!slug || !cfg.targets[slug]) return false;
    delete cfg.targets[slug];
    if (cfg.default === slug) {
      cfg.default = Object.keys(cfg.targets)[0] || null;
    }
    this._persist(cfg);
    return true;
  }

  setDefault(slugRaw) {
    const cfg = this.load();
    const slug = sanitizeSlug(slugRaw, '');
    if (!slug || !cfg.targets[slug]) {
      throw new Error(`Target not found: ${slugRaw}`);
    }
    cfg.default = slug;
    this._persist(cfg);
    return slug;
  }
}
