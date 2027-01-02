import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HookRunner } from '../src/core/hooks.mjs';

async function createWebhookServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(200);
      res.end('ok');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    requests,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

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

  it('routes bySlug before byChannelId and the flat webhook default', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-hooks-'));
    const server = await createWebhookServer();
    try {
      const cfgPath = path.join(dir, 'webhook.json');
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          url: `${server.url}/default`,
          secret: 'global-secret',
          byChannelId: { 'channel-a': { url: `${server.url}/channel`, secret: 'channel-secret' } },
          bySlug: { 'app-a': { url: `${server.url}/slug`, secret: 'slug-secret', format: 'openbot', eventType: 'slug.review' } },
        }),
      );

      const runner = new HookRunner({ webhookConfigPath: cfgPath });
      const result = await runner.deliverWebhook({ reviewId: 'slug-route', slug: 'app-a', channelId: 'channel-a' });

      assert.equal(result.sent, true);
      assert.equal(server.requests.length, 1);
      assert.equal(server.requests[0].path, '/slug');
      assert.equal(JSON.parse(server.requests[0].body).type, 'slug.review');
    } finally {
      await server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('routes byChannelId using the payload channelId', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-hooks-'));
    const server = await createWebhookServer();
    try {
      const cfgPath = path.join(dir, 'webhook.json');
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          url: `${server.url}/default`,
          byChannelId: { 'channel-b': { url: `${server.url}/channel` } },
        }),
      );

      const runner = new HookRunner({ webhookConfigPath: cfgPath });
      const result = await runner.deliverWebhook({ reviewId: 'channel-route', channelId: 'channel-b' });

      assert.equal(result.sent, true);
      assert.equal(server.requests.length, 1);
      assert.equal(server.requests[0].path, '/channel');
    } finally {
      await server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps target.webhook above file routes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-hooks-'));
    const server = await createWebhookServer();
    try {
      const cfgPath = path.join(dir, 'webhook.json');
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          url: `${server.url}/default`,
          bySlug: { 'app-c': { url: `${server.url}/slug` } },
          byChannelId: { 'channel-c': { url: `${server.url}/channel` } },
        }),
      );

      const runner = new HookRunner({ webhookConfigPath: cfgPath });
      const result = await runner.deliverWebhook(
        { reviewId: 'target-route', slug: 'app-c', channelId: 'channel-c' },
        { webhook: { url: `${server.url}/target`, secret: 'target-secret' } },
      );

      assert.equal(result.sent, true);
      assert.equal(server.requests.length, 1);
      assert.equal(server.requests[0].path, '/target');
    } finally {
      await server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not reuse the flat secret for a route with a different URL', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-hooks-'));
    const server = await createWebhookServer();
    try {
      const cfgPath = path.join(dir, 'webhook.json');
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          url: `${server.url}/default`,
          secret: 'global-secret',
          bySlug: { isolated: { url: `${server.url}/isolated` } },
        }),
      );

      const runner = new HookRunner({ webhookConfigPath: cfgPath });
      const result = await runner.deliverWebhook({ reviewId: 'secret-isolation', slug: 'isolated' });

      assert.equal(result.sent, true);
      assert.equal(server.requests.length, 1);
      assert.equal(server.requests[0].path, '/isolated');
      assert.equal(server.requests[0].headers['x-review-studio-signature'], undefined);
    } finally {
      await server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('isolates constructor secrets and uses the matching file default secret', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-hooks-'));
    const server = await createWebhookServer();
    try {
      const cfgPath = path.join(dir, 'webhook.json');
      fs.writeFileSync(cfgPath, JSON.stringify({ bySlug: { external: { url: `${server.url}/external` } } }));
      const runner = new HookRunner({
        webhookConfigPath: cfgPath,
        webhookUrl: `${server.url}/cli-default`,
        webhookSecret: 'cli-default-secret',
      });

      const isolated = await runner.deliverWebhook({ reviewId: 'cli-secret-isolation', slug: 'external' });
      assert.equal(isolated.sent, true);
      assert.equal(server.requests[0].path, '/external');
      assert.equal(server.requests[0].headers['x-review-studio-signature'], undefined);

      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          url: `${server.url}/partial-default`,
          bySlug: { customEvent: { eventType: 'custom.review' } },
        }),
      );
      const partialRunner = new HookRunner({
        webhookConfigPath: cfgPath,
        webhookSecret: 'env-secret',
        webhookFormat: 'openbot',
      });
      const partial = await partialRunner.deliverWebhook({ reviewId: 'partial-file-default', slug: 'customEvent' });
      assert.equal(partial.sent, true);
      assert.equal(server.requests[1].path, '/partial-default');
      assert.equal(JSON.parse(server.requests[1].body).type, 'custom.review');
      const partialRequest = server.requests[1];
      const partialExpected = `sha256=${crypto
        .createHmac('sha256', 'env-secret')
        .update(`${partialRequest.headers['x-openbot-timestamp']}.${partialRequest.headers['x-openbot-delivery-id']}.`, 'utf8')
        .update(partialRequest.body)
        .digest('hex')}`;
      assert.equal(partialRequest.headers['x-openbot-signature'], partialExpected);

      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          url: `${server.url}/file-default`,
          secret: 'file-default-secret',
          bySlug: { fileRoute: { url: `${server.url}/file-default` } },
        }),
      );
      const fileDefault = await runner.deliverWebhook({ reviewId: 'file-secret-match', slug: 'fileRoute' });
      assert.equal(fileDefault.sent, true);
      assert.equal(server.requests[2].path, '/file-default');
      const request = server.requests[2];
      const expected = `sha256=${crypto
        .createHmac('sha256', 'file-default-secret')
        .update(`${request.headers['x-review-studio-timestamp']}.${request.headers['x-review-studio-delivery-id']}.`, 'utf8')
        .update(request.body)
        .digest('hex')}`;
      assert.equal(request.headers['x-review-studio-signature'], expected);
    } finally {
      await server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores prototype-chain values in route maps', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-hooks-'));
    const server = await createWebhookServer();
    try {
      const cfgPath = path.join(dir, 'webhook.json');
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          format: 'openbot',
          eventType: 'file.event',
          byChannelId: { 'real-channel': { url: `${server.url}/real` } },
        }),
      );
      const runner = new HookRunner({
        webhookConfigPath: cfgPath,
        webhookUrl: `${server.url}/default`,
        webhookSecret: 'default-secret',
        webhookFormat: 'generic',
      });

      const result = await runner.deliverWebhook({ reviewId: 'prototype-route', channelId: '__proto__' });

      assert.equal(result.sent, true);
      assert.equal(result.format, 'generic');
      assert.equal(server.requests.length, 1);
      assert.equal(server.requests[0].path, '/default');
      assert.equal(JSON.parse(server.requests[0].body).event, 'review.submitted');
    } finally {
      await server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
