import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createReviewStudioMcpServer } from '../src/mcp/server.mjs';
import { createReviewStudioServer } from '../src/server/app.mjs';

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=';

describe('Review Studio MCP server', () => {
  it('exposes all 8 tools and returns drawing PNGs as MCP image blocks', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-mcp-'));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const { server, reviews } = createReviewStudioMcpServer({
      dataDir: tmpDir,
      studioUrl: 'http://127.0.0.1:19433',
    });

    const client = new Client({ name: 'test-agent', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const toolList = await client.listTools();
      const names = toolList.tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        'get_review',
        'get_review_artifact',
        'get_studio_info',
        'list_reviews',
        'list_targets',
        'remove_target',
        'resolve_review',
        'upsert_target',
      ]);

      const upsert = await client.callTool({
        name: 'upsert_target',
        arguments: {
          slug: 'copy-test',
          title: 'Landing Copy',
          kind: 'document',
          checklist: ['Tone sounds human'],
          variants: [{ id: 'v1', label: 'Draft', markdown: '# Hello\n\nCrisp copy.' }],
          setDefault: true,
        },
      });
      const upsertJson = JSON.parse(upsert.content[0].text);
      assert.equal(upsertJson.ok, true);
      assert.equal(upsertJson.reviewUrl, 'http://127.0.0.1:19433/__review/p/copy-test');

      const saved = reviews.saveReview({
        previewSlug: 'copy-test',
        durationSec: 6,
        audioExt: 'wav',
        audioBase64: Buffer.from('RIFF0000WAVEfmt ').toString('base64'),
        events: [{ kind: 'note', t: 1.5, text: 'Tighten headline' }],
        drawings: [{ t: 2, variant: 'Draft', route: '/', width: 393, scrollY: 0, pngBase64: TINY_PNG_B64 }],
      });

      const listed = await client.callTool({ name: 'list_reviews', arguments: { status: 'open' } });
      assert.equal(JSON.parse(listed.content[0].text).count, 1);

      const detail = await client.callTool({ name: 'get_review', arguments: { reviewId: saved.id } });
      assert.ok(JSON.parse(detail.content[0].text).summary.includes('Tighten headline'));

      const artifact = await client.callTool({
        name: 'get_review_artifact',
        arguments: { reviewId: saved.id, fileName: 'drawing-01.png' },
      });
      assert.equal(artifact.content[0].type, 'image');
      assert.equal(artifact.content[0].mimeType, 'image/png');

      // JSON artifacts (e.g. timeline.json with charset MIME) must return inline JSON text, not binary metadata
      const timelineArtifact = await client.callTool({
        name: 'get_review_artifact',
        arguments: { reviewId: saved.id, fileName: 'timeline.json' },
      });
      assert.equal(timelineArtifact.content[0].type, 'text');
      const timelineJson = JSON.parse(timelineArtifact.content[0].text);
      assert.equal(timelineJson.meta.id, saved.id);
      assert.ok(Array.isArray(timelineJson.events));
      assert.equal(timelineJson.note, undefined);

      // Binary audio artifacts still return file path metadata
      const audioArtifact = await client.callTool({
        name: 'get_review_artifact',
        arguments: { reviewId: saved.id, fileName: 'audio.wav' },
      });
      const audioMeta = JSON.parse(audioArtifact.content[0].text);
      assert.equal(audioMeta.fileName, 'audio.wav');
      assert.equal(audioMeta.mimeType, 'audio/wav');
      assert.ok(audioMeta.path.endsWith('audio.wav'));

      const resolved = await client.callTool({
        name: 'resolve_review',
        arguments: { reviewId: saved.id, status: 'resolved', note: 'Applied copy edits' },
      });
      assert.equal(JSON.parse(resolved.content[0].text).status, 'resolved');

      const removed = await client.callTool({ name: 'remove_target', arguments: { slug: 'copy-test' } });
      assert.equal(JSON.parse(removed.content[0].text).ok, true);
    } finally {
      await client.close();
      await server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('accepts Zod v4 headers and meta records, catches local upsert errors, and surfaces live 4xx errors', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-mcp-live-'));
    const freePort = () =>
      new Promise((resolve) => {
        const s = http.createServer((_, r) => r.end());
        s.listen(0, '127.0.0.1', () => {
          const p = s.address().port;
          s.close(() => resolve(p));
        });
      });

    // 1. Offline mode: Zod v4 headers & meta round-trip + local error caught as isError
    {
      const [cT, sT] = InMemoryTransport.createLinkedPair();
      const { server } = createReviewStudioMcpServer({
        dataDir: tmpDir,
        studioUrl: 'http://127.0.0.1:1',
        allowRemote: false,
      });
      const client = new Client({ name: 'test-offline', version: '1.0.0' });
      await Promise.all([server.connect(sT), client.connect(cT)]);
      try {
        const ok = await client.callTool({
          name: 'upsert_target',
          arguments: {
            slug: 'with-records',
            title: 'Records Test',
            meta: { pr: 42, tags: ['ui', 'mobile'] },
            variants: [
              {
                id: 'v1',
                label: 'Local',
                url: 'http://127.0.0.1:5173',
                headers: { 'X-Custom': 'val', 'x-review-theme': 'dark' },
              },
            ],
          },
        });
        assert.notEqual(ok.isError, true);
        const body = JSON.parse(ok.content[0].text);
        assert.equal(body.syncedLive, false);
        assert.deepEqual(body.target.meta, { pr: 42, tags: ['ui', 'mobile'] });

        // Remote URL rejected cleanly by local store when allowRemote=false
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
        await server.close();
      }
    }

    // 2. Live server: 401 bad token and 400 validation error surface as isError (no silent disk write)
    const [p1, p2, p3] = await Promise.all([freePort(), freePort(), freePort()]);
    const studio = createReviewStudioServer({
      dataDir: tmpDir,
      host: '127.0.0.1',
      port: p1,
      previewPort: p2,
      comparePort: p3,
      allowRemote: false,
    });
    const { primaryUrl } = await studio.start();
    try {
      // Wrong token -> 401 surfaced as isError, target NOT written to disk
      const [cT1, sT1] = InMemoryTransport.createLinkedPair();
      const badTokMcp = createReviewStudioMcpServer({
        dataDir: tmpDir,
        studioUrl: primaryUrl,
        apiToken: 'wrong-token-value',
      });
      const client1 = new Client({ name: 'test-401', version: '1.0.0' });
      await Promise.all([badTokMcp.server.connect(sT1), client1.connect(cT1)]);
      try {
        const res401 = await client1.callTool({
          name: 'upsert_target',
          arguments: {
            slug: 'must-not-write',
            title: 'Should Fail 401',
            variants: [{ id: 'v1', label: 'Draft', html: '<p>hi</p>' }],
          },
        });
        assert.equal(res401.isError, true);
        assert.match(res401.content[0].text, /401/);
        assert.equal(studio.store.getExactTarget('must-not-write'), null);
      } finally {
        await client1.close();
        await badTokMcp.server.close();
      }

      // Valid token + remote URL on --no-remote server -> 400 surfaced as isError
      const [cT2, sT2] = InMemoryTransport.createLinkedPair();
      const goodTokMcp = createReviewStudioMcpServer({
        dataDir: tmpDir,
        studioUrl: primaryUrl,
        apiToken: studio.apiToken,
      });
      const client2 = new Client({ name: 'test-400', version: '1.0.0' });
      await Promise.all([goodTokMcp.server.connect(sT2), client2.connect(cT2)]);
      try {
        const res400 = await client2.callTool({
          name: 'upsert_target',
          arguments: {
            slug: 'remote-400',
            title: 'Remote Rejected',
            variants: [{ id: 'v1', label: 'Remote', url: 'https://example.com' }],
          },
        });
        assert.equal(res400.isError, true);
        assert.match(res400.content[0].text, /400/);
        assert.equal(studio.store.getExactTarget('remote-400'), null);
      } finally {
        await client2.close();
        await goodTokMcp.server.close();
      }
    } finally {
      await studio.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
