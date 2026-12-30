import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createReviewStudioMcpServer } from '../src/mcp/server.mjs';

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
});
