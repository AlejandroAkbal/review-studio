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

  it('blocks cloud metadata IPv4/IPv6 embedded forms, link-local, trailing dots, and URL credentials', () => {
    assert.throws(() => validateUpstreamUrl('http://169.254.169.254/latest/meta-data/'), /metadata/i);
    assert.throws(() => validateUpstreamUrl('http://100.100.100.200/latest/meta-data/'), /metadata/i);
    assert.throws(() => validateUpstreamUrl('http://[::ffff:169.254.169.254]/latest/meta-data/'), /metadata/i);
    assert.throws(() => validateUpstreamUrl('http://[::ffff:100.100.100.200]/'), /metadata/i);
    assert.throws(() => validateUpstreamUrl('http://[::a9fe:a9fe]/'), /metadata/i);
    assert.throws(() => validateUpstreamUrl('http://[::169.254.169.254]/'), /metadata/i);
    assert.throws(() => validateUpstreamUrl('http://[64:ff9b::169.254.169.254]/'), /metadata/i);
    assert.throws(() => validateUpstreamUrl('http://[64:ff9b::a9fe:a9fe]/'), /metadata/i);
    assert.throws(() => validateUpstreamUrl('http://[::ffff:0:169.254.169.254]/'), /metadata/i);
    assert.throws(() => validateUpstreamUrl('http://[fe80::1]/'), /metadata/i);
    assert.throws(() => validateUpstreamUrl('http://[fd00:ec2::254]/'), /metadata/i);
    assert.throws(() => validateUpstreamUrl('http://[fd00:0ec2:0:0:0:0:0:0254]/'), /metadata/i);
    assert.throws(() => validateUpstreamUrl('http://metadata.google.internal./'), /metadata/i);
    assert.throws(() => validateUpstreamUrl('http://user:pass@127.0.0.1:3000/'), /credentials/i);
    assert.throws(() => validateUpstreamUrl('http://token@127.0.0.1:3000/'), /credentials/i);
    assert.throws(() => validateUpstreamUrl('file:///etc/passwd'), /protocol/i);
    assert.throws(() => validateUpstreamUrl('https://example.com', { allowRemote: false }), /Remote upstream disabled/i);
    assert.throws(() => validateUpstreamUrl('http://127.evil.example', { allowRemote: false }), /Remote upstream disabled/i);
    assert.equal(validateUpstreamUrl('http://127.0.0.1:3000', { allowRemote: false }).hostname, '127.0.0.1');
    assert.equal(validateUpstreamUrl('http://[::1]:3000', { allowRemote: false }).hostname, '[::1]');
  });

  it('prevents lexical, existing symlink, symlinked ancestor, and dangling symlink traversal and detects dotfiles', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-path-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-outside-'));
    try {
      const secret = path.join(outside, 'secret.txt');
      fs.writeFileSync(secret, 'top-secret');
      fs.symlinkSync(secret, path.join(root, 'escape-link'));
      fs.symlinkSync(outside, path.join(root, 'escape-dir'));
      fs.symlinkSync(path.join(outside, 'does-not-exist.txt'), path.join(root, 'dangling-link'));

      assert.equal(assertPathInside(root, 'sub/file.txt'), path.join(root, 'sub/file.txt'));
      assert.throws(() => assertPathInside(root, '../secret.txt'), /escapes/i);
      assert.throws(() => assertPathInside(root, '/etc/passwd'), /escapes/i);
      assert.throws(() => assertPathInside(root, 'escape-link'), /Symlink escapes/i);
      assert.throws(() => assertPathInside(root, 'escape-dir/new-file.txt'), /Symlink escapes/i);
      assert.throws(() => assertPathInside(root, 'dangling-link'), /Symlink escapes/i);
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

  it('enforces allowRemote on upsert, validates entry/headers, preserves webhook.eventType, and strips URL creds on redact', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-targets-hard-'));
    try {
      const localOnly = new TargetStore({ targetsPath: path.join(dir, 'targets.json'), allowRemote: false });
      assert.throws(
        () => localOnly.upsert('remote', { variants: [{ id: 'v1', label: 'Remote', url: 'https://example.com' }] }),
        /Remote upstream disabled/i,
      );
      assert.doesNotThrow(() =>
        localOnly.upsert('local', { variants: [{ id: 'v1', label: 'Local', url: 'http://127.0.0.1:4000' }] }),
      );

      assert.throws(
        () => localOnly.upsert('bad-entry', { variants: [{ id: 'v1', label: 'Dir', dir, entry: '.env' }] }),
        /Invalid entry path/i,
      );
      assert.throws(
        () => localOnly.upsert('bad-entry2', { variants: [{ id: 'v1', label: 'Dir', dir, entry: '../secret.html' }] }),
        /Invalid entry path/i,
      );
      assert.throws(
        () => localOnly.upsert('bad-hdr', { variants: [{ id: 'v1', label: 'H', html: '<p>x</p>', headers: { 'Bad Header': '1' } }] }),
        /Invalid header name/i,
      );
      assert.throws(
        () => localOnly.upsert('bad-hdr2', { variants: [{ id: 'v1', label: 'H', html: '<p>x</p>', headers: { 'X-Test': 'a\r\nb' } }] }),
        /Invalid header value/i,
      );

      const withEvt = localOnly.upsert('evt', {
        webhook: { url: 'http://127.0.0.1:9999/hook', eventType: 'custom.review' },
        variants: [{ id: 'v1', label: 'Ok', html: '<p>ok</p>' }],
      }, { allowPrivileged: true });
      assert.equal(withEvt.target.webhook.eventType, 'custom.review');

      const redacted = redactTargetForApi({
        title: 'Creds',
        variants: [{ id: 'v1', label: 'U', kind: 'proxy', url: 'https://alice:s3cret@example.com/app' }],
      });
      assert.equal(redacted.variants[0].url, 'https://example.com/app');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
