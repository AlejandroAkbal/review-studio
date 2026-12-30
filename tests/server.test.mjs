import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VENDOR_FILES, createReviewStudioServer } from '../src/server/app.mjs';

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=';

function listenRandom(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => {
      resolve({ srv, port: srv.address().port });
    });
  });
}

async function freePort() {
  const probe = await listenRandom((_, r) => r.end());
  const p = probe.port;
  await new Promise((r) => probe.srv.close(r));
  return p;
}

describe('Review Studio HTTP E2E & Security Isolation', () => {
  let tmpDir;
  let staticDir;
  let upstream;
  let webhookSink;
  let webhookDeliveries = [];
  let studio;
  let primaryUrl;
  let previewUrl;
  let compareUrl;
  const webhookSecret = 'test-hmac-secret-123';

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-e2e-'));
    staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-site-'));
    fs.writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><html><body><h1>Static Dir</h1></body></html>');
    fs.writeFileSync(path.join(staticDir, '.env'), 'SECRET=nope');

    const secretFile = path.join(tmpDir, 'webhook.secret');
    fs.writeFileSync(secretFile, webhookSecret);

    upstream = await listenRandom((req, res) => {
      if (req.url === '/sub/redirect') {
        res.writeHead(302, { Location: 'next' });
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "frame-ancestors 'none'",
      });
      res.end(`<!doctype html><html><body><h1>Upstream ${req.url}</h1><button id="go">Go</button></body></html>`);
    });

    webhookSink = await listenRandom((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks);
        webhookDeliveries.push({ headers: req.headers, raw, json: JSON.parse(raw.toString('utf8')) });
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });

    const [p1, p2, p3] = await Promise.all([freePort(), freePort(), freePort()]);

    studio = createReviewStudioServer({
      dataDir: tmpDir,
      host: '127.0.0.1',
      port: p1,
      previewPort: p2,
      comparePort: p3,
      webhookUrl: `http://127.0.0.1:${webhookSink.port}/webhook/test`,
      webhookSecretPath: secretFile,
      webhookFormat: 'openbot',
      maxBodyBytes: 1024 * 1024,
    });

    const started = await studio.start();
    primaryUrl = started.primaryUrl;
    previewUrl = started.previewUrl;
    compareUrl = started.compareUrl;
  });

  after(async () => {
    await studio.stop();
    await new Promise((r) => upstream.srv.close(r));
    await new Promise((r) => webhookSink.srv.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(staticDir, { recursive: true, force: true });
  });

  it('resolves all vendor files via module resolution and serves them with 200', async () => {
    for (const [name, p] of Object.entries(VENDOR_FILES)) {
      assert.ok(fs.existsSync(p), `Missing vendor file ${name} at ${p}`);
      const res = await fetch(`${previewUrl}/__review/vendor/${name}`);
      assert.equal(res.status, 200);
      assert.ok((await res.text()).length > 100);
    }
  });

  it('enforces Host allowlist (blocks 100.evil.test & foreign hosts), auth, origin, content-type, and secret redaction on management API', async () => {
    // DNS rebinding Host allowlist check (raw HTTP request so Host header isn't stripped by fetch)
    const checkHost = (hostVal) =>
      new Promise((resolve, reject) => {
        const u = new URL(primaryUrl);
        const req = http.request({ host: u.hostname, port: u.port, path: '/health', headers: { Host: hostVal } }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        });
        req.on('error', reject);
        req.end();
      });
    assert.equal(await checkHost('100.evil.test'), 403);
    assert.equal(await checkHost('evil.example'), 403);
    assert.equal(await checkHost('100.64.0.1:19433'), 200);

    // Unauthenticated POST rejected (401)
    const unauth = await fetch(`${primaryUrl}/__review/api/targets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'evil', variants: [{ id: 'v1', label: 'x', html: 'hi' }] }),
    });
    assert.equal(unauth.status, 401);

    // Cross-origin POST rejected (403)
    const xorigin = await fetch(`${primaryUrl}/__review/api/targets`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example',
        'X-Review-Studio-Token': studio.apiToken,
      },
      body: JSON.stringify({ slug: 'evil', variants: [{ id: 'v1', label: 'x', html: 'hi' }] }),
    });
    assert.equal(xorigin.status, 403);

    // text/plain Content-Type rejected (415)
    const wrongCt = await fetch(`${primaryUrl}/__review/api/targets`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain',
        'X-Review-Studio-Token': studio.apiToken,
      },
      body: '{}',
    });
    assert.equal(wrongCt.status, 415);

    // Authenticated registration succeeds and ignores onReviewCmd from HTTP API
    const okRes = await fetch(`${primaryUrl}/__review/api/targets`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Review-Studio-Token': studio.apiToken,
      },
      body: JSON.stringify({
        slug: 'demo-app',
        title: 'Demo </script> App',
        onReviewCmd: 'echo should-be-stripped',
        checklist: ['Hero looks sharp'],
        variants: [
          { id: 'local', label: 'Local', url: `http://127.0.0.1:${upstream.port}/pricing`, headers: { 'X-Secret': 'abc' } },
          { id: 'doc', label: 'Notes', markdown: '# Hello\n\nMarkdown variant' },
          { id: 'dirv', label: 'Dir', dir: staticDir },
        ],
        setDefault: true,
      }),
    });
    assert.equal(okRes.status, 200);
    const up = await okRes.json();
    assert.equal(up.ok, true);
    assert.equal(studio.store.getExactTarget('demo-app').target.onReviewCmd, undefined);

    // GET /targets redacts upstream headers
    const listRes = await fetch(`${primaryUrl}/__review/api/targets`);
    const listJson = await listRes.json();
    assert.equal(listJson.targets['demo-app'].variants[0].headers, undefined);
  });

  it('isolates previews on separate origin, enforces server shellOrigin, blocks //host & dotfiles, and rewrites relative redirects', async () => {
    // Shell escapes </script> and points iframes to isolated preview & compare origins
    const shellRes = await fetch(`${primaryUrl}/__review/p/demo-app`);
    assert.equal(shellRes.status, 200);
    const shellHtml = await shellRes.text();
    assert.ok(!shellHtml.includes('Demo </script> App'));
    assert.ok(shellHtml.includes(previewUrl));
    assert.ok(shellHtml.includes(compareUrl));

    // Preview server injects exact server-derived shellOrigin even if __rev_shell is forged
    const proxyRes = await fetch(`${previewUrl}/hello?__rev_target=demo-app:local&__rev_shell=https://evil.test`);
    assert.equal(proxyRes.status, 200);
    assert.equal(proxyRes.headers.get('x-frame-options'), null);
    const proxyHtml = await proxyRes.text();
    assert.ok(proxyHtml.includes('Upstream /hello'));
    assert.ok(proxyHtml.includes(`"shellOrigin":"${primaryUrl}"`));
    assert.ok(!proxyHtml.includes('evil.test'));

    // Relative redirect resolves against /sub/redirect -> /sub/next
    const redirRes = await fetch(`${previewUrl}/sub/redirect?__rev_target=demo-app:local`, { redirect: 'manual' });
    assert.equal(redirRes.status, 302);
    assert.equal(redirRes.headers.get('location'), '/sub/next');

    // Compare proxy is independent
    const cmpRes = await fetch(`${compareUrl}/hello?__rev_target=demo-app:local`);
    assert.equal(cmpRes.status, 200);
    assert.ok((await cmpRes.text()).includes('"slot":"compare"'));

    // Markdown variant renders on preview origin; unknown variant returns 404
    const mdRes = await fetch(`${previewUrl}/__review/render/demo-app/doc`);
    assert.equal(mdRes.status, 200);
    assert.ok((await mdRes.text()).includes('<h1>Hello</h1>'));
    const missingVar = await fetch(`${previewUrl}/__review/render/demo-app/does-not-exist`);
    assert.equal(missingVar.status, 404);

    // Static dir serves index.html and blocks .env
    const dirOk = await fetch(`${previewUrl}/?__rev_target=demo-app:dirv`);
    assert.equal(dirOk.status, 200);
    assert.ok((await dirOk.text()).includes('Static Dir'));
    const dirDot = await fetch(`${previewUrl}/.env?__rev_target=demo-app:dirv`);
    assert.equal(dirDot.status, 403);

    // Service worker registration on preview origin is blocked (403)
    const swRes = await fetch(`${previewUrl}/sw.js?__rev_target=demo-app:local`, {
      headers: { 'Service-Worker': 'script' },
    });
    assert.equal(swRes.status, 403);

    // Proxied assets force Cache-Control: no-store
    assert.equal(proxyRes.headers.get('cache-control'), 'no-store');
  });

  it('saves reviews via CSRF token, delivers signed webhook async, supports suffix ranges, updates summary, and closes SSE cleanly', async () => {
    // Open an SSE connection to verify server.stop() won't hang with active SSE clients
    const sseController = new AbortController();
    const ssePromise = fetch(`${primaryUrl}/__review/api/events`, { signal: sseController.signal }).catch(() => null);

    // Null body rejected (400)
    const nullRes = await fetch(`${primaryUrl}/__review/api/reviews`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Review-Studio-Csrf': studio.csrfToken,
      },
      body: 'null',
    });
    assert.equal(nullRes.status, 400);

    webhookDeliveries = [];
    const submitRes = await fetch(`${primaryUrl}/__review/api/reviews`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Review-Studio-Csrf': studio.csrfToken,
      },
      body: JSON.stringify({
        previewSlug: 'demo-app',
        previewTitle: 'Demo App',
        durationSec: 4.5,
        clientWidth: 393,
        clientHeight: 852,
        isMobile: true,
        audioExt: 'wav',
        audioBase64: Buffer.from('RIFF0000WAVEfmt ').toString('base64'),
        events: [null, { kind: 'note', t: 1.2, text: 'Tighten hero margin' }],
        drawings: [{ t: 2.0, variant: 'Local', route: '/', width: 393, scrollY: 0, pngBase64: TINY_PNG_B64 }],
      }),
    });
    assert.equal(submitRes.status, 200);
    const out = await submitRes.json();
    assert.equal(out.ok, true);

    await studio.flushHooks();
    assert.equal(webhookDeliveries.length, 1);
    const del = webhookDeliveries[0];
    const ts = del.headers['x-openbot-timestamp'];
    const deliveryId = del.headers['x-openbot-delivery-id'];
    const expectedSig = `sha256=${crypto
      .createHmac('sha256', webhookSecret)
      .update(`${ts}.${deliveryId}.`, 'utf8')
      .update(del.raw)
      .digest('hex')}`;
    assert.equal(del.headers['x-openbot-signature'], expectedSig);

    // Suffix byte-range audio streaming (last 4 bytes of "RIFF0000WAVEfmt ")
    const suffixRes = await fetch(`${primaryUrl}/__review/api/reviews/${encodeURIComponent(out.dirName)}/files/audio.wav`, {
      headers: { Range: 'bytes=-4' },
    });
    assert.equal(suffixRes.status, 206);
    assert.equal(await suffixRes.text(), 'fmt ');
    assert.equal(suffixRes.headers.get('content-type'), 'audio/wav');

    // Status update via PATCH updates summary.md too
    const patchRes = await fetch(`${primaryUrl}/__review/api/reviews/${encodeURIComponent(out.dirName)}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'X-Review-Studio-Csrf': studio.csrfToken,
      },
      body: JSON.stringify({ status: 'resolved', note: 'Done' }),
    });
    assert.equal(patchRes.status, 200);
    const detailRes = await fetch(`${primaryUrl}/__review/api/reviews/${encodeURIComponent(out.dirName)}`);
    const detail = await detailRes.json();
    assert.ok(detail.review.summary.includes('**Status:** `resolved`'));

    // Oversized body rejected (413)
    const bigPayload = JSON.stringify({ previewSlug: 'demo-app', audioBase64: 'A'.repeat(1_200_000) });
    const bigRes = await fetch(`${primaryUrl}/__review/api/reviews`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Review-Studio-Csrf': studio.csrfToken,
      },
      body: bigPayload,
    });
    assert.equal(bigRes.status, 413);

    sseController.abort();
    await ssePromise;
  });
});
