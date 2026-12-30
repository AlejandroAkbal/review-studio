import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  TargetStore,
  assertPathInside,
  hasDotSegment,
  redactTargetForApi,
  safeJsonForScript,
  sanitizeSlug,
  validateUpstreamUrl,
} from '../src/core/config.mjs';
import { parseArgs } from '../src/cli.mjs';

describe('config, CLI parsing & security guards', () => {
  it('sanitizes slugs safely without .. traversal', () => {
    assert.equal(sanitizeSlug('my-app_v2.1'), 'my-app_v2.1');
    assert.equal(sanitizeSlug('../../../etc/passwd'), 'etc-passwd');
    assert.equal(sanitizeSlug('..', 'fallback'), 'fallback');
    assert.equal(sanitizeSlug('   ', 'fallback'), 'fallback');
  });

  it('blocks cloud metadata including IPv4-mapped IPv6 and trailing dots', () => {
    assert.throws(() => validateUpstreamUrl('http://169.254.169.254/latest/meta-data/'), /metadata/i);
    assert.throws(() => validateUpstreamUrl('http://[::ffff:169.254.169.254]/latest/meta-data/'), /metadata/i);
    assert.throws(() => validateUpstreamUrl('http://metadata.google.internal./'), /metadata/i);
    assert.throws(() => validateUpstreamUrl('file:///etc/passwd'), /protocol/i);
    assert.throws(() => validateUpstreamUrl('https://example.com', { allowRemote: false }), /Remote upstream disabled/i);
    assert.equal(validateUpstreamUrl('http://127.0.0.1:3000', { allowRemote: false }).hostname, '127.0.0.1');
  });

  it('prevents lexical and symlink path traversal and detects dotfiles', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-path-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-outside-'));
    try {
      const secret = path.join(outside, 'secret.txt');
      fs.writeFileSync(secret, 'top-secret');
      fs.symlinkSync(secret, path.join(root, 'escape-link'));

      assert.equal(assertPathInside(root, 'sub/file.txt'), path.join(root, 'sub/file.txt'));
      assert.throws(() => assertPathInside(root, '../secret.txt'), /escapes/i);
      assert.throws(() => assertPathInside(root, '/etc/passwd'), /escapes/i);
      assert.throws(() => assertPathInside(root, 'escape-link'), /Symlink escapes/i);
      assert.equal(hasDotSegment('.env'), true);
      assert.equal(hasDotSegment('sub/.git/config'), true);
      assert.equal(hasDotSegment('assets/app.css'), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('escapes closing script tags in JSON boot payloads', () => {
    const out = safeJsonForScript({ title: '</script><script>alert(1)</script>' });
    assert.ok(!out.includes('</script>'));
    assert.equal(JSON.parse(out).title, '</script><script>alert(1)</script>');
  });

  it('parses CLI boolean flags without swallowing positionals and collects repeated flags', () => {
    const parsed = parseArgs(['serve', '--no-remote', 'http://127.0.0.1:3000', '--plugin=a.mjs', '--plugin=b.mjs']);
    assert.deepEqual(parsed.positionals, ['serve', 'http://127.0.0.1:3000']);
    assert.equal(parsed.flags['no-remote'], true);
    assert.deepEqual(parsed.flags.plugin, ['a.mjs', 'b.mjs']);
  });

  it('supports atomic CRUD, preserves privileged fields, and redacts secrets', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-targets-'));
    try {
      const store = new TargetStore({ targetsPath: path.join(dir, 'targets.json') });
      const res = store.upsert('email-draft', {
        title: 'Launch Email',
        kind: 'email',
        onReviewCmd: 'echo hi',
        webhook: { url: 'http://127.0.0.1:9/hook', secret: 'super-secret' },
        viewports: [{ label: 'Mobile', width: 375 }, { label: 'Email', width: 600 }],
        checklist: ['Check dark mode', 'Verify CTA link'],
        variants: [
          { id: 'v1', label: 'Draft', html: '<h1>Hello</h1>', headers: { Authorization: 'Bearer tok' } },
          { id: 'copy', label: 'Copy', markdown: '# Hello\n\nBody text' },
        ],
      }, { setDefault: true, allowPrivileged: true });

      assert.equal(res.slug, 'email-draft');
      assert.equal(res.target.onReviewCmd, 'echo hi');

      const redacted = redactTargetForApi(res.target);
      assert.equal(redacted.onReviewCmd, undefined);
      assert.equal(redacted.webhook, undefined);
      assert.equal(redacted.variants[0].headers, undefined);

      // Non-privileged update preserves existing config-only webhook/onReviewCmd
      const updated = store.upsert('email-draft', {
        title: 'Launch Email v2',
        onReviewCmd: 'rm -rf /',
        variants: [{ id: 'v1', label: 'Draft', html: '<h1>Updated</h1>' }],
      }, { allowPrivileged: false });
      assert.equal(updated.target.onReviewCmd, 'echo hi');

      const reloaded = new TargetStore({ targetsPath: path.join(dir, 'targets.json') });
      assert.equal(reloaded.resolveVariantExact('email-draft', 'missing'), null);
      assert.equal(reloaded.remove('email-draft'), true);
      assert.equal(reloaded.getExactTarget('email-draft'), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
