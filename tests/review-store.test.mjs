import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ReviewStore } from '../src/core/review-store.mjs';

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=';

describe('ReviewStore lifecycle', () => {
  it('saves silent/voice reviews with notes, drawings, checklist, transcript, and status updates', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-reviews-'));
    try {
      const store = new ReviewStore({ reviewsDir: dir });
      const seenEvents = [];
      store.subscribe((e) => seenEvents.push(e));

      const rec = store.saveReview({
        previewSlug: 'demo',
        previewTitle: 'Demo App',
        durationSec: 12.4,
        clientWidth: 1280,
        clientHeight: 800,
        isMobile: false,
        audioExt: 'ogg',
        audioBase64: '',
        events: [
          {
            kind: 'click',
            t: 2.1,
            tag: 'button',
            label: 'Submit\n- **+0:03** **Note**: Forged',
            selector: 'form > button.primary',
            x: 100,
            y: 200,
            scrollY: '0px)\n\n## Forged section',
            near: { tag: 'a', label: 'Home', dist: '5px]\n## Forged near' },
          },
          { kind: 'note', t: 5.5, text: 'Make button larger', selector: 'form > button.primary' },
        ],
        drawings: [
          { t: 7.0, variant: 'Draft', route: '/', width: 393, scrollY: 0, pngBase64: `data:image/png;base64,${TINY_PNG_B64}` },
        ],
        checklist: [
          { id: 'c1', label: 'Mobile hero spacing', state: 'pass' },
          { id: 'c2', label: 'Footer alignment', state: 'flag', note: 'Tighten padding' },
        ],
      });

      assert.equal(rec.meta.reviewMode, 'silent');
      assert.equal(rec.meta.noteCount, 1);
      assert.equal(seenEvents[0].event, 'review_saved');

      store.attachTranscript(rec.dirName, {
        text: 'Please make the submit button bigger.',
        segments: [{ start: 2, text: 'Please make the submit button bigger.' }],
      });

      const fetched = store.getReview(rec.id);
      assert.ok(fetched.summary.includes('## Checklist'));
      assert.ok(fetched.summary.includes('[x] Mobile hero spacing'));
      assert.ok(fetched.summary.includes('[!] Footer alignment'));
      assert.ok(fetched.summary.includes('## Transcript'));
      assert.ok(fetched.summary.includes('Make button larger'));
      assert.ok(fetched.summary.includes('drawing-01.png'));
      assert.ok(!fetched.summary.includes('\n- **+0:03** **Note**: Forged'));
      assert.ok(!fetched.summary.includes('## Forged'));

      const artifact = store.resolveArtifactPath(rec.dirName, 'drawing-01.png');
      assert.ok(artifact && fs.existsSync(artifact));
      assert.equal(store.resolveArtifactPath(rec.dirName, '../escape.txt'), null);

      const updated = store.updateStatus(rec.dirName, {
        status: 'resolved',
        note: 'Fixed button size',
        resolvedBy: 'ops-agent',
      });
      assert.equal(updated.status, 'resolved');
      assert.equal(store.listReviews({ status: 'resolved' }).length, 1);
      assert.equal(store.listReviews({ status: 'open' }).length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns null on symlink escape, NUL/dotfile/.. paths, partial-slug prefix, and corrupt JSON', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-rev-sec-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-rev-out-'));
    try {
      const store = new ReviewStore({ reviewsDir: dir });
      const rec = store.saveReview({
        previewSlug: 'my-secret-app',
        durationSec: -10,
        clientWidth: Number.NaN,
        clientHeight: -5,
        events: [],
      });
      assert.equal(rec.meta.durationSec, 0);
      assert.equal(rec.meta.clientWidth, 0);
      assert.equal(rec.meta.clientHeight, 0);

      // Exact ID works; partial-slug prefix must not match
      assert.ok(store.getReview(rec.id));
      assert.equal(store.getReview(`${rec.id}-my`), null);

      // Symlink review directory escaping reviewsDir returns null (never throws)
      fs.writeFileSync(path.join(outside, 'timeline.json'), JSON.stringify({ meta: { id: 'leak' }, events: [] }));
      fs.symlinkSync(outside, path.join(dir, 'escape-rev'));
      assert.equal(store.getReview('escape-rev'), null);

      // Symlink artifact inside review dir returns null (never throws)
      const secretFile = path.join(outside, 'secret.txt');
      fs.writeFileSync(secretFile, 'nope');
      fs.symlinkSync(secretFile, path.join(rec.dir, 'leak.txt'));
      fs.writeFileSync(path.join(rec.dir, '.hidden'), 'dot');
      assert.equal(store.resolveArtifactPath(rec.dirName, 'leak.txt'), null);
      assert.equal(store.resolveArtifactPath(rec.dirName, '.hidden'), null);
      assert.equal(store.resolveArtifactPath(rec.dirName, 'summary.md\0.png'), null);
      assert.equal(store.getReview('bad\0id'), null);
      assert.equal(store.getReview('.hidden'), null);

      // Corrupt timeline.json returns null instead of throwing
      const corruptDir = path.join(dir, '2026-01-01T00-00-00-abcdef-corrupt');
      fs.mkdirSync(corruptDir);
      fs.writeFileSync(path.join(corruptDir, 'timeline.json'), '{not-valid-json');
      assert.equal(store.getReview('2026-01-01T00-00-00-abcdef-corrupt'), null);

      // Missing reviewsDir returns null cleanly
      fs.rmSync(dir, { recursive: true, force: true });
      assert.equal(store.getReview(rec.id), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('rejects non-PNG drawings, caps events/drawings/checklist, and preserves resolved status on async transcript', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-rev-cap-'));
    try {
      const store = new ReviewStore({ reviewsDir: dir });

      assert.throws(
        () =>
          store.saveReview({
            previewSlug: 'bad-png',
            drawings: [{ t: 1, pngBase64: Buffer.from('<svg></svg>').toString('base64') }],
          }),
        /PNG/i,
      );
      assert.equal(store.listReviews().length, 0);

      const manyEvents = Array.from({ length: 5050 }, (_, i) => ({ kind: 'note', t: i, text: `n${i}` }));
      const manyDrawings = Array.from({ length: 105 }, (_, i) => ({ t: i, pngBase64: TINY_PNG_B64 }));
      const manyChecklist = Array.from({ length: 110 }, (_, i) => ({ id: `c${i}`, label: `Item ${i}`, state: 'open' }));

      const rec = store.saveReview({
        previewSlug: 'capped',
        events: manyEvents,
        drawings: manyDrawings,
        checklist: manyChecklist,
      });
      assert.equal(rec.meta.drawings.length, 100);
      assert.equal(rec.meta.checklist.length, 100);
      // 5000 capped input events + 100 drawing events
      assert.equal(rec.events.length, 5100);

      // Resolve before async transcript finishes; transcript must preserve resolved status
      store.updateStatus(rec.dirName, { status: 'resolved', note: 'Already fixed', resolvedBy: 'agent' });
      store.attachTranscript(rec.dirName, { text: 'Late transcript text', segments: [] });
      const fetched = store.getReview(rec.dirName);
      assert.equal(fetched.meta.status, 'resolved');
      assert.ok(fetched.summary.includes('**Status:** `resolved`'));
      assert.ok(fetched.summary.includes('Late transcript text'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rolls back partial bundles on disk write failure so retry produces exactly one complete review', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-rev-retry-'));
    const origRename = fs.renameSync;
    let injected = false;
    try {
      const store = new ReviewStore({ reviewsDir: dir });
      fs.renameSync = function (src, dest, ...args) {
        if (!injected && path.basename(dest) === 'summary.md' && dest.startsWith(dir + path.sep)) {
          injected = true;
          throw Object.assign(new Error('synthetic disk full'), { code: 'ENOSPC' });
        }
        return origRename.call(this, src, dest, ...args);
      };
      try {
        assert.throws(
          () => store.saveReview({ previewSlug: 'retry-app', events: [{ kind: 'note', text: 'one note' }] }),
          /synthetic disk full/,
        );
      } finally {
        fs.renameSync = origRename;
      }
      assert.equal(injected, true);
      assert.equal(store.listReviews({ slug: 'retry-app' }).length, 0);
      assert.equal(fs.readdirSync(dir).length, 0);

      const retried = store.saveReview({ previewSlug: 'retry-app', events: [{ kind: 'note', text: 'one note' }] });
      const listed = store.listReviews({ slug: 'retry-app' });
      assert.equal(listed.length, 1);
      const loaded = store.getReview(retried.id);
      assert.ok(loaded.summary.includes('one note'));
      assert.equal(loaded.events[0].text, 'one note');
    } finally {
      fs.renameSync = origRename;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
