import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { TargetStore } from '../core/config.mjs';
import { ReviewStore } from '../core/review-store.mjs';
import { mimeForPath } from '../core/renderer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '../..');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8')).version;

const VariantSchema = z.object({
  id: z.string().min(1).max(64).describe('Unique variant ID, e.g. "redesign", "live", "draft-a"'),
  label: z.string().min(1).max(80).describe('Human label shown on the tab'),
  url: z.string().url().optional().describe('HTTP/HTTPS URL to reverse-proxy'),
  file: z.string().optional().describe('Local file path (HTML, Markdown, SVG, PNG/JPG/WebP, or text)'),
  dir: z.string().optional().describe('Local static directory path (serves index.html + assets)'),
  html: z.string().optional().describe('Inline HTML document to review without running a server'),
  markdown: z.string().optional().describe('Inline Markdown text to review cleanly'),
  entry: z.string().optional().describe('Optional entry HTML filename for dir variants'),
  baseline: z.boolean().optional().describe('Set true to use as the left-hand side-by-side baseline'),
  headers: z.record(z.string(), z.string()).optional().describe('Optional extra HTTP headers for proxy requests'),
  theme: z.string().optional().describe('Optional data-theme attribute injected into <html>'),
  injectCss: z.string().optional().describe('Optional CSS injected into the reviewed document'),
  injectJs: z.string().optional().describe('Optional JS injected into the reviewed document'),
});

function jsonText(obj) {
  return { content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] };
}

function readLocalToken(baseDir, explicitToken = '') {
  if (explicitToken) return explicitToken;
  if (process.env.REVIEW_API_TOKEN) return process.env.REVIEW_API_TOKEN;
  const tokenPath = path.join(baseDir, '.review-studio-token');
  if (fs.existsSync(tokenPath)) {
    return fs.readFileSync(tokenPath, 'utf8').trim();
  }
  return '';
}

export function createReviewStudioMcpServer({
  dataDir = process.cwd(),
  studioUrl = 'http://127.0.0.1:19433',
  apiToken = '',
  allowRemote = true,
} = {}) {
  const baseDir = path.resolve(dataDir);
  const baseUrl = String(studioUrl || 'http://127.0.0.1:19433').replace(/\/$/, '');
  const targets = new TargetStore({ targetsPath: path.join(baseDir, 'targets.json'), allowRemote });
  const reviews = new ReviewStore({ reviewsDir: path.join(baseDir, 'reviews') });

  async function tryServerApi(method, apiPath, body = undefined) {
    const token = readLocalToken(baseDir, apiToken);
    if (!token) return null;
    try {
      const res = await fetch(`${baseUrl}${apiPath}`, {
        method,
        headers: {
          'X-Review-Studio-Token': token,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(2500),
      });
      const text = await res.text();
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch (_) {}
      if (res.ok) return parsed;
      if (res.status >= 400 && res.status < 500) {
        return {
          ok: false,
          httpStatus: res.status,
          error: parsed?.error || text.slice(0, 200) || `HTTP ${res.status}`,
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  const server = new McpServer({
    name: 'review-studio',
    version: PKG_VERSION,
  });

  server.tool(
    'get_studio_info',
    'Get Review Studio URL, configured targets, and open review count.',
    {},
    async () => {
      const cfg = targets.list();
      const openReviews = reviews.listReviews({ status: 'open', limit: 200 });
      return jsonText({
        version: PKG_VERSION,
        studioUrl: baseUrl,
        hubUrl: `${baseUrl}/__review`,
        dataDir: baseDir,
        defaultTarget: cfg.default,
        targetSlugs: Object.keys(cfg.targets),
        openReviewCount: openReviews.length,
      });
    },
  );

  server.tool(
    'list_targets',
    'List all configured review targets, their variants, and direct studio URLs.',
    {},
    async () => {
      const cfg = targets.listRedacted();
      const items = Object.entries(cfg.targets).map(([slug, t]) => ({
        slug,
        title: t.title,
        description: t.description || '',
        kind: t.kind || 'web',
        isDefault: cfg.default === slug,
        reviewUrl: `${baseUrl}/__review/p/${encodeURIComponent(slug)}`,
        variants: t.variants,
        pages: t.pages,
        checklist: t.checklist,
      }));
      return jsonText({ default: cfg.default, targets: items });
    },
  );

  server.tool(
    'upsert_target',
    'Create or update a review target (live URL, local file/dir, inline HTML, or Markdown) and get a ready-to-open Review Studio URL.',
    {
      slug: z.string().min(1).max(64).describe('URL-safe slug for this review target'),
      title: z.string().min(1).max(120).describe('Display title shown in the studio header'),
      description: z.string().max(400).optional(),
      kind: z.enum(['web', 'email', 'image', 'document', 'component', 'custom']).optional(),
      variants: z.array(VariantSchema).min(1).describe('One or more versions to review or compare side-by-side'),
      pages: z
        .array(z.object({ label: z.string(), path: z.string(), note: z.string().optional() }))
        .optional()
        .describe('Quick-jump routes for multi-page sites'),
      viewports: z
        .array(z.object({ id: z.string().optional(), label: z.string(), width: z.number().int().min(0).max(3840) }))
        .optional()
        .describe('Custom viewport buttons (width 0 = Full)'),
      checklist: z.array(z.string()).optional().describe('Optional checklist items for the reviewer to pass or flag'),
      injectCss: z.string().optional(),
      injectJs: z.string().optional(),
      meta: z.record(z.string(), z.unknown()).optional().describe('Arbitrary metadata passed through to webhooks and timeline.json'),
      setDefault: z.boolean().optional().describe('Set this target as the default root redirect'),
    },
    async (args) => {
      const viaApi = await tryServerApi('POST', '/__review/api/targets', args);
      if (viaApi?.ok) {
        return jsonText({
          ...viaApi,
          reviewUrl: `${baseUrl}/__review/p/${encodeURIComponent(viaApi.slug)}`,
          syncedLive: true,
        });
      }
      if (viaApi && viaApi.ok === false) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Live server rejected upsert (HTTP ${viaApi.httpStatus}): ${viaApi.error}` }],
        };
      }
      try {
        const result = targets.upsert(args.slug, args, { setDefault: Boolean(args.setDefault) });
        return jsonText({
          ok: true,
          slug: result.slug,
          isDefault: result.isDefault,
          reviewUrl: `${baseUrl}/__review/p/${encodeURIComponent(result.slug)}`,
          target: targets.listRedacted().targets[result.slug],
          syncedLive: false,
        });
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err?.message || 'Failed to upsert target' }],
        };
      }
    },
  );

  server.tool(
    'remove_target',
    'Remove a configured review target by slug.',
    {
      slug: z.string().min(1).max(64),
    },
    async ({ slug }) => {
      const viaApi = await tryServerApi('DELETE', `/__review/api/targets/${encodeURIComponent(slug)}`);
      if (viaApi?.ok) return jsonText({ ...viaApi, syncedLive: true });
      if (viaApi && viaApi.ok === false) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Live server rejected remove (HTTP ${viaApi.httpStatus}): ${viaApi.error}` }],
        };
      }
      const removed = targets.remove(slug);
      return jsonText({ ok: removed, slug, syncedLive: false });
    },
  );

  server.tool(
    'list_reviews',
    'List saved human reviews (newest first), optionally filtered by target slug or status.',
    {
      slug: z.string().optional(),
      status: z.enum(['open', 'in_progress', 'resolved']).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
    async ({ slug, status, limit }) => {
      const list = reviews.listReviews({
        slug: slug || null,
        status: status || null,
        limit: limit || 25,
      });
      return jsonText({ count: list.length, reviews: list });
    },
  );

  server.tool(
    'get_review',
    'Get a review summary markdown, structured timeline events, checklist states, transcript, and artifact paths.',
    {
      reviewId: z.string().min(1).describe('Review ID or directory name from list_reviews'),
    },
    async ({ reviewId }) => {
      const rev = reviews.getReview(reviewId);
      if (!rev) {
        return { isError: true, content: [{ type: 'text', text: `Review not found: ${reviewId}` }] };
      }
      return jsonText({
        id: rev.id,
        dirName: rev.dirName,
        dir: rev.dir,
        meta: rev.meta,
        summary: rev.summary,
        events: rev.events,
        transcript: rev.transcript,
        files: rev.files,
      });
    },
  );

  server.tool(
    'get_review_artifact',
    'Fetch a review artifact (returns PNG drawings as MCP image blocks so multimodal agents can inspect annotations directly).',
    {
      reviewId: z.string().min(1),
      fileName: z.string().min(1).describe('Artifact file name, e.g. "drawing-01.png" or "summary.md"'),
    },
    async ({ reviewId, fileName }) => {
      const filePath = reviews.resolveArtifactPath(reviewId, fileName);
      if (!filePath) {
        return { isError: true, content: [{ type: 'text', text: `Artifact not found: ${reviewId}/${fileName}` }] };
      }
      const mime = mimeForPath(filePath);
      const baseMime = mime.split(';')[0].trim().toLowerCase();
      if (baseMime.startsWith('image/') && baseMime !== 'image/svg+xml') {
        const data = fs.readFileSync(filePath).toString('base64');
        return {
          content: [
            { type: 'image', data, mimeType: baseMime },
            { type: 'text', text: `Loaded image artifact ${fileName} (${filePath})` },
          ],
        };
      }
      if (baseMime.startsWith('text/') || baseMime === 'application/json' || baseMime === 'image/svg+xml') {
        return { content: [{ type: 'text', text: fs.readFileSync(filePath, 'utf8') }] };
      }
      return jsonText({
        fileName,
        mimeType: mime,
        path: filePath,
        size: fs.statSync(filePath).size,
        note: 'Binary audio/media file — read from path directly with your media tool.',
      });
    },
  );

  server.tool(
    'resolve_review',
    'Update a review status (open, in_progress, resolved) with an agent resolution note.',
    {
      reviewId: z.string().min(1),
      status: z.enum(['open', 'in_progress', 'resolved']).default('resolved'),
      note: z.string().max(500).optional(),
      resolvedBy: z.string().max(80).optional(),
    },
    async ({ reviewId, status, note, resolvedBy }) => {
      const payload = { status, note: note || '', resolvedBy: resolvedBy || 'agent' };
      const viaApi = await tryServerApi('PATCH', `/__review/api/reviews/${encodeURIComponent(reviewId)}`, payload);
      if (viaApi?.ok) return jsonText({ ok: true, reviewId, ...viaApi.status, syncedLive: true });
      if (viaApi && viaApi.ok === false) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Live server rejected status update (HTTP ${viaApi.httpStatus}): ${viaApi.error}` }],
        };
      }
      try {
        const updated = reviews.updateStatus(reviewId, payload);
        if (!updated) {
          return { isError: true, content: [{ type: 'text', text: `Review not found: ${reviewId}` }] };
        }
        return jsonText({ ok: true, reviewId, ...updated, syncedLive: false });
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: err?.message || 'Failed to update review status' }] };
      }
    },
  );

  return { server, targets, reviews };
}

export async function startMcpServer(options = {}) {
  const { server } = createReviewStudioMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}
