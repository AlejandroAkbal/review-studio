import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { assertPathInside, sanitizeSlug, writeAtomicFile } from './config.mjs';

const ALLOWED_AUDIO_EXT = new Set(['wav', 'm4a', 'ogg', 'webm', 'mp3']);
const ALLOWED_STATUS = new Set(['open', 'in_progress', 'resolved']);
const REVIEW_ID_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[0-9a-f]{6}$/;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_EVENTS = 5000;
const MAX_DRAWINGS = 100;
const MAX_CHECKLIST = 100;

function safeNonNeg(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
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
    if (
      !clean ||
      clean === '.' ||
      clean === '..' ||
      clean.startsWith('.') ||
      clean.includes('\0') ||
      clean.includes('/') ||
      clean.includes('\\') ||
      clean.includes('..')
    ) {
      return null;
    }
    if (!fs.existsSync(this.reviewsDir)) return null;
    let exact;
    try {
      exact = assertPathInside(this.reviewsDir, clean);
    } catch {
      return null;
    }
    if (exact !== this.reviewsDir && fs.existsSync(exact) && fs.statSync(exact).isDirectory()) {
      return { dirName: clean, dirPath: exact };
    }
    // Only match exact 26-char review ID (timestamp-hex) followed by -<slug>
    if (!REVIEW_ID_RE.test(clean)) return null;
    const entries = fs.readdirSync(this.reviewsDir, { withFileTypes: true });
    const match = entries.find((d) => d.isDirectory() && d.name.startsWith(`${clean}-`));
    if (!match) return null;
    let dirPath;
    try {
      dirPath = assertPathInside(this.reviewsDir, match.name);
    } catch {
      return null;
    }
    if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) return null;
    return { dirName: match.name, dirPath };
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
      ? data.events.filter((e) => e && typeof e === 'object' && !Array.isArray(e)).slice(0, MAX_EVENTS)
      : [];

    const validatedDrawings = [];
    if (Array.isArray(data.drawings)) {
      for (const dr of data.drawings.slice(0, MAX_DRAWINGS)) {
        if (!dr || typeof dr.pngBase64 !== 'string' || !dr.pngBase64.trim()) continue;
        const b64 = dr.pngBase64.replace(/^data:image\/png;base64,/, '');
        const buf = Buffer.from(b64, 'base64');
        if (buf.length < PNG_MAGIC.length || !buf.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
          throw new Error('Invalid drawing payload: expected PNG image');
        }
        validatedDrawings.push({ dr, buf });
      }
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const id = `${stamp}-${crypto.randomBytes(3).toString('hex')}`;
    const dirName = `${id}-${slug}`;
    const outDir = assertPathInside(this.reviewsDir, dirName);
    const stageDir = path.join(this.reviewsDir, `.tmp-${dirName}-${crypto.randomBytes(4).toString('hex')}`);

    let audioName = null;
    const savedDrawings = [];
    let meta;
    try {
      fs.mkdirSync(stageDir, { recursive: true });

      if (typeof data.audioBase64 === 'string' && data.audioBase64.length > 0) {
        const ext = ALLOWED_AUDIO_EXT.has(data.audioExt) ? data.audioExt : 'wav';
        audioName = `audio.${ext}`;
        fs.writeFileSync(path.join(stageDir, audioName), Buffer.from(data.audioBase64, 'base64'));
      }

      validatedDrawings.forEach(({ dr, buf }, i) => {
        const fname = `drawing-${String(i + 1).padStart(2, '0')}.png`;
        fs.writeFileSync(path.join(stageDir, fname), buf);
        const entry = {
          file: fname,
          t: safeNonNeg(dr.t, 0),
          variant: String(dr.variant || ''),
          route: String(dr.route || ''),
          width: Math.round(safeNonNeg(dr.width, 0)),
          scrollY: Math.round(safeNonNeg(dr.scrollY, 0)),
          ...(typeof dr.note === 'string' && dr.note.trim() ? { note: dr.note.trim().slice(0, 300) } : {}),
        };
        savedDrawings.push(entry);
        events.push({ kind: 'drawing', ...entry });
      });

      events.sort((a, b) => safeNonNeg(a.t, 0) - safeNonNeg(b.t, 0));

      const checklist = Array.isArray(data.checklist)
        ? data.checklist
            .slice(0, MAX_CHECKLIST)
            .filter((c) => c && typeof c === 'object' && typeof c.label === 'string')
            .map((c) => ({
              id: String(c.id || ''),
              label: c.label.slice(0, 160),
              state: ['pass', 'flag', 'open'].includes(c.state) ? c.state : 'open',
              note: typeof c.note === 'string' ? c.note.slice(0, 200) : '',
            }))
        : [];

      const nowIso = new Date().toISOString();
      meta = {
        id,
        dirName,
        previewSlug: slug,
        previewTitle: target?.title || data.previewTitle || slug,
        channelId: target?.channelId || target?.meta?.channelId || null,
        meta: target?.meta || null,
        status: 'open',
        reviewMode: audioName ? 'voice' : 'silent',
        createdAt: nowIso,
        durationSec: safeNonNeg(data.durationSec, 0),
        clientWidth: Math.round(safeNonNeg(data.clientWidth, 0)),
        clientHeight: Math.round(safeNonNeg(data.clientHeight, 0)),
        isMobile: Boolean(data.isMobile),
        audioFile: audioName,
        drawings: savedDrawings,
        checklist,
        eventCount: events.length,
        noteCount: events.filter((e) => e.kind === 'note').length,
        dir: outDir,
      };

      writeAtomicFile(path.join(stageDir, 'timeline.json'), JSON.stringify({ meta, events }, null, 2));
      writeAtomicFile(path.join(stageDir, 'status.json'), JSON.stringify({
        status: 'open',
        updatedAt: nowIso,
        resolvedBy: null,
        note: '',
      }, null, 2));
      writeAtomicFile(path.join(stageDir, 'summary.md'), buildSummaryMarkdown(meta, events, savedDrawings, audioName));
      fs.renameSync(stageDir, outDir);
    } catch (err) {
      try {
        fs.rmSync(stageDir, { recursive: true, force: true });
      } catch (_) {}
      throw err;
    }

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
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(timelinePath, 'utf8'));
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || !parsed.meta) return null;
    const liveStatus = this._readStatus(found.dirPath);
    if (liveStatus?.status) parsed.meta.status = liveStatus.status;
    writeAtomicFile(path.join(found.dirPath, 'transcript.json'), JSON.stringify(transcript, null, 2));
    parsed.meta.transcriptFile = 'transcript.json';
    writeAtomicFile(timelinePath, JSON.stringify(parsed, null, 2));
    const md = buildSummaryMarkdown(
      parsed.meta,
      parsed.events || [],
      parsed.meta.drawings || [],
      parsed.meta.audioFile || null,
      transcript,
    );
    writeAtomicFile(path.join(found.dirPath, 'summary.md'), md);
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
      writeAtomicFile(timelinePath, JSON.stringify(parsed, null, 2));
    } catch (_) {}
  }

  listReviews({ slug = null, status = null, limit = 50 } = {}) {
    if (!fs.existsSync(this.reviewsDir)) return [];
    const dirs = fs
      .readdirSync(this.reviewsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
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

    let timeline = { meta: { id: dirName }, events: [] };
    if (fs.existsSync(timelinePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(timelinePath, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        timeline = parsed;
      } catch {
        return null;
      }
    }
    const status = this._readStatus(dirPath);
    const summary = fs.existsSync(summaryPath) ? fs.readFileSync(summaryPath, 'utf8') : '';
    let transcript = null;
    if (fs.existsSync(transcriptPath)) {
      try {
        transcript = JSON.parse(fs.readFileSync(transcriptPath, 'utf8'));
      } catch {
        transcript = null;
      }
    }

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
    writeAtomicFile(path.join(found.dirPath, 'status.json'), JSON.stringify(next, null, 2));

    const timelinePath = path.join(found.dirPath, 'timeline.json');
    if (fs.existsSync(timelinePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(timelinePath, 'utf8'));
        parsed.meta.status = status;
        writeAtomicFile(timelinePath, JSON.stringify(parsed, null, 2));
        const transcriptPath = path.join(found.dirPath, 'transcript.json');
        const transcript = fs.existsSync(transcriptPath)
          ? JSON.parse(fs.readFileSync(transcriptPath, 'utf8'))
          : null;
        writeAtomicFile(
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
    const rawFile = String(fileName || '');
    if (!rawFile || rawFile.includes('\0') || rawFile.startsWith('.')) return null;
    const cleanFile = path.basename(rawFile);
    if (!cleanFile || cleanFile !== rawFile || cleanFile === '.' || cleanFile === '..') return null;
    let full;
    try {
      full = assertPathInside(found.dirPath, cleanFile);
    } catch {
      return null;
    }
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return null;
    return full;
  }
}
