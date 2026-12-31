import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile as execFileCb, spawnSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createSseParser, parsePortFlag, parseSinceFlag } from '../src/cli.mjs';
import { createReviewStudioServer } from '../src/server/app.mjs';

const execFile = promisify(execFileCb);

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/cli.mjs');

function freePort() {
  return new Promise((resolve) => {
    const s = http.createServer((_, r) => r.end());
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

describe('CLI validation, token handling, and SSE parser', () => {
  it('validates numeric port flags and --since dates', () => {
    assert.equal(parsePortFlag('port', undefined), undefined);
    assert.equal(parsePortFlag('port', '19433'), 19433);
    assert.throws(() => parsePortFlag('port', 'abc'), /Invalid --port/);
    assert.throws(() => parsePortFlag('port', '0'), /Invalid --port/);
    assert.throws(() => parsePortFlag('port', '70000'), /Invalid --port/);
    assert.throws(() => parsePortFlag('port', true), /Invalid --port/);

    assert.equal(parseSinceFlag(undefined), null);
    assert.ok(Number.isFinite(parseSinceFlag('2026-01-01T00:00:00Z')));
    assert.throws(() => parseSinceFlag('not-a-date'), /Invalid --since/);
    assert.throws(() => parseSinceFlag(true), /Invalid --since/);

    const badPort = spawnSync(process.execPath, [CLI_PATH, 'serve', '--port', 'notaport'], { encoding: 'utf8' });
    assert.notEqual(badPort.status, 0);
    assert.match(badPort.stderr, /Invalid --port/);

    const badSince = spawnSync(process.execPath, [CLI_PATH, 'reviews', 'wait', '--since', 'not-a-date'], {
      encoding: 'utf8',
    });
    assert.notEqual(badSince.status, 0);
    assert.match(badSince.stderr, /Invalid --since/);
  });

  it('parses SSE streams with blank-line resets, CRLF endings, multi-line data, and ignores malformed JSON safely', () => {
    const seen = [];
    const parser = createSseParser((evt) => seen.push(evt));
    parser.feed('event: review_saved\r\n\r\n');
    parser.feed('data: {"slug":"should-be-message"}\r\n\r\n');
    parser.feed(': ping 123\n\nevent: review_saved\ndata: {bad-json}\n\n');
    parser.feed('event: review_saved\ndata: {"slug":"ok",\ndata: "dirName":"rev-1"}\n\n');
    parser.end();

    assert.equal(seen.length, 3);
    assert.equal(seen[0].event, 'message');
    assert.equal(seen[1].event, 'review_saved');
    assert.equal(seen[1].data, '{bad-json}');
    assert.equal(seen[2].event, 'review_saved');
    assert.deepEqual(JSON.parse(seen[2].data), { slug: 'ok', dirName: 'rev-1' });
  });

  it('accepts --api-token in CLI commands and respects REVIEW_WEBHOOK_FORMAT via serve', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-cli-'));
    const [p1, p2, p3] = await Promise.all([freePort(), freePort(), freePort()]);
    const studio = createReviewStudioServer({
      dataDir: tmpDir,
      host: '127.0.0.1',
      port: p1,
      previewPort: p2,
      comparePort: p3,
      apiToken: 'explicit-cli-token-0123456789abcdef',
    });
    const { primaryUrl } = await studio.start();
    try {
      const { stdout } = await execFile(
        process.execPath,
        [
          CLI_PATH,
          'targets',
          'add',
          'cli-target',
          'http://127.0.0.1:5173',
          '--server',
          primaryUrl,
          '--api-token',
          'explicit-cli-token-0123456789abcdef',
        ],
        { encoding: 'utf8' },
      );
      const parsed = JSON.parse(stdout);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.slug, 'cli-target');
    } finally {
      await studio.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Verify `serve` picks up REVIEW_WEBHOOK_FORMAT env var when --webhook-format is omitted
    const tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-cli-fmt-'));
    const webhookHits = [];
    const sink = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        webhookHits.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        res.writeHead(200);
        res.end('ok');
      });
    });
    await new Promise((r) => sink.listen(0, '127.0.0.1', r));
    const [sp1, sp2, sp3] = await Promise.all([freePort(), freePort(), freePort()]);
    const child = spawn(
      process.execPath,
      [
        CLI_PATH,
        'serve',
        '--data-dir',
        tmpDir2,
        '--port',
        String(sp1),
        '--preview-port',
        String(sp2),
        '--compare-port',
        String(sp3),
        '--webhook-url',
        `http://127.0.0.1:${sink.address().port}/hook`,
        '--api-token',
        'serve-token-0123456789abcdef0123456789',
      ],
      {
        env: {
          ...process.env,
          REVIEW_WEBHOOK_FORMAT: 'openbot',
          REVIEW_WEBHOOK_SECRET: 'env-openbot-secret',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    try {
      // Wait for control plane to report listening
      await new Promise((resolve, reject) => {
        let out = '';
        const timer = setTimeout(() => reject(new Error('serve startup timeout')), 8000);
        child.stdout.on('data', (chunk) => {
          out += chunk.toString('utf8');
          if (out.includes('control plane listening')) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`serve exited early with ${code}`));
        });
      });

      const subRes = await fetch(`http://127.0.0.1:${sp1}/__review/api/reviews`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Review-Studio-Token': 'serve-token-0123456789abcdef0123456789',
        },
        body: JSON.stringify({ previewSlug: 'env-fmt-test', events: [] }),
      });
      assert.equal(subRes.status, 200);

      for (let i = 0; i < 40 && webhookHits.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(webhookHits.length, 1);
      assert.ok(webhookHits[0].headers['x-openbot-signature']);
      assert.equal(webhookHits[0].body.type, 'review_submitted');
    } finally {
      child.kill('SIGTERM');
      await new Promise((r) => child.once('exit', r));
      await new Promise((r) => sink.close(r));
      fs.rmSync(tmpDir2, { recursive: true, force: true });
    }
  });

  it('forwards --no-remote and --api-token in `mcp` subcommand', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-cli-mcp-'));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        CLI_PATH,
        'mcp',
        '--data-dir',
        tmpDir,
        '--studio-url',
        'http://127.0.0.1:1',
        '--no-remote',
        '--api-token',
        'forwarded-token',
      ],
    });
    const client = new Client({ name: 'cli-mcp-test', version: '1.0.0' });
    await client.connect(transport);
    try {
      const blocked = await client.callTool({
        name: 'upsert_target',
        arguments: {
          slug: 'remote-blocked',
          title: 'Blocked',
          variants: [{ id: 'v1', label: 'Remote', url: 'https://example.com' }],
        },
      });
      assert.equal(blocked.isError, true);
      assert.match(blocked.content[0].text, /Remote upstream disabled/i);
    } finally {
      await client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
