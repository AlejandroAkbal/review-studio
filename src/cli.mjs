#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createReviewStudioServer } from './server/app.mjs';
import { TargetStore, sanitizeSlug } from './core/config.mjs';
import { ReviewStore } from './core/review-store.mjs';
import { startMcpServer } from './mcp/server.mjs';

const DEFAULT_DATA_DIR = () => path.join(process.cwd(), '.review-studio');

const BOOLEAN_FLAGS = new Set(['no-remote', 'json', 'default', 'help']);

export function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  const setFlag = (key, val) => {
    if (flags[key] !== undefined) {
      flags[key] = Array.isArray(flags[key]) ? [...flags[key], val] : [flags[key], val];
    } else {
      flags[key] = val;
    }
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        setFlag(arg.slice(2, eq), arg.slice(eq + 1));
      } else {
        const key = arg.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = true;
        } else {
          const next = argv[i + 1];
          if (next !== undefined && !next.startsWith('--')) {
            setFlag(key, next);
            i += 1;
          } else {
            flags[key] = true;
          }
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function toArray(val) {
  if (!val) return [];
  return Array.isArray(val) ? val : [val];
}

export function parsePortFlag(name, raw) {
  if (raw === undefined) return undefined;
  if (raw === true || !String(raw).trim()) {
    throw new Error(`Invalid --${name} value: expected a port number (1-65535)`);
  }
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    throw new Error(`Invalid --${name} value "${raw}": expected a port number (1-65535)`);
  }
  const num = Number(str);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error(`Invalid --${name} value "${raw}": must be between 1 and 65535`);
  }
  return num;
}

export function parseSinceFlag(raw) {
  if (raw === undefined) return null;
  if (raw === true || !String(raw).trim()) {
    throw new Error('Invalid --since value: expected an ISO-8601 timestamp');
  }
  const ms = Date.parse(String(raw));
  if (Number.isNaN(ms)) {
    throw new Error(`Invalid --since date: ${raw}`);
  }
  return ms;
}

export function createSseParser(onEvent) {
  let buf = '';
  let eventName = '';
  let dataLines = [];

  const flushEvent = () => {
    if (dataLines.length > 0) {
      onEvent({ event: eventName || 'message', data: dataLines.join('\n') });
    }
    eventName = '';
    dataLines = [];
  };

  return {
    feed(chunk) {
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (line === '') {
          flushEvent();
        } else if (line.startsWith(':')) {
          // SSE comment / heartbeat
        } else if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          const val = line.slice(5);
          dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
        }
      }
    },
    end() {
      if (buf) {
        const tail = buf.replace(/\r$/, '');
        buf = '';
        if (tail.startsWith('data:')) {
          const val = tail.slice(5);
          dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
        }
      }
      flushEvent();
    },
  };
}

function readTokenForCli(dataDir, flags) {
  if (flags['api-token']) return String(flags['api-token']);
  if (flags.token) return String(flags.token);
  if (process.env.REVIEW_API_TOKEN) return process.env.REVIEW_API_TOKEN;
  const p = path.join(dataDir, '.review-studio-token');
  if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8').trim();
  return '';
}

function buildQuickVariant(source, id, label, baseline = false) {
  if (/^https?:\/\//i.test(source)) {
    return { id, label, url: source, baseline };
  }
  const abs = path.resolve(source);
  if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
    return { id, label, dir: abs, baseline };
  }
  return { id, label, file: abs, baseline };
}

async function fetchJsonOrFail(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  if (!res.ok) {
    console.error(`HTTP ${res.status}: ${json?.error || text.slice(0, 200)}`);
    process.exit(1);
  }
  return json;
}

function printHelp() {
  console.log(`review-studio — Hackable visual & voice review proxy for AI agents

Usage:
  review-studio serve [url|file|dir] [options]
  review-studio mcp [--data-dir <dir>] [--studio-url <url>]
  review-studio targets list|add|remove [options]
  review-studio reviews list|show|resolve|wait [options]

Serve options:
  --data-dir <dir>           Directory for targets.json, webhook.json, and reviews/ (default: ./.review-studio)
  --port <port>              Control plane HTTP port (default: 19433)
  --preview-port <port>      Isolated primary preview proxy port (default: 19434)
  --compare-port <port>      Isolated compare preview proxy port (default: 19436)
  --preview-https-port <n>   External HTTPS preview port behind TLS proxy (default: 8443)
  --compare-https-port <n>   External HTTPS compare port behind TLS proxy (default: 8444)
  --host <host>              Bind host (default: 127.0.0.1)
  --allowed-hosts <csv>      Extra allowed Host headers (localhost, 127.0.0.1, ::1, *.ts.net allowed by default)
  --api-token <token>        Explicit API token (otherwise persisted to <data-dir>/.review-studio-token)
  --slug <slug>              Slug for positional quick target (default: preview)
  --title <title>            Title for positional quick target
  --compare <url|file|dir>   Baseline variant for side-by-side comparison
  --plugin <path>            Load a hackable ESM plugin (repeatable)
  --webhook-url <url>        Webhook endpoint on review submit
  --webhook-secret-file <p>  File containing HMAC secret
  --webhook-format <fmt>     generic (default) | openbot
  --on-review <cmd>          Shell command run on submit (receives REVIEW_* env vars)
  --transcribe-cmd <cmd>     Local transcription command (reads REVIEW_AUDIO_PATH, outputs JSON or text)
  --no-remote                Allow proxying localhost/127.0.0.1 targets only

Agent workflow shortcuts:
  review-studio reviews wait --server http://127.0.0.1:19433 [--slug my-app] [--since <iso>]
  review-studio reviews list [--data-dir <dir>] [--slug <slug>] [--status open|resolved]
  review-studio reviews show <id> [--data-dir <dir>] [--json]
  review-studio reviews resolve <id> --note "Fixed all 3 items"
`);
}

async function cmdServe(positionals, flags) {
  const dataDir = path.resolve(String(flags['data-dir'] || DEFAULT_DATA_DIR()));
  const server = createReviewStudioServer({
    dataDir,
    host: flags.host ? String(flags.host) : undefined,
    port: parsePortFlag('port', flags.port),
    previewPort: parsePortFlag('preview-port', flags['preview-port']),
    comparePort: parsePortFlag('compare-port', flags['compare-port']),
    previewHttpsPort: parsePortFlag('preview-https-port', flags['preview-https-port']),
    compareHttpsPort: parsePortFlag('compare-https-port', flags['compare-https-port']),
    allowedHosts: flags['allowed-hosts'] ? String(flags['allowed-hosts']).split(',') : [],
    apiToken: flags['api-token'] ? String(flags['api-token']) : '',
    allowRemote: !flags['no-remote'],
    webhookUrl: flags['webhook-url'] ? String(flags['webhook-url']) : '',
    webhookSecretPath: flags['webhook-secret-file'] ? String(flags['webhook-secret-file']) : '',
    webhookFormat: flags['webhook-format'] ? String(flags['webhook-format']) : '',
    onReviewCmd: flags['on-review'] ? String(flags['on-review']) : '',
    transcribeCmd: flags['transcribe-cmd'] ? String(flags['transcribe-cmd']) : '',
  });

  for (const p of toArray(flags.plugin)) {
    await server.hooks.loadPluginFile(String(p));
  }

  const autoPlugin = path.join(dataDir, 'review-studio.config.mjs');
  if (fs.existsSync(autoPlugin)) {
    await server.hooks.loadPluginFile(autoPlugin);
  }

  if (positionals[0]) {
    const src = positionals[0];
    const slug = sanitizeSlug(flags.slug || path.basename(src).replace(/\.[^.]+$/, '') || 'preview');
    const title = String(flags.title || src);
    const variants = [buildQuickVariant(src, 'preview', 'Preview', false)];
    if (flags.compare) {
      variants.push(buildQuickVariant(String(flags.compare), 'baseline', 'Baseline', true));
    }
    server.store.upsert(slug, { title, variants }, { setDefault: true, allowPrivileged: true });
  }

  const { primaryUrl, previewUrl, compareUrl } = await server.start();
  console.log(`[review-studio] control plane listening on ${primaryUrl}`);
  console.log(`[review-studio] primary preview proxy listening on ${previewUrl}`);
  console.log(`[review-studio] compare preview proxy listening on ${compareUrl}`);
  console.log(`[review-studio] hub: ${primaryUrl}/__review`);

  const shutdown = async () => {
    await server.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function cmdTargets(positionals, flags) {
  const sub = positionals[0] || 'list';
  const serverUrl = flags.server ? String(flags.server).replace(/\/$/, '') : '';
  const dataDir = path.resolve(String(flags['data-dir'] || DEFAULT_DATA_DIR()));
  const token = readTokenForCli(dataDir, flags);

  if (sub === 'list') {
    if (serverUrl) {
      console.log(JSON.stringify(await fetchJsonOrFail(`${serverUrl}/__review/api/targets`), null, 2));
      return;
    }
    const store = new TargetStore({ targetsPath: path.join(dataDir, 'targets.json') });
    console.log(JSON.stringify(store.listRedacted(), null, 2));
    return;
  }

  if (sub === 'add') {
    const slug = positionals[1] || flags.slug;
    const source = positionals[2] || flags.url || flags.file || flags.dir;
    if (!slug || !source) {
      console.error('Usage: review-studio targets add <slug> <url|file|dir> [--title ...] [--compare ...]');
      process.exit(1);
    }
    const variants = [buildQuickVariant(source, 'preview', String(flags.label || 'Preview'), false)];
    if (flags.compare) {
      variants.push(buildQuickVariant(String(flags.compare), 'baseline', String(flags['compare-label'] || 'Live Site'), true));
    }
    const payload = {
      slug,
      title: String(flags.title || slug),
      description: flags.description ? String(flags.description) : '',
      kind: flags.kind ? String(flags.kind) : 'web',
      variants,
      setDefault: Boolean(flags.default),
    };
    if (serverUrl) {
      const out = await fetchJsonOrFail(`${serverUrl}/__review/api/targets`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'X-Review-Studio-Token': token } : {}),
        },
        body: JSON.stringify(payload),
      });
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    const store = new TargetStore({ targetsPath: path.join(dataDir, 'targets.json') });
    console.log(JSON.stringify(store.upsert(slug, payload, { setDefault: payload.setDefault, allowPrivileged: true }), null, 2));
    return;
  }

  if (sub === 'remove') {
    const slug = positionals[1];
    if (!slug) {
      console.error('Usage: review-studio targets remove <slug>');
      process.exit(1);
    }
    if (serverUrl) {
      const out = await fetchJsonOrFail(`${serverUrl}/__review/api/targets/${encodeURIComponent(slug)}`, {
        method: 'DELETE',
        headers: token ? { 'X-Review-Studio-Token': token } : {},
      });
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    const store = new TargetStore({ targetsPath: path.join(dataDir, 'targets.json') });
    console.log(JSON.stringify({ ok: store.remove(slug), slug }, null, 2));
    return;
  }

  console.error(`Unknown targets subcommand: ${sub}`);
  process.exit(1);
}

async function cmdReviews(positionals, flags) {
  const sub = positionals[0] || 'list';
  const serverUrl = flags.server ? String(flags.server).replace(/\/$/, '') : '';
  const dataDir = path.resolve(String(flags['data-dir'] || DEFAULT_DATA_DIR()));
  const token = readTokenForCli(dataDir, flags);

  if (sub === 'list') {
    if (serverUrl) {
      const qs = new URLSearchParams();
      if (flags.slug) qs.set('slug', String(flags.slug));
      if (flags.status) qs.set('status', String(flags.status));
      console.log(JSON.stringify(await fetchJsonOrFail(`${serverUrl}/__review/api/reviews?${qs.toString()}`), null, 2));
      return;
    }
    const store = new ReviewStore({ reviewsDir: path.join(dataDir, 'reviews') });
    console.log(JSON.stringify({
      reviews: store.listReviews({
        slug: flags.slug ? String(flags.slug) : null,
        status: flags.status ? String(flags.status) : null,
      }),
    }, null, 2));
    return;
  }

  if (sub === 'show') {
    const id = positionals[1];
    if (!id) {
      console.error('Usage: review-studio reviews show <review-id>');
      process.exit(1);
    }
    if (serverUrl) {
      const data = await fetchJsonOrFail(`${serverUrl}/__review/api/reviews/${encodeURIComponent(id)}`);
      console.log(flags.json ? JSON.stringify(data, null, 2) : (data.review?.summary || JSON.stringify(data, null, 2)));
      return;
    }
    const store = new ReviewStore({ reviewsDir: path.join(dataDir, 'reviews') });
    const rev = store.getReview(id);
    if (!rev) {
      console.error(`Review not found: ${id}`);
      process.exit(1);
    }
    console.log(flags.json ? JSON.stringify(rev, null, 2) : rev.summary);
    return;
  }

  if (sub === 'resolve') {
    const id = positionals[1];
    if (!id) {
      console.error('Usage: review-studio reviews resolve <review-id> [--note "..."]');
      process.exit(1);
    }
    const status = String(flags.status || 'resolved');
    const note = String(flags.note || '');
    const resolvedBy = String(flags.by || 'agent');
    if (serverUrl) {
      const out = await fetchJsonOrFail(`${serverUrl}/__review/api/reviews/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'X-Review-Studio-Token': token } : {}),
        },
        body: JSON.stringify({ status, note, resolvedBy }),
      });
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    const store = new ReviewStore({ reviewsDir: path.join(dataDir, 'reviews') });
    const out = store.updateStatus(id, { status, note, resolvedBy });
    if (!out) {
      console.error(`Review not found: ${id}`);
      process.exit(1);
    }
    console.log(JSON.stringify({ ok: true, id, ...out }, null, 2));
    return;
  }

  if (sub === 'wait') {
    const base = serverUrl || `http://127.0.0.1:${process.env.REVIEW_PORT || 19433}`;
    const targetSlug = flags.slug ? String(flags.slug) : null;
    const sinceMs = parseSinceFlag(flags.since);

    // Subscribe to SSE FIRST so no review saved during the --since replay window can be missed
    const res = await fetch(`${base}/__review/api/events`, {
      headers: { Accept: 'text/event-stream' },
    });
    if (!res.ok || !res.body) {
      console.error(`Could not connect to ${base}/__review/api/events (HTTP ${res.status})`);
      process.exit(1);
    }

    if (sinceMs !== null) {
      const qs = new URLSearchParams({ status: 'open', limit: '20' });
      if (targetSlug) qs.set('slug', targetSlug);
      const existing = await fetchJsonOrFail(`${base}/__review/api/reviews?${qs.toString()}`);
      const match = (existing.reviews || []).find((r) => r.createdAt && Date.parse(r.createdAt) >= sinceMs);
      if (match) {
        try { await res.body.cancel(); } catch (_) {}
        const detail = await fetchJsonOrFail(`${base}/__review/api/reviews/${encodeURIComponent(match.dirName)}`);
        console.log(JSON.stringify(detail.review || match, null, 2));
        process.exit(0);
      }
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let matchedPayload = null;
    const parser = createSseParser(({ event, data }) => {
      if (matchedPayload || event !== 'review_saved') return;
      let payload;
      try {
        payload = JSON.parse(data);
      } catch {
        return;
      }
      if (!payload || typeof payload !== 'object') return;
      if (!targetSlug || payload.slug === targetSlug) {
        matchedPayload = payload;
      }
    });
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        parser.end();
      } else {
        parser.feed(decoder.decode(value, { stream: true }));
      }
      if (matchedPayload) {
        try { await reader.cancel(); } catch (_) {}
        const detail = await fetchJsonOrFail(`${base}/__review/api/reviews/${encodeURIComponent(matchedPayload.dirName)}`);
        console.log(JSON.stringify(detail.review || matchedPayload, null, 2));
        process.exit(0);
      }
      if (done) break;
    }
    console.error('Review Studio event stream closed before a review arrived.');
    process.exit(1);
  }

  console.error(`Unknown reviews subcommand: ${sub}`);
  process.exit(1);
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0];

  if (!cmd || cmd === 'help' || flags.help) {
    printHelp();
    return;
  }

  if (cmd === 'serve') {
    await cmdServe(positionals.slice(1), flags);
  } else if (cmd === 'mcp') {
    const dataDir = path.resolve(String(flags['data-dir'] || DEFAULT_DATA_DIR()));
    const studioUrl = flags['studio-url']
      ? String(flags['studio-url'])
      : `http://127.0.0.1:${process.env.REVIEW_PORT || 19433}`;
    const apiToken = flags['api-token'] ? String(flags['api-token']) : flags.token ? String(flags.token) : '';
    await startMcpServer({
      dataDir,
      studioUrl,
      apiToken,
      allowRemote: !flags['no-remote'],
    });
  } else if (cmd === 'targets') {
    await cmdTargets(positionals.slice(1), flags);
  } else if (cmd === 'reviews') {
    await cmdReviews(positionals.slice(1), flags);
  } else {
    await cmdServe(positionals, flags);
  }
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isExecutedDirectly()) {
  main().catch((err) => {
    console.error(`[review-studio] fatal: ${err?.message || err}`);
    process.exit(1);
  });
}
