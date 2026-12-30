import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { assertPathInside, sanitizeSlug } from './config.mjs';

const ALLOWED_AUDIO_EXT = new Set(['wav', 'm4a', 'ogg', 'webm', 'mp3']);
const ALLOWED_STATUS = new Set(['open', 'in_progress', 'resolved']);

function writeAtomic(filePath, content) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

export function formatClock(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `+${m}:${String(r).padStart(2, '0')}`;
}

function cleanLine(str, maxLen = 200) {
  return String(str ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function safeInt(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

export function buildSummaryMarkdown(meta, events, drawings, audioName, transcript = null) {
  const lines = [
    `# Review: ${cleanLine(meta.previewTitle || meta.previewSlug, 120)}`,
    '',
    `- **Review ID:** \`${meta.id}\``,
    `- **Target:** \`${meta.previewSlug}\``,
    `- **Status:** \`${meta.status || 'open'}\``,
    `- **Recorded:** ${meta.createdAt}`,
    `- **Duration:** ${Number(meta.durationSec || 0).toFixed(1)}s`,
    `- **Device viewport:** ${meta.clientWidth || 0}x${meta.clientHeight || 0} (${meta.isMobile ? 'mobile' : 'desktop'})`,
    `- **Audio:** ${audioName ? `\`${audioName}\`` : 'none (silent review)'}`,
    `- **Drawings:** ${drawings.length}`,
  ];

  if (meta.reviewMode) {
    lines.push(`- **Mode:** ${meta.reviewMode}`);
  }
  lines.push('');

  if (Array.isArray(meta.checklist) && meta.checklist.length) {
    lines.push('## Checklist', '');
    for (const item of meta.checklist) {
      const box = item.state === 'pass' ? '[x]' : item.state === 'flag' ? '[!]' : '[ ]';
      const note = item.note ? ` — ${cleanLine(item.note, 200)}` : '';
      lines.push(`- ${box} ${cleanLine(item.label, 160)}${note}`);
    }
    lines.push('');
  }

  const hasTranscriptSegments = Array.isArray(transcript?.segments) && transcript.segments.length > 0;
  const hasTranscriptText = typeof transcript?.text === 'string' && transcript.text.trim().length > 0;
  if (hasTranscriptSegments || hasTranscriptText) {
    lines.push('## Transcript', '');
    if (hasTranscriptSegments) {
      for (const seg of transcript.segments) {
        lines.push(`- **${formatClock(seg.start || 0)}** ${cleanLine(seg.text || '', 500)}`);
      }
    } else {
      lines.push(cleanLine(transcript.text, 4000));
    }
    lines.push('');
  }

  lines.push('## Timeline', '');

  if (!events.length) {
    lines.push('_No interactions recorded._');
  } else {
    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      const ts = formatClock(ev.t || 0);
      const ctx = [
        ev.variant ? cleanLine(ev.variant, 60) : null,
        ev.route || ev.page ? cleanLine(ev.route || ev.page, 120) : null,
        Number.isFinite(Number(ev.width)) && Number(ev.width) > 0 ? `${safeInt(ev.width)}px` : null,
      ]
        .filter(Boolean)
        .join(' · ');
      const scrollPx = safeInt(ev.scrollY, 0);
      if (ev.kind === 'click') {
        const lbl = ev.label ? ` "${cleanLine(ev.label, 80)}"` : '';
        const sec = ev.section ? ` in "${cleanLine(ev.section, 60)}"` : '';
        const sel = ev.selector ? ` \`${cleanLine(ev.selector, 160)}\`` : '';
        const xy = Number.isFinite(Number(ev.x)) && Number.isFinite(Number(ev.y))
          ? ` @(${safeInt(ev.x)},${safeInt(ev.y)})`
          : '';
        const near = ev.near?.label
          ? ` [near ${cleanLine(ev.near.tag, 20)} "${cleanLine(ev.near.label, 60)}" ~${safeInt(ev.near.dist)}px]`
          : '';
        lines.push(`- **${ts}** [${ctx}] Click \`${cleanLine(ev.tag || 'el', 24)}\`${lbl}${sec}${sel}${xy}${near} (scroll ${scrollPx}px)`);
      } else if (ev.kind === 'note') {
        const sel = ev.selector ? ` on \`${cleanLine(ev.selector, 160)}\`` : '';
        lines.push(`- **${ts}** [${ctx}] **Note**${sel}: ${cleanLine(ev.text || ev.detail || '', 400)}`);
      } else if (ev.kind === 'checklist') {
        lines.push(`- **${ts}** [${ctx}] Checklist \`${cleanLine(ev.state || 'updated', 20)}\`: ${cleanLine(ev.label || ev.detail || '', 160)}`);
      } else if (ev.kind === 'route') {
        lines.push(`- **${ts}** [${ctx}] Navigated to \`${cleanLine(ev.route || '/', 160)}\``);
      } else if (ev.kind === 'switch') {
        lines.push(`- **${ts}** [${ctx}] Switched ${cleanLine(ev.detail || 'view', 120)}`);
      } else if (ev.kind === 'drawing') {
        const note = ev.note ? ` — "${cleanLine(ev.note, 200)}"` : '';
        lines.push(`- **${ts}** [${ctx}] Drew annotation (\`${cleanLine(ev.file, 80)}\`, scroll ${scrollPx}px)${note}`);
      } else {
        lines.push(`- **${ts}** [${ctx}] ${cleanLine(ev.kind, 40)}: ${cleanLine(ev.detail || '', 300)}`);
      }
    }
  }
  lines.push('');
  return lines.join('\n');
}

export class ReviewStore {
  constructor({ reviewsDir }) {
    this.reviewsDir = path.resolve(reviewsDir);
    fs.mkdirSync(this.reviewsDir, { recursive: true });
    this._listeners = new Set();
  }

  subscribe(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  emit(eventName, data) {
    for (const fn of this._listeners) {
      try {
        fn({ event: eventName, data, at: new Date().toISOString() });
      } catch (_) {}
    }
  }

  _resolveReviewDir(reviewId) {
    const clean = String(reviewId || '').trim();
    if (!clean || clean === '.' || clean === '..' || clean.includes('/') || clean.includes('\\') || clean.includes('..')) {
      return null;
    }
    const exact = assertPathInside(this.reviewsDir, clean);
    if (exact !== this.reviewsDir && fs.existsSync(exact) && fs.statSync(exact).isDirectory()) {
      return { dirName: clean, dirPath: exact };
    }
    // Only match exact review ID (timestamp-hex, >= 20 chars) followed by -<slug>
    if (clean.length < 20) return null;
    const entries = fs.readdirSync(this.reviewsDir, { withFileTypes: true });
    const match = entries.find((d) => d.isDirectory() && d.name.startsWith(`${clean}-`));
    if (!match) return null;
    return { dirName: match.name, dirPath: assertPathInside(this.reviewsDir, match.name) };
  }

  _readStatus(dirPath) {
    const statusPath = path.join(dirPath, 'status.json');
    if (fs.existsSync(statusPath)) {
      try {
        return JSON.parse(fs.readFileSync(statusPath, 'utf8'));
      } catch (_) {}
    }
    return { status: 'open', updatedAt: null, resolvedBy: null, note: '' };
  }

  saveReview(data, target = null, { emitEvent = true } = {}) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('Review payload must be a JSON object');
    }

    const slug = sanitizeSlug(data.previewSlug || 'preview');
    const events = Array.isArray(data.events)
      ? data.events.filter((e) => e && typeof e === 'object' && !Array.isArray(e))
      : [];

    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const id = `${stamp}-${crypto.randomBytes(3).toString('hex')}`;
    const dirName = `${id}-${slug}`;
    const outDir = assertPathInside(this.reviewsDir, dirName);
    fs.mkdirSync(outDir, { recursive: true });

    let audioName = null;
    if (typeof data.audioBase64 === 'string' && data.audioBase64.length > 0) {
      const ext = ALLOWED_AUDIO_EXT.has(data.audioExt) ? data.audioExt : 'wav';
      audioName = `audio.${ext}`;
      fs.writeFileSync(path.join(outDir, audioName), Buffer.from(data.audioBase64, 'base64'));
    }

    const savedDrawings = [];
    if (Array.isArray(data.drawings)) {
      data.drawings.forEach((dr, i) => {
        if (!dr || typeof dr.pngBase64 !== 'string') return;
        const b64 = dr.pngBase64.replace(/^data:image\/png;base64,/, '');
        const fname = `drawing-${String(i + 1).padStart(2, '0')}.png`;
        fs.writeFileSync(path.join(outDir, fname), Buffer.from(b64, 'base64'));
        const entry = {
          file: fname,
          t: Number(dr.t) || 0,
          variant: String(dr.variant || ''),
          route: String(dr.route || ''),
          width: Number(dr.width) || 0,
          scrollY: Number(dr.scrollY) || 0,
          ...(typeof dr.note === 'string' && dr.note.trim() ? { note: dr.note.trim().slice(0, 300) } : {}),
        };
        savedDrawings.push(entry);
        events.push({ kind: 'drawing', ...entry });
      });
    }

    events.sort((a, b) => (Number(a.t) || 0) - (Number(b.t) || 0));

    const checklist = Array.isArray(data.checklist)
      ? data.checklist
          .filter((c) => c && typeof c === 'object' && typeof c.label === 'string')
          .map((c) => ({
            id: String(c.id || ''),
            label: c.label.slice(0, 160),
            state: ['pass', 'flag', 'open'].includes(c.state) ? c.state : 'open',
            note: typeof c.note === 'string' ? c.note.slice(0, 200) : '',
          }))
      : [];

    const nowIso = new Date().toISOString();
    const meta = {
      id,
      dirName,
      previewSlug: slug,
      previewTitle: target?.title || data.previewTitle || slug,
      channelId: target?.channelId || target?.meta?.channelId || null,
      meta: target?.meta || null,
      status: 'open',
      reviewMode: audioName ? 'voice' : 'silent',
      createdAt: nowIso,
      durationSec: Number(data.durationSec) || 0,
      clientWidth: Number(data.clientWidth) || 0,
      clientHeight: Number(data.clientHeight) || 0,
      isMobile: Boolean(data.isMobile),
      audioFile: audioName,
      drawings: savedDrawings,
      checklist,
      eventCount: events.length,
      noteCount: events.filter((e) => e.kind === 'note').length,
      dir: outDir,
    };

    writeAtomic(path.join(outDir, 'timeline.json'), JSON.stringify({ meta, events }, null, 2));
    writeAtomic(path.join(outDir, 'status.json'), JSON.stringify({
      status: 'open',
      updatedAt: nowIso,
      resolvedBy: null,
      note: '',
    }, null, 2));
    writeAtomic(path.join(outDir, 'summary.md'), buildSummaryMarkdown(meta, events, savedDrawings, audioName));

    const record = {
      id,
      dirName,
      dir: outDir,
      meta,
      events,
      summaryPath: path.join(outDir, 'summary.md'),
      audioPath: audioName ? path.join(outDir, audioName) : null,
      drawingPaths: savedDrawings.map((d) => path.join(outDir, d.file)),
    };

    if (emitEvent) {
      this.emitReviewSaved(record);
    }

    return record;
  }

  emitReviewSaved(record, extra = {}) {
    this.emit('review_saved', {
      id: record.id,
      dirName: record.dirName,
      slug: record.meta.previewSlug,
      title: record.meta.previewTitle,
      durationSec: record.meta.durationSec,
      eventCount: record.meta.eventCount,
      drawingCount: record.meta.drawings.length,
      noteCount: record.meta.noteCount,
      status: record.meta.status || 'open',
      createdAt: record.meta.createdAt,
      ...extra,
    });
  }

  attachTranscript(reviewId, transcript) {
    const found = this._resolveReviewDir(reviewId);
    if (!found || !transcript) return null;
    const timelinePath = path.join(found.dirPath, 'timeline.json');
    if (!fs.existsSync(timelinePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(timelinePath, 'utf8'));
    writeAtomic(path.join(found.dirPath, 'transcript.json'), JSON.stringify(transcript, null, 2));
    parsed.meta.transcriptFile = 'transcript.json';
    writeAtomic(timelinePath, JSON.stringify(parsed, null, 2));
    const md = buildSummaryMarkdown(
      parsed.meta,
      parsed.events || [],
      parsed.meta.drawings || [],
      parsed.meta.audioFile || null,
      transcript,
    );
    writeAtomic(path.join(found.dirPath, 'summary.md'), md);
    return parsed.meta;
  }

  attachWebhookResult(reviewId, webhookResult) {
    const found = this._resolveReviewDir(reviewId);
    if (!found) return;
    const timelinePath = path.join(found.dirPath, 'timeline.json');
    if (!fs.existsSync(timelinePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(timelinePath, 'utf8'));
      parsed.meta.webhook = webhookResult;
      writeAtomic(timelinePath, JSON.stringify(parsed, null, 2));
    } catch (_) {}
  }

  listReviews({ slug = null, status = null, limit = 50 } = {}) {
    if (!fs.existsSync(this.reviewsDir)) return [];
    const dirs = fs
      .readdirSync(this.reviewsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .reverse();

    const out = [];
    for (const dirName of dirs) {
      const dirPath = path.join(this.reviewsDir, dirName);
      const timelinePath = path.join(dirPath, 'timeline.json');
      let meta = null;
      if (fs.existsSync(timelinePath)) {
        try {
          meta = JSON.parse(fs.readFileSync(timelinePath, 'utf8')).meta || null;
        } catch (_) {}
      }
      const st = this._readStatus(dirPath);
      const item = {
        id: meta?.id || dirName,
        dirName,
        slug: meta?.previewSlug || dirName.split('-').slice(6).join('-') || 'unknown',
        title: meta?.previewTitle || meta?.previewSlug || dirName,
        status: st.status || 'open',
        resolvedBy: st.resolvedBy || null,
        resolutionNote: st.note || '',
        createdAt: meta?.createdAt || null,
        durationSec: Number(meta?.durationSec || 0),
        eventCount: Number(meta?.eventCount || 0),
        drawingCount: Array.isArray(meta?.drawings) ? meta.drawings.length : 0,
        noteCount: Number(meta?.noteCount || 0),
        audioFile: meta?.audioFile || null,
        hasTranscript: fs.existsSync(path.join(dirPath, 'transcript.json')),
      };
      if (slug && item.slug !== slug) continue;
      if (status && item.status !== status) continue;
      out.push(item);
      if (out.length >= limit) break;
    }
    return out;
  }

  getReview(reviewId) {
    const found = this._resolveReviewDir(reviewId);
    if (!found) return null;
    const { dirName, dirPath } = found;
    const timelinePath = path.join(dirPath, 'timeline.json');
    const summaryPath = path.join(dirPath, 'summary.md');
    const transcriptPath = path.join(dirPath, 'transcript.json');

    const timeline = fs.existsSync(timelinePath)
      ? JSON.parse(fs.readFileSync(timelinePath, 'utf8'))
      : { meta: { id: dirName }, events: [] };
    const status = this._readStatus(dirPath);
    const summary = fs.existsSync(summaryPath) ? fs.readFileSync(summaryPath, 'utf8') : '';
    const transcript = fs.existsSync(transcriptPath)
      ? JSON.parse(fs.readFileSync(transcriptPath, 'utf8'))
      : null;

    const files = fs
      .readdirSync(dirPath, { withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => ({
        name: f.name,
        size: fs.statSync(path.join(dirPath, f.name)).size,
      }));

    return {
      id: timeline.meta?.id || dirName,
      dirName,
      dir: dirPath,
      meta: { ...timeline.meta, status: status.status, resolution: status },
      events: timeline.events || [],
      summary,
      transcript,
      files,
    };
  }

  updateStatus(reviewId, { status, note = '', resolvedBy = 'agent' }) {
    if (!ALLOWED_STATUS.has(status)) {
      throw new Error(`Invalid status "${status}". Allowed: open, in_progress, resolved`);
    }
    const found = this._resolveReviewDir(reviewId);
    if (!found) return null;
    const next = {
      status,
      updatedAt: new Date().toISOString(),
      resolvedBy: String(resolvedBy || 'agent').slice(0, 80),
      note: String(note || '').slice(0, 500),
    };
    writeAtomic(path.join(found.dirPath, 'status.json'), JSON.stringify(next, null, 2));

    const timelinePath = path.join(found.dirPath, 'timeline.json');
    if (fs.existsSync(timelinePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(timelinePath, 'utf8'));
        parsed.meta.status = status;
        writeAtomic(timelinePath, JSON.stringify(parsed, null, 2));
        const transcriptPath = path.join(found.dirPath, 'transcript.json');
        const transcript = fs.existsSync(transcriptPath)
          ? JSON.parse(fs.readFileSync(transcriptPath, 'utf8'))
          : null;
        writeAtomic(
          path.join(found.dirPath, 'summary.md'),
          buildSummaryMarkdown(
            parsed.meta,
            parsed.events || [],
            parsed.meta.drawings || [],
            parsed.meta.audioFile || null,
            transcript,
          ),
        );
      } catch (_) {}
    }

    this.emit('review_status', { id: found.dirName, ...next });
    return next;
  }

  resolveArtifactPath(reviewId, fileName) {
    const found = this._resolveReviewDir(reviewId);
    if (!found) return null;
    const cleanFile = path.basename(String(fileName || ''));
    if (!cleanFile || cleanFile !== fileName) return null;
    const full = assertPathInside(found.dirPath, cleanFile);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return null;
    return full;
  }
}
