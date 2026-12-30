import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildSafeUpstreamUrl,
  injectBridge,
  mimeForPath,
  renderLocalFileAsHtml,
  wrapMarkdownDocument,
} from '../src/core/renderer.mjs';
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

    const vite = buildSafeUpstreamUrl(base, '/src/App.svelte', '?svelte&type=style&lang.css&__rev_target=a:b');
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
});
