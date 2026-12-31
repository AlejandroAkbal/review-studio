import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HookRunner } from '../src/core/hooks.mjs';

describe('HookRunner webhook security & config resolution', () => {
  it('blocks metadata webhook URLs and 3xx redirects without following them, while allowing loopback', async () => {
    let redirectTargetHit = false;
    const received = [];
    const srv = http.createServer((req, res) => {
      if (req.url === '/ok') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          received.push({ headers: req.headers, body: Buffer.concat(chunks) });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
        });
        return;
      }
      if (req.url === '/redir') {
        res.writeHead(307, { Location: `http://127.0.0.1:${srv.address().port}/never-hit` });
        res.end();
        return;
      }
      if (req.url === '/never-hit') {
        redirectTargetHit = true;
        res.writeHead(200);
        res.end('hit');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;

    try {
      const metaRunner = new HookRunner({ webhookUrl: 'http://169.254.169.254/latest/meta-data/' });
      const metaRes = await metaRunner.deliverWebhook({ reviewId: 'r1' });
      assert.equal(metaRes.sent, false);
      assert.equal(metaRes.reason, 'blocked_url');

      const ipv6MetaRunner = new HookRunner({ webhookUrl: 'http://[::ffff:100.100.100.200]/hook' });
      const ipv6MetaRes = await ipv6MetaRunner.deliverWebhook({ reviewId: 'r2' });
      assert.equal(ipv6MetaRes.sent, false);
      assert.equal(ipv6MetaRes.reason, 'blocked_url');

      const redirRunner = new HookRunner({ webhookUrl: `http://127.0.0.1:${port}/redir` });
      const redirRes = await redirRunner.deliverWebhook({ reviewId: 'r3' });
      assert.equal(redirRes.sent, false);
      assert.equal(redirRes.status, 307);
      assert.equal(redirRes.reason, 'redirect_blocked');
      assert.equal(redirectTargetHit, false);

      const okRunner = new HookRunner({
        webhookUrl: `http://127.0.0.1:${port}/ok`,
        webhookSecret: 'hook-secret',
      });
      const okRes = await okRunner.deliverWebhook(
        { reviewId: 'r4' },
        { webhook: { url: `http://127.0.0.1:${port}/ok`, eventType: 'custom.event' } },
      );
      assert.equal(okRes.sent, true);
      assert.equal(received.length, 1);
      const parsed = JSON.parse(received[0].body.toString('utf8'));
      assert.equal(parsed.event, 'custom.event');
      const ts = received[0].headers['x-review-studio-timestamp'];
      const deliveryId = received[0].headers['x-review-studio-delivery-id'];
      const expected = `sha256=${crypto
        .createHmac('sha256', 'hook-secret')
        .update(`${ts}.${deliveryId}.`, 'utf8')
        .update(received[0].body)
        .digest('hex')}`;
      assert.equal(received[0].headers['x-review-studio-signature'], expected);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });

  it('preserves CLI/env secret and secretPath when partial webhook.json omits them and logs parse errors', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-hooks-'));
    const deliveries = [];
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        deliveries.push({ headers: req.headers, body: Buffer.concat(chunks) });
        res.writeHead(200);
        res.end('ok');
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${srv.address().port}/hook`;
    try {
      const cfgPath = path.join(dir, 'webhook.json');
      const secretPath = path.join(dir, 'secret.txt');
      fs.writeFileSync(secretPath, 'from-secret-file\n');
      fs.writeFileSync(cfgPath, JSON.stringify({ url }));

      const withSecret = new HookRunner({ webhookConfigPath: cfgPath, webhookSecret: 'env-secret' });
      const res1 = await withSecret.deliverWebhook({ reviewId: 'partial-1' });
      assert.equal(res1.sent, true);
      const d1 = deliveries[0];
      const sig1 = `sha256=${crypto
        .createHmac('sha256', 'env-secret')
        .update(`${d1.headers['x-review-studio-timestamp']}.${d1.headers['x-review-studio-delivery-id']}.`, 'utf8')
        .update(d1.body)
        .digest('hex')}`;
      assert.equal(d1.headers['x-review-studio-signature'], sig1);

      const withSecretPath = new HookRunner({ webhookConfigPath: cfgPath, webhookSecretPath: secretPath });
      const res2 = await withSecretPath.deliverWebhook({ reviewId: 'partial-2' });
      assert.equal(res2.sent, true);
      const d2 = deliveries[1];
      const sig2 = `sha256=${crypto
        .createHmac('sha256', 'from-secret-file')
        .update(`${d2.headers['x-review-studio-timestamp']}.${d2.headers['x-review-studio-delivery-id']}.`, 'utf8')
        .update(d2.body)
        .digest('hex')}`;
      assert.equal(d2.headers['x-review-studio-signature'], sig2);

      fs.writeFileSync(cfgPath, '{invalid json');
      const errors = [];
      const origErr = console.error;
      console.error = (...args) => errors.push(args.join(' '));
      try {
        const broken = new HookRunner({ webhookConfigPath: cfgPath });
        const res3 = await broken.deliverWebhook({ reviewId: 'broken-cfg' });
        assert.equal(res3.sent, false);
        assert.equal(res3.reason, 'not_configured');
      } finally {
        console.error = origErr;
      }
      assert.ok(errors.some((line) => line.includes('failed to parse webhook config')));
    } finally {
      await new Promise((r) => srv.close(r));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
