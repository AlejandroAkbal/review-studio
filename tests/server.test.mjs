import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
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
    assert.equal(await checkHost('.ts.net'), 403);
    // @hono/node-server rejects syntactically invalid Host with 400 over wire; Hono guard returns 403 directly
    assert.ok([400, 403].includes(await checkHost('evil@localhost')));
    assert.ok([400, 403].includes(await checkHost('localhost/x')));
    assert.equal((await studio.app.request('http://localhost/health', { headers: { Host: 'evil@localhost' } })).status, 403);
    assert.equal((await studio.app.request('http://localhost/health', { headers: { Host: 'localhost/x' } })).status, 403);
    assert.equal((await studio.app.request('http://localhost/health', { headers: { Host: '.ts.net' } })).status, 403);
    assert.equal((await studio.app.request('http://localhost/health', { headers: { Host: 'localhost:abc' } })).status, 403);
    assert.equal(await checkHost('100.64.0.1:19433'), 200);
    assert.equal(await checkHost('[::1]:19433'), 200);
    assert.equal(await checkHost('demo.tailnet.ts.net'), 200);
    assert.equal(await checkHost('localhost:80'), 200);

    // Case-insensitive Bearer auth & normalized default-port Origin (:80 / :443)
    const bearerRes = await fetch(`${primaryUrl}/__review/api/targets`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `bearer ${studio.apiToken}`,
      },
      body: JSON.stringify({ slug: 'bearer-ok', variants: [{ id: 'v1', label: 'Ok', html: '<p>ok</p>' }] }),
    });
    assert.equal(bearerRes.status, 200);
    await fetch(`${primaryUrl}/__review/api/targets/bearer-ok`, {
      method: 'DELETE',
      headers: { Authorization: `BEARER ${studio.apiToken}` },
    });

    const normOriginStatus = await new Promise((resolve, reject) => {
      const u = new URL(primaryUrl);
      const body = JSON.stringify({ slug: 'norm-origin', variants: [{ id: 'v1', label: 'Ok', html: '<p>ok</p>' }] });
      const req = http.request(
        {
          host: u.hostname,
          port: u.port,
          method: 'POST',
          path: '/__review/api/targets',
          headers: {
            Host: 'demo.tailnet.ts.net:443',
            'X-Forwarded-Proto': 'https, http',
            Origin: 'https://demo.tailnet.ts.net',
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            'X-Review-Studio-Token': studio.apiToken,
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        },
      );
      req.on('error', reject);
      req.end(body);
    });
    assert.equal(normOriginStatus, 200);
    await fetch(`${primaryUrl}/__review/api/targets/norm-origin`, {
      method: 'DELETE',
      headers: { 'X-Review-Studio-Token': studio.apiToken },
    });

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
    // Shell escapes </script>, sets Control Plane security headers, and points iframes to isolated preview & compare origins
    const shellRes = await fetch(`${primaryUrl}/__review/p/demo-app`);
    assert.equal(shellRes.status, 200);
    assert.equal(shellRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(shellRes.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.equal(shellRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(shellRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(shellRes.headers.get('content-security-policy'), "frame-ancestors 'none'");
    const shellHtml = await shellRes.text();
    assert.ok(!shellHtml.includes('Demo </script> App'));
    assert.ok(shellHtml.includes(previewUrl));
    assert.ok(shellHtml.includes(compareUrl));

    // /__review/assets rejects directory '.' and non-JS/CSS files like shell.html (never 500)
    const dotAsset = await fetch(`${primaryUrl}/__review/assets/.`);
    assert.ok(dotAsset.status === 403 || dotAsset.status === 404);
    const htmlAsset = await fetch(`${primaryUrl}/__review/assets/shell.html`);
    assert.equal(htmlAsset.status, 404);
    const jsAsset = await fetch(`${primaryUrl}/__review/assets/shell.js`);
    assert.equal(jsAsset.status, 200);

    const sig = (slot, slug, vid) => encodeURIComponent(studio.signPreviewTarget(slot, slug, vid));

    // Unsigned __rev_target and unsigned /__review/render requests are rejected with 403
    const unsignedProxy = await fetch(`${previewUrl}/hello?__rev_target=demo-app:local`);
    assert.equal(unsignedProxy.status, 403);
    assert.equal(unsignedProxy.headers.get('set-cookie'), null);
    const unsignedDirect = await fetch(`${previewUrl}/__review/render/demo-app/doc`);
    assert.equal(unsignedDirect.status, 403);
    const proxyDirect = await fetch(`${previewUrl}/__review/render/demo-app/local?__rev_sig=${sig('primary', 'demo-app', 'local')}`);
    assert.equal(proxyDirect.status, 404);

    // Preview server injects exact server-derived shellOrigin even if __rev_shell is forged
    // and sets HttpOnly (+ Secure over HTTPS) cookie with resolved slug:variant
    const proxyRes = await fetch(
      `${previewUrl}/hello?__rev_target=demo-app:local&__rev_sig=${sig('primary', 'demo-app', 'local')}&__rev_shell=https://evil.test`,
    );
    assert.equal(proxyRes.status, 200);
    assert.equal(proxyRes.headers.get('x-frame-options'), null);
    const setCookie = proxyRes.headers.get('set-cookie') || '';
    assert.ok(setCookie.includes('HttpOnly'));
    assert.ok(setCookie.includes('rs_rev_primary=demo-app%3Alocal'));
    assert.ok(!setCookie.includes('Secure'));

    const httpsProxyRes = await fetch(
      `${previewUrl}/hello?__rev_target=demo-app:local&__rev_sig=${sig('primary', 'demo-app', 'local')}`,
      { headers: { 'X-Forwarded-Proto': 'https, http' } },
    );
    assert.equal(httpsProxyRes.status, 200);
    assert.ok((httpsProxyRes.headers.get('set-cookie') || '').includes('Secure'));

    // X-Forwarded-Proto uses only the first hop (http, https -> http)
    const mixedProtoRes = await fetch(
      `${previewUrl}/hello?__rev_target=demo-app:local&__rev_sig=${sig('primary', 'demo-app', 'local')}`,
      { headers: { 'X-Forwarded-Proto': 'http, https' } },
    );
    assert.ok(!(mixedProtoRes.headers.get('set-cookie') || '').includes('Secure'));

    // Encoded /__review/render/:slug/:variantId/* serves sibling assets for HTML files when authorized
    const htmlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-sib-'));
    try {
      fs.writeFileSync(path.join(htmlDir, 'page.html'), '<!doctype html><html><body><link rel="stylesheet" href="app.css"></body></html>');
      fs.writeFileSync(path.join(htmlDir, 'app.css'), 'body { color: green; }');
      await fetch(`${primaryUrl}/__review/api/targets`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Review-Studio-Token': studio.apiToken,
        },
        body: JSON.stringify({
          slug: 'file.v1',
          variants: [{ id: 'v1.0', label: 'File', file: path.join(htmlDir, 'page.html') }],
        }),
      });
      const sibUnauth = await fetch(`${previewUrl}/__review/render/file%2Ev1/v1%2E0/app.css`);
      assert.equal(sibUnauth.status, 403);
      const fileSig = sig('primary', 'file.v1', 'v1.0');
      const pageRes = await fetch(`${previewUrl}/__review/render/file%2Ev1/v1%2E0/~${fileSig}/`);
      assert.equal(pageRes.status, 200);
      assert.equal(pageRes.headers.get('content-security-policy'), 'sandbox allow-scripts allow-forms');
      assert.equal(pageRes.headers.get('set-cookie'), null);
      const sibRes = await fetch(`${previewUrl}/__review/render/file%2Ev1/v1%2E0/~${fileSig}/app.css`);
      assert.equal(sibRes.status, 200);
      assert.equal(sibRes.headers.get('cross-origin-resource-policy'), 'cross-origin');
      assert.equal(sibRes.headers.get('access-control-allow-origin'), '*');
      assert.ok((await sibRes.text()).includes('color: green'));
      const sibQueryRes = await fetch(`${previewUrl}/__review/render/file%2Ev1/v1%2E0/app.css?__rev_sig=${fileSig}`);
      assert.equal(sibQueryRes.status, 200);
    } finally {
      fs.rmSync(htmlDir, { recursive: true, force: true });
    }
    const proxyHtml = await proxyRes.text();
    assert.ok(proxyHtml.includes('Upstream /hello'));
    assert.ok(proxyHtml.includes(`"shellOrigin":"${primaryUrl}"`));
    assert.ok(!proxyHtml.includes('evil.test'));

    // Relative redirect resolves against /sub/redirect -> /sub/next
    const redirRes = await fetch(
      `${previewUrl}/sub/redirect?__rev_target=demo-app:local&__rev_sig=${sig('primary', 'demo-app', 'local')}`,
      { redirect: 'manual' },
    );
    assert.equal(redirRes.status, 302);
    assert.equal(redirRes.headers.get('location'), '/sub/next');

    // Compare proxy is independent and rejects primary-slot signature
    const crossSlot = await fetch(
      `${compareUrl}/hello?__rev_target=demo-app:local&__rev_sig=${sig('primary', 'demo-app', 'local')}`,
    );
    assert.equal(crossSlot.status, 403);
    const cmpRes = await fetch(
      `${compareUrl}/hello?__rev_target=demo-app:local&__rev_sig=${sig('compare', 'demo-app', 'local')}`,
    );
    assert.equal(cmpRes.status, 200);
    assert.ok((await cmpRes.text()).includes('"slot":"compare"'));

    // Markdown variant renders in an opaque CSP sandbox without setting a preview cookie
    const mdRes = await fetch(
      `${previewUrl}/__review/render/demo-app/doc?__rev_sig=${sig('primary', 'demo-app', 'doc')}`,
    );
    assert.equal(mdRes.status, 200);
    assert.equal(mdRes.headers.get('content-security-policy'), 'sandbox allow-scripts allow-forms');
    assert.equal(mdRes.headers.get('set-cookie'), null);
    assert.ok((await mdRes.text()).includes('<h1>Hello</h1>'));
    const missingVarUnauth = await fetch(`${previewUrl}/__review/render/demo-app/does-not-exist`);
    assert.equal(missingVarUnauth.status, 403);
    const missingVar = await fetch(
      `${previewUrl}/__review/render/demo-app/does-not-exist?__rev_sig=${sig('primary', 'demo-app', 'does-not-exist')}`,
    );
    assert.equal(missingVar.status, 404);

    // Cookieless / unbound request on preview origin must return 404 instead of falling back to the default target
    const unboundRes = await fetch(`${previewUrl}/secret`);
    assert.equal(unboundRes.status, 404);

    // Sandboxed HTML file variants run in an opaque origin (no cookie set) and cannot reuse a sibling proxy's signed cookie
    const leakDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-direct-iso-'));
    try {
      const invoicePath = path.join(leakDir, 'invoice.html');
      fs.writeFileSync(invoicePath, '<!doctype html><html><body><h1>Invoice</h1></body></html>');
      await fetch(`${primaryUrl}/__review/api/targets`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Review-Studio-Token': studio.apiToken,
        },
        body: JSON.stringify({
          slug: 'untrusted-html',
          variants: [
            { id: 'email', label: 'Email', file: invoicePath },
            { id: 'baseline', label: 'Baseline', url: `http://127.0.0.1:${upstream.port}`, headers: { 'X-Secret': 'abc' } },
          ],
        }),
      });
      const emailSig = sig('primary', 'untrusted-html', 'email');
      const baselineSig = sig('primary', 'untrusted-html', 'baseline');
      const redirHtml = await fetch(`${previewUrl}/__review/render/untrusted-html/email?__rev_sig=${emailSig}`, { redirect: 'manual' });
      assert.equal(redirHtml.status, 302);
      assert.equal(redirHtml.headers.get('set-cookie'), null);

      const directHtml = await fetch(
        `${previewUrl}/__review/render/untrusted-html/email/~${emailSig}/?slot=primary`,
      );
      assert.equal(directHtml.status, 200);
      assert.equal(directHtml.headers.get('content-security-policy'), 'sandbox allow-scripts allow-forms');
      assert.equal(directHtml.headers.get('set-cookie'), null);

      // Even if a legitimate tab loads the sibling proxy variant and obtains its signed cookie:
      const legitBaseline = await fetch(`${previewUrl}/?__rev_target=untrusted-html:baseline&__rev_sig=${baselineSig}`);
      assert.equal(legitBaseline.status, 200);
      assert.equal(legitBaseline.headers.get('cross-origin-resource-policy'), 'same-origin');
      assert.equal(legitBaseline.headers.get('access-control-allow-origin'), null);
      const baselineCookie = (legitBaseline.headers.get('set-cookie') || '').split(';')[0];
      assert.ok(baselineCookie.startsWith('rs_rev_primary=untrusted-html%3Abaseline%3A'));

      // Any request from an opaque sandbox origin (Origin: null) is rejected (403) even with a valid signed baseline cookie
      const opaqueReq = await fetch(`${previewUrl}/secret`, {
        headers: { Origin: 'null', Cookie: baselineCookie },
      });
      assert.equal(opaqueReq.status, 403);

      // Cookie-toss (duplicate Domain cookie or tampered/unsigned cookie) must be rejected (403)
      const tossedDup = await fetch(`${previewUrl}/secret`, {
        headers: { Cookie: `${baselineCookie}; rs_rev_primary=demo-app:local` },
      });
      assert.equal(tossedDup.status, 403);
      assert.ok(!(await tossedDup.text()).includes('Upstream /secret'));

      const tamperedSingle = await fetch(`${previewUrl}/secret`, {
        headers: { Cookie: 'rs_rev_primary=untrusted-html:baseline' },
      });
      assert.equal(tamperedSingle.status, 403);

      // Replaying query __rev_sig as the cookie signature must also fail (separate HMAC domain)
      const replayedQuerySigCookie = await fetch(`${previewUrl}/secret`, {
        headers: { Cookie: `rs_rev_primary=${encodeURIComponent(`untrusted-html:baseline:${studio.signPreviewTarget('primary', 'untrusted-html', 'baseline')}`)}` },
      });
      assert.equal(replayedQuerySigCookie.status, 403);

      // Attempting to switch to sibling baseline via ?__rev_target= (with cookie, without cookie, or with email's sig) is blocked (403)
      const switchWithCookie = await fetch(`${previewUrl}/secret?__rev_target=demo-app:local`, {
        headers: { Cookie: baselineCookie },
      });
      assert.equal(switchWithCookie.status, 403);
      assert.equal(switchWithCookie.headers.get('set-cookie'), null);

      const switchReplaySig = await fetch(
        `${previewUrl}/secret?__rev_target=untrusted-html:baseline&__rev_sig=${emailSig}`,
      );
      assert.equal(switchReplaySig.status, 403);
      assert.equal(switchReplaySig.headers.get('set-cookie'), null);

      const switchNoCookie = await fetch(`${previewUrl}/secret?__rev_target=untrusted-html:baseline`);
      assert.equal(switchNoCookie.status, 403);
      assert.equal(switchNoCookie.headers.get('set-cookie'), null);
    } finally {
      fs.rmSync(leakDir, { recursive: true, force: true });
    }

    // Static dir serves index.html and blocks .env
    const dirSig = sig('primary', 'demo-app', 'dirv');
    const dirOk = await fetch(`${previewUrl}/?__rev_target=demo-app:dirv&__rev_sig=${dirSig}`);
    assert.equal(dirOk.status, 200);
    assert.ok((await dirOk.text()).includes('Static Dir'));
    const dirDot = await fetch(`${previewUrl}/.env?__rev_target=demo-app:dirv&__rev_sig=${dirSig}`);
    assert.equal(dirDot.status, 403);

    // Service worker registration on preview origin is blocked (403)
    const swRes = await fetch(
      `${previewUrl}/sw.js?__rev_target=demo-app:local&__rev_sig=${sig('primary', 'demo-app', 'local')}`,
      { headers: { 'Service-Worker': 'script' } },
    );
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

    // Suffix byte-range audio streaming (last 4 bytes of "RIFF0000WAVEfmt ") + artifact CSP
    const suffixRes = await fetch(`${primaryUrl}/__review/api/reviews/${encodeURIComponent(out.dirName)}/files/audio.wav`, {
      headers: { Range: 'bytes=-4' },
    });
    assert.equal(suffixRes.status, 206);
    assert.equal(await suffixRes.text(), 'fmt ');
    assert.equal(suffixRes.headers.get('content-type'), 'audio/wav');
    assert.ok((suffixRes.headers.get('content-security-policy') || '').includes("default-src 'none'"));

    // HTML/SVG review artifacts force Content-Disposition: attachment + sandbox CSP
    fs.writeFileSync(path.join(out.dir, 'poc.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const svgArtifact = await fetch(`${primaryUrl}/__review/api/reviews/${encodeURIComponent(out.dirName)}/files/poc.svg`);
    assert.equal(svgArtifact.status, 200);
    assert.ok((svgArtifact.headers.get('content-disposition') || '').startsWith('attachment;'));
    assert.ok((svgArtifact.headers.get('content-security-policy') || '').includes('sandbox'));

    // Token file is created with 0600 permissions
    const tokenStat = fs.statSync(path.join(tmpDir, '.review-studio-token'));
    assert.equal(tokenStat.mode & 0o777, 0o600);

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

  it('shell.js blocks //host iframe escape in route/buildFrameUrl and non-PNG capture URLs', async () => {
    const jsRes = await fetch(`${primaryUrl}/__review/assets/shell.js`);
    assert.equal(jsRes.status, 200);
    const src = await jsRes.text();

    // Extract and run the real helper functions and load/message wiring from shell.js in a clean VM context
    const fnBlock = [
      src.match(/function isSandboxedVariant[\s\S]*?\n\}/)?.[0],
      src.match(/function isSlotSandboxed[\s\S]*?\n\}/)?.[0],
      src.match(/function framePostOrigin[\s\S]*?\n\}/)?.[0],
      src.match(/function sanitizeRoutePath[\s\S]*?\n\}/)?.[0],
      src.match(/function buildFrameUrl[\s\S]*?\n\}/)?.[0],
      src.match(/function cancelPendingBridgeNav[\s\S]*?\n\}/)?.[0],
      src.match(/function scheduleBridgeFallback[\s\S]*?\n\}/)?.[0],
      src.match(/function loadFrame[\s\S]*?\n\}/)?.[0],
      src.match(/function reloadFrame[\s\S]*?\n\}/)?.[0],
      src.match(/framePrimary\.addEventListener\('load',[\s\S]*?\n\}\);/)?.[0],
      src.match(/frameCompare\.addEventListener\('load',[\s\S]*?\n\}\);/)?.[0],
      src.match(/window\.addEventListener\('message',[\s\S]*?\n\}\);/)?.[0],
      src.match(/function drawSnapToCanvas[\s\S]*?\n\}/)?.[0],
    ].join('\n');
    assert.ok(
      fnBlock.includes('sanitizeRoutePath') &&
        fnBlock.includes('buildFrameUrl') &&
        fnBlock.includes('cancelPendingBridgeNav') &&
        fnBlock.includes('scheduleBridgeFallback') &&
        fnBlock.includes('loadFrame') &&
        fnBlock.includes('reloadFrame') &&
        fnBlock.includes("framePrimary.addEventListener('load'") &&
        fnBlock.includes("window.addEventListener('message'") &&
        fnBlock.includes('drawSnapToCanvas'),
    );

    let imageLoaded = false;
    class FakeImage {
      set src(val) {
        imageLoaded = true;
        this._src = val;
        if (this.onload) this.onload();
      }
      get src() {
        return this._src;
      }
    }
    const posted = [];
    const listeners = { primary: {}, compare: {}, window: {} };
    const makeClassList = () => {
      const classes = new Set();
      return {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c),
      };
    };
    const fakeFramePrimary = {
      src: '',
      contentWindow: { postMessage: (msg, origin) => posted.push({ slot: 'primary', msg, origin }) },
      addEventListener: (ev, fn) => { listeners.primary[ev] = fn; },
    };
    const fakeFrameCompare = {
      src: '',
      contentWindow: { postMessage: (msg, origin) => posted.push({ slot: 'compare', msg, origin }) },
      addEventListener: (ev, fn) => { listeners.compare[ev] = fn; },
    };
    const primaryLoader = { classList: makeClassList() };
    const compareLoader = { classList: makeClassList() };
    const variants = [
      { id: 'inline', label: 'Inline', kind: 'html', baseline: true, primarySig: 'sig-inline-p', compareSig: 'sig-inline-c' },
      { id: 'dir', label: 'Directory', kind: 'dir', primarySig: 'sig-dir-p', compareSig: 'sig-dir-c' },
      { id: 'proxy', label: 'Proxy', kind: 'proxy', primarySig: 'sig-proxy-p', compareSig: 'sig-proxy-c' },
    ];
    const timers = new Map();
    let timerSeq = 0;
    const historyLog = [];
    const sandbox = {
      URL,
      Image: FakeImage,
      setTimeout: (fn) => {
        const id = ++timerSeq;
        timers.set(id, fn);
        return id;
      },
      clearTimeout: (id) => {
        timers.delete(id);
      },
      BOOT: { slug: 'demo-app', variants, previewOrigin: 'http://127.0.0.1:19434', compareOrigin: 'http://127.0.0.1:19436' },
      window: {
        location: { origin: 'http://127.0.0.1:19433' },
        addEventListener: (ev, fn) => { listeners.window[ev] = fn; },
      },
      slotOrigin: (slot) => (slot === 'compare' ? 'http://127.0.0.1:19436' : 'http://127.0.0.1:19434'),
      getVariant: (id) => variants.find((v) => v.id === id) || variants[0],
      activeVariantId: 'proxy',
      compareVariantId: 'inline',
      compareOn: false,
      currentRoute: '/',
      lastCompareRoute: '/',
      recording: false,
      paused: false,
      drawMode: false,
      pendingCaptures: new Map(),
      broadcastRecordingState() {},
      updateRouteDisplay(p) { sandbox.currentRoute = p; },
      recordRouteInHistory(p) { historyLog.push(p); },
      logEvent() {},
      framePrimary: fakeFramePrimary,
      frameCompare: fakeFrameCompare,
      primaryLabelEl: { textContent: '' },
      compareLabelEl: { textContent: '' },
      primaryLoader,
      compareLoader,
      frameReady: { primary: false, compare: false },
      expectedReplace: { primary: null, compare: null },
      loadedVariant: { primary: null, compare: null },
      pendingBridgeNav: { primary: null, compare: null },
      bridgeNavSeq: 0,
    };
    vm.runInNewContext(`${fnBlock}; this.exports = { sanitizeRoutePath, buildFrameUrl, loadFrame, reloadFrame, drawSnapToCanvas };`, sandbox);
    const { sanitizeRoutePath, buildFrameUrl, loadFrame, reloadFrame, drawSnapToCanvas } = sandbox.exports;

    // Plain-text/503 proxy error fires iframe load without ob-review-route: switching to dir must use direct iframe.src and clear loader
    loadFrame('primary', 'proxy', '/');
    assert.equal(primaryLoader.classList.contains('loading'), true);
    listeners.primary.load();
    assert.equal(primaryLoader.classList.contains('loading'), false);
    posted.length = 0;
    loadFrame('primary', 'dir', '/', { replace: true });
    assert.equal(posted.length, 0);
    assert.ok(fakeFramePrimary.src.includes('__rev_target=demo-app%3Adir'));
    listeners.window.message({
      source: fakeFramePrimary.contentWindow,
      origin: 'http://127.0.0.1:19434',
      data: { type: 'ob-review-route', path: '/', variantId: 'dir' },
    });
    listeners.primary.load();
    assert.equal(primaryLoader.classList.contains('loading'), false);

    // Switching between two compatible bridged frames uses bridge nav-replace and cancels fallback once ack arrives
    posted.length = 0;
    loadFrame('primary', 'proxy', '/about', { replace: true });
    assert.equal(posted.length, 1);
    assert.equal(posted[0].msg.type, 'ob-review-nav-replace');
    assert.equal(posted[0].origin, 'http://127.0.0.1:19434');
    assert.equal(timers.size, 1);
    listeners.window.message({
      source: fakeFramePrimary.contentWindow,
      origin: 'http://127.0.0.1:19434',
      data: { type: 'ob-review-ack', requestId: posted[0].msg.requestId },
    });
    assert.equal(timers.size, 0);

    // If that proxy navigation lands on a 503 plain-text page (load without ob-review-route), reload and tab switches use direct iframe.src
    listeners.primary.load();
    posted.length = 0;
    reloadFrame('primary', 'proxy');
    assert.equal(posted.length, 0);
    assert.ok(fakeFramePrimary.src.includes('__rev_target=demo-app%3Aproxy'));
    listeners.primary.load();
    posted.length = 0;
    loadFrame('primary', 'dir', '/', { replace: true });
    assert.equal(posted.length, 0);
    assert.ok(fakeFramePrimary.src.includes('__rev_target=demo-app%3Adir'));

    // If an in-iframe link silently lands on an unbridged page while frameReady was true, unacked nav-replace falls back to iframe.src
    listeners.window.message({
      source: fakeFramePrimary.contentWindow,
      origin: 'http://127.0.0.1:19434',
      data: { type: 'ob-review-route', path: '/', variantId: 'dir' },
    });
    posted.length = 0;
    fakeFramePrimary.src = 'http://127.0.0.1:19434/stale';
    loadFrame('primary', 'proxy', '/', { replace: true });
    assert.equal(posted.length, 1);
    assert.equal(timers.size, 1);
    // Simulate no ack from unbridged document: fallback timer fires and sets iframe.src directly
    const [fallbackFn] = timers.values();
    fallbackFn();
    assert.ok(fakeFramePrimary.src.includes('__rev_target=demo-app%3Aproxy'));

    // Switching out of a sandboxed inline HTML frame to a directory variant must set iframe.src directly (not postMessage)
    loadFrame('primary', 'inline', '/');
    listeners.window.message({
      source: fakeFramePrimary.contentWindow,
      origin: 'null',
      data: { type: 'ob-review-route', path: '/', variantId: 'inline' },
    });
    assert.ok(fakeFramePrimary.src.includes('/__review/render/demo-app/inline'));
    posted.length = 0;
    loadFrame('primary', 'dir', '/', { replace: true });
    assert.equal(posted.length, 0);
    assert.ok(fakeFramePrimary.src.includes('__rev_target=demo-app%3Adir'));

    // Compare mode with inline baseline + directory candidate: navigating candidate to /about.html must NOT reload inline or bounce candidate back to /
    sandbox.compareOn = true;
    sandbox.activeVariantId = 'dir';
    sandbox.compareVariantId = 'inline';
    sandbox.currentRoute = '/';
    sandbox.lastCompareRoute = '/';
    historyLog.length = 0;
    loadFrame('compare', 'inline', '/');
    const inlineSrcBefore = fakeFrameCompare.src;
    loadFrame('primary', 'dir', '/');
    const dirSrcBefore = fakeFramePrimary.src;
    posted.length = 0;
    listeners.window.message({
      source: fakeFramePrimary.contentWindow,
      origin: 'http://127.0.0.1:19434',
      data: { type: 'ob-review-route', path: '/about.html', variantId: 'dir' },
    });
    assert.equal(sandbox.currentRoute, '/about.html');
    assert.deepEqual(historyLog, ['/about.html']);
    assert.equal(fakeFrameCompare.src, inlineSrcBefore);
    assert.equal(posted.length, 0);

    // Inline baseline reporting / (e.g. after Compare opens while candidate is on /about.html) must NOT reset candidate or route display
    listeners.window.message({
      source: fakeFrameCompare.contentWindow,
      origin: 'null',
      data: { type: 'ob-review-route', path: '/', variantId: 'inline' },
    });
    assert.equal(sandbox.currentRoute, '/about.html');
    assert.deepEqual(historyLog, ['/about.html']);
    assert.equal(fakeFramePrimary.src, dirSrcBefore);
    assert.equal(posted.length, 0);

    // Compare mode with two routable variants (proxy baseline + dir candidate) still syncs routes between panes
    sandbox.compareVariantId = 'proxy';
    loadFrame('compare', 'proxy', '/');
    listeners.window.message({
      source: fakeFrameCompare.contentWindow,
      origin: 'http://127.0.0.1:19436',
      data: { type: 'ob-review-route', path: '/', variantId: 'proxy' },
    });
    sandbox.lastCompareRoute = '/';
    posted.length = 0;
    listeners.window.message({
      source: fakeFramePrimary.contentWindow,
      origin: 'http://127.0.0.1:19434',
      data: { type: 'ob-review-route', path: '/pricing', variantId: 'dir' },
    });
    assert.equal(sandbox.currentRoute, '/pricing');
    assert.equal(posted.length, 1);
    assert.equal(posted[0].slot, 'compare');
    assert.equal(posted[0].msg.type, 'ob-review-nav-replace');
    assert.ok(posted[0].msg.url.includes('/pricing'));
    sandbox.compareOn = false;

    assert.equal(sanitizeRoutePath('//evil.com/phish'), '/');
    assert.equal(sanitizeRoutePath('//127.0.0.1:19433/__review'), '/');
    assert.equal(sanitizeRoutePath('/\\evil.com'), '/');
    assert.equal(sanitizeRoutePath('/__review/api/targets'), '/');
    assert.equal(sanitizeRoutePath('/__review/render/sample/page/~0123456789abcdef0123456789abcdef/'), '/');
    assert.equal(sanitizeRoutePath('/pricing?plan=pro#top'), '/pricing?plan=pro#top');

    const safeUrl1 = buildFrameUrl({ id: 'local', kind: 'proxy' }, 'primary', '//evil.com/steal');
    assert.equal(new URL(safeUrl1).origin, 'http://127.0.0.1:19434');
    assert.equal(new URL(safeUrl1).pathname, '/');

    const safeUrl2 = buildFrameUrl({ id: 'local', kind: 'proxy' }, 'primary', '//127.0.0.1:19433/__review');
    assert.equal(new URL(safeUrl2).origin, 'http://127.0.0.1:19434');
    assert.equal(new URL(safeUrl2).pathname, '/');

    const directUrl = new URL(buildFrameUrl({ id: 'email', kind: 'file', primarySig: 'sig-123' }, 'primary', '/'));
    assert.equal(directUrl.pathname, '/__review/render/demo-app/email/~sig-123/');
    assert.equal(directUrl.searchParams.get('__rev_target'), 'demo-app:email');
    const htmlUrl = new URL(buildFrameUrl({ id: 'draft', kind: 'html', primarySig: 'sig-456' }, 'primary', '/'));
    assert.equal(htmlUrl.pathname, '/__review/render/demo-app/draft');
    assert.equal(htmlUrl.searchParams.get('__rev_sig'), 'sig-456');

    // Non-PNG data URLs and http URLs must never instantiate/load an Image in drawSnapToCanvas
    imageLoaded = false;
    await drawSnapToCanvas({ drawImage() {} }, { pngDataUrl: 'http://127.0.0.1:19433/__review/api/targets' }, 0, 0, 100, 100);
    assert.equal(imageLoaded, false);
    await drawSnapToCanvas({ drawImage() {} }, { pngDataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' }, 0, 0, 100, 100);
    assert.equal(imageLoaded, false);

    await drawSnapToCanvas({ drawImage() {} }, { pngDataUrl: `data:image/png;base64,${TINY_PNG_B64}` }, 0, 0, 100, 100);
    assert.equal(imageLoaded, true);

    // iframe-bridge.js cleanPath strips signed /__review/render/.../~<sig>/ paths and __rev_* query params
    const bridgeRes = await fetch(`${previewUrl}/__review/iframe-bridge.js`);
    assert.equal(bridgeRes.status, 200);
    const bridgeSrc = await bridgeRes.text();
    const cleanPathFn = bridgeSrc.match(/function cleanPath\(\)[\s\S]*?\n  \}/)?.[0];
    assert.ok(cleanPathFn);
    const runCleanPath = (href) => {
      const ctx = { URL, window: { location: { href } } };
      vm.runInNewContext(`${cleanPathFn}; this.result = cleanPath();`, ctx);
      return ctx.result;
    };
    assert.equal(
      runCleanPath('http://127.0.0.1:19434/__review/render/sample/page/~0123456789abcdef0123456789abcdef/?slot=primary'),
      '/',
    );
    assert.equal(
      runCleanPath('http://127.0.0.1:19434/__review/render/sample/page/~0123456789abcdef0123456789abcdef/#section-2'),
      '/#section-2',
    );
    assert.equal(
      runCleanPath('http://127.0.0.1:19434/pricing?__rev_target=a:b&__rev_sig=deadbeef&plan=pro'),
      '/pricing?plan=pro',
    );
  });

  it('respects REVIEW_WEBHOOK_FORMAT env var when server webhookFormat option is omitted', async () => {
    const prev = process.env.REVIEW_WEBHOOK_FORMAT;
    process.env.REVIEW_WEBHOOK_FORMAT = 'openbot';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-env-fmt-'));
    try {
      const s = createReviewStudioServer({ dataDir: dir });
      assert.equal(s.hooks.webhookFormat, 'openbot');
    } finally {
      if (prev === undefined) delete process.env.REVIEW_WEBHOOK_FORMAT;
      else process.env.REVIEW_WEBHOOK_FORMAT = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves non-default HTTPS control-plane port in iframe bridge shellOrigin', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-https-port-'));
    try {
      const s = createReviewStudioServer({
        dataDir: dir,
        initialTargets: {
          default: 't',
          targets: { t: { title: 'T', variants: [{ id: 'v', label: 'V', html: '<p>hi</p>' }] } },
        },
      });

      // Control plane accessed behind TLS proxy on custom port 9443
      const shellRes = await s.app.request('http://127.0.0.1:19433/__review/p/t', {
        headers: { Host: 'localhost:9443', 'X-Forwarded-Proto': 'https' },
      });
      assert.equal(shellRes.status, 200);

      const previewSig = encodeURIComponent(s.signPreviewTarget('primary', 't', 'v'));
      const previewRes = await s.previewApp.request(`http://127.0.0.1:19434/__review/render/t/v?__rev_sig=${previewSig}`, {
        headers: { Host: 'localhost:8443', 'X-Forwarded-Proto': 'https' },
      });
      assert.equal(previewRes.status, 200);
      assert.ok((await previewRes.text()).includes('"shellOrigin":"https://localhost:9443"'));

      // Switching back to default HTTPS port 443 resets shellOrigin to https://localhost
      await s.app.request('http://127.0.0.1:19433/__review/p/t', {
        headers: { Host: 'localhost:443', 'X-Forwarded-Proto': 'https' },
      });
      const defaultRes = await s.previewApp.request(`http://127.0.0.1:19434/__review/render/t/v?__rev_sig=${previewSig}`, {
        headers: { Host: 'localhost:8443', 'X-Forwarded-Proto': 'https' },
      });
      assert.ok((await defaultRes.text()).includes('"shellOrigin":"https://localhost"'));

      // Explicit httpsPort option works even before any shell request
      const explicit = createReviewStudioServer({
        dataDir: dir,
        httpsPort: 9443,
        initialTargets: {
          default: 't',
          targets: { t: { title: 'T', variants: [{ id: 'v', label: 'V', html: '<p>hi</p>' }] } },
        },
      });
      const expSig = encodeURIComponent(explicit.signPreviewTarget('primary', 't', 'v'));
      const expRes = await explicit.previewApp.request(`http://127.0.0.1:19434/__review/render/t/v?__rev_sig=${expSig}`, {
        headers: { Host: 'localhost:8443', 'X-Forwarded-Proto': 'https' },
      });
      assert.ok((await expRes.text()).includes('"shellOrigin":"https://localhost:9443"'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
