import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildSafeUpstreamUrl,
  injectBridge,
  isPathInsideDir,
  mimeForPath,
  renderLocalFileAsHtml,
  renderVariantResponse,
  wrapMarkdownDocument,
} from '../src/core/renderer.mjs';
import http from 'node:http';
import { Hono } from 'hono';
import { parseByteRange } from '../src/server/app.mjs';

describe('renderer, URL safety & MIME/range helpers', () => {
  it('renders Markdown safely with raw HTML escaped', () => {
    const html = wrapMarkdownDocument('# Title\n\n<script>alert(1)</script>\n\n**Bold**', 'Copy Test');
    assert.ok(html.includes('<h1>Title</h1>'));
    assert.ok(html.includes('<strong>Bold</strong>'));
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  });

  it('prevents //host SSRF bypass and preserves valueless Vite query flags in buildSafeUpstreamUrl', () => {
    const base = new URL('http://127.0.0.1:3000');
    const safe = buildSafeUpstreamUrl(base, '//169.254.169.254/latest/meta-data/', '?__rev_target=a:b&x=1');
    assert.equal(safe.origin, 'http://127.0.0.1:3000');
    assert.equal(safe.pathname, '/169.254.169.254/latest/meta-data/');
    assert.equal(safe.search, '?x=1');

    const vite = buildSafeUpstreamUrl(base, '/src/App.svelte', '?svelte&type=style&lang.css&__rev_target=a:b&__rev_sig=deadbeef');
    assert.equal(vite.search, '?svelte&type=style&lang.css');
  });

  it('strips meta CSP tags and injects bridge, theme, custom CSS, and JS cleanly', () => {
    const src = '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'"><title>Hi</title></head><body><main>Ok</main></body></html>';
    const out = injectBridge(src, {
      slot: 'primary',
      slug: 'demo',
      variantId: 'v1',
      shellOrigin: 'http://127.0.0.1:19433',
      theme: 'dark',
      injectCss: 'body { outline: 1px solid red; }',
      injectJs: 'window.__DEMO__ = true;',
    });
    assert.ok(!out.includes('Content-Security-Policy'));
    assert.ok(out.includes('data-theme="dark"'));
    assert.ok(out.includes('data-review-studio-css'));
    assert.ok(out.includes('data-review-studio-js'));
    assert.ok(out.includes('/__review/iframe-bridge.js'));
  });

  it('maps audio, video, wasm, pdf, and avif MIME types and handles suffix byte ranges', () => {
    assert.equal(mimeForPath('audio.m4a'), 'audio/mp4');
    assert.equal(mimeForPath('audio.ogg'), 'audio/ogg');
    assert.equal(mimeForPath('audio.wav'), 'audio/wav');
    assert.equal(mimeForPath('doc.pdf'), 'application/pdf');
    assert.equal(mimeForPath('img.avif'), 'image/avif');
    assert.deepEqual(parseByteRange('bytes=-5', 20), { start: 15, end: 19 });
    assert.deepEqual(parseByteRange('bytes=0-3', 20), { start: 0, end: 3 });
    assert.deepEqual(parseByteRange('bytes=50-60', 20), { invalid: true });
  });

  it('wraps SVG files in an inspectable image canvas', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-render-'));
    try {
      const svgPath = path.join(dir, 'badge.svg');
      fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>');
      const html = renderLocalFileAsHtml(svgPath, 'Badge');
      assert.ok(html.includes('data:image/svg+xml;base64,'));
      assert.ok(html.includes('id="artifact-image"'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles uppercase </HEAD>/</BODY> tags and $ replacement sequences in theme', () => {
    const src = '<!doctype html><HTML><HEAD><TITLE>Hi</TITLE></HEAD><BODY><main>Ok</main></BODY></HTML>';
    const out = injectBridge(src, {
      slot: 'primary',
      slug: 'demo',
      variantId: 'v1',
      shellOrigin: 'http://127.0.0.1:19433',
      theme: 'dark-$$-$`-$1',
      injectCss: 'body { color: red; }',
    });
    assert.ok(out.includes('data-theme="dark-$$-$`-$1"'));
    assert.ok(out.indexOf('data-review-studio-css') < out.indexOf('</HEAD>'));
    assert.ok(out.indexOf('/__review/iframe-bridge.js') < out.indexOf('</BODY>'));
  });

  it('detects paths inside symlinked ancestor directories via isPathInsideDir', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-inside-'));
    const realData = path.join(base, 'real-data');
    const linkData = path.join(base, 'link-data');
    fs.mkdirSync(realData);
    fs.symlinkSync(realData, linkData);
    try {
      assert.equal(isPathInsideDir(realData, path.join(linkData, 'nested/future-file.txt')), true);
      assert.equal(isPathInsideDir(realData, path.join(base, 'outside/file.txt')), false);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('guards dir SPA fallback, scrubs proxy headers while keeping variant headers, blocks unsafe Location, and handles HTTP 205', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-dir-fallback-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-dir-outside-'));
    fs.writeFileSync(path.join(dir, '.env'), 'SECRET=1');
    fs.writeFileSync(path.join(outside, 'secret.html'), '<h1>Secret</h1>');

    let receivedHeaders = null;
    const srv = http.createServer((req, res) => {
      if (req.url === '/echo') {
        receivedHeaders = req.headers;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/redir-double-slash') {
        res.writeHead(302, { Location: `http://127.0.0.1:${srv.address().port}//evil.com/phish` });
        res.end();
        return;
      }
      if (req.url === '/redir-proto-rel') {
        res.writeHead(302, { Location: '//evil.com/phish' });
        res.end();
        return;
      }
      if (req.url === '/redir-js') {
        res.writeHead(302, { Location: 'javascript:alert(1)' });
        res.end();
        return;
      }
      if (req.url === '/reset') {
        res.writeHead(205);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;

    try {
      const app = new Hono();
      app.all('/dir-dot/*', (c) =>
        renderVariantResponse({
          c,
          resolved: { slug: 's', target: { title: 'T' }, variant: { id: 'v', label: 'V', kind: 'dir', dir, entry: '.env' } },
          slot: 'primary',
          shellOrigin: 'http://127.0.0.1:19433',
        }),
      );
      app.all('/dir-escape/*', (c) =>
        renderVariantResponse({
          c,
          resolved: {
            slug: 's',
            target: { title: 'T' },
            variant: { id: 'v', label: 'V', kind: 'dir', dir, entry: path.relative(dir, path.join(outside, 'secret.html')) },
          },
          slot: 'primary',
          shellOrigin: 'http://127.0.0.1:19433',
        }),
      );
      app.all('/*', (c) =>
        renderVariantResponse({
          c,
          resolved: {
            slug: 's',
            target: { title: 'T' },
            variant: {
              id: 'v',
              label: 'V',
              kind: 'proxy',
              url: `http://127.0.0.1:${port}`,
              headers: { 'X-Custom-Variant': 'kept', 'X-Forwarded-For': 'explicit-override' },
            },
          },
          slot: 'primary',
          shellOrigin: 'http://127.0.0.1:19433',
        }),
      );

      const dotRes = await app.request('http://127.0.0.1/dir-dot/nonexistent');
      assert.equal(dotRes.status, 403);
      const escRes = await app.request('http://127.0.0.1/dir-escape/nonexistent');
      assert.equal(escRes.status, 403);

      const echoRes = await app.request('http://127.0.0.1/echo', {
        headers: {
          Connection: 'x-hop-custom',
          'X-Hop-Custom': 'should-strip',
          'X-Forwarded-Host': 'evil.local',
          'X-Forwarded-Proto': 'https',
          Forwarded: 'for=1.2.3.4',
          'Tailscale-User-Login': 'alice@example.test',
          'X-Webauth-User': 'alice',
          'X-Review-Studio-Token': 'secret-token',
        },
      });
      assert.equal(echoRes.status, 200);
      assert.equal(receivedHeaders['x-hop-custom'], undefined);
      assert.equal(receivedHeaders['x-forwarded-host'], undefined);
      assert.equal(receivedHeaders['x-forwarded-proto'], undefined);
      assert.equal(receivedHeaders.forwarded, undefined);
      assert.equal(receivedHeaders['tailscale-user-login'], undefined);
      assert.equal(receivedHeaders['x-webauth-user'], undefined);
      assert.equal(receivedHeaders['x-review-studio-token'], undefined);
      assert.equal(receivedHeaders['x-custom-variant'], 'kept');
      assert.equal(receivedHeaders['x-forwarded-for'], 'explicit-override');

      const dsRes = await app.request('http://127.0.0.1/redir-double-slash');
      assert.equal(dsRes.status, 302);
      assert.equal(dsRes.headers.get('location'), '/evil.com/phish');

      const prRes = await app.request('http://127.0.0.1/redir-proto-rel');
      assert.equal(prRes.status, 302);
      assert.equal(prRes.headers.get('location'), null);

      const jsRes = await app.request('http://127.0.0.1/redir-js');
      assert.equal(jsRes.status, 302);
      assert.equal(jsRes.headers.get('location'), null);

      const r205 = await app.request('http://127.0.0.1/reset');
      assert.equal(r205.status, 205);
    } finally {
      await new Promise((r) => srv.close(r));
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
