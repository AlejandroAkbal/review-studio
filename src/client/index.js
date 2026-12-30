const BOOT = window.__HUB_BOOT__ || { version: '', targets: [], reviews: [] };

const versionEl = document.getElementById('hub-version');
const targetsGrid = document.getElementById('targets-grid');
const targetsCount = document.getElementById('targets-count');
const targetsEmpty = document.getElementById('targets-empty');
const reviewsList = document.getElementById('reviews-list');
const reviewsEmpty = document.getElementById('reviews-empty');
const sseDot = document.getElementById('sse-dot');
const sseLabel = document.getElementById('sse-label');
const filterBtns = document.querySelectorAll('.filter-btn');

let targets = BOOT.targets || [];
let reviews = BOOT.reviews || [];
let activeFilter = 'all';

if (BOOT.version) versionEl.textContent = `v${BOOT.version}`;

function formatDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function formatDate(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

function renderTargets() {
  targetsGrid.innerHTML = '';
  targetsCount.textContent = `${targets.length} configured`;
  targetsEmpty.hidden = targets.length > 0;

  for (const t of targets) {
    const a = document.createElement('a');
    a.className = 'target-card';
    a.href = `/__review/p/${encodeURIComponent(t.slug)}`;

    const top = document.createElement('div');
    top.className = 'target-card-top';

    const title = document.createElement('span');
    title.className = 'target-card-title';
    title.textContent = t.title;

    const kind = document.createElement('span');
    kind.className = 'meta-badge';
    kind.textContent = t.kind || 'web';

    top.append(title, kind);
    a.appendChild(top);

    if (t.description) {
      const desc = document.createElement('p');
      desc.className = 'target-card-desc';
      desc.textContent = t.description;
      a.appendChild(desc);
    }

    const meta = document.createElement('div');
    meta.className = 'target-card-meta';
    meta.textContent = `${t.variantCount} version${t.variantCount === 1 ? '' : 's'}${t.pageCount ? ` · ${t.pageCount} pages` : ''}`;
    a.appendChild(meta);

    targetsGrid.appendChild(a);
  }
}

async function loadReviewDetails(item, bodyEl) {
  if (bodyEl.dataset.loaded === '1') return;
  bodyEl.dataset.loaded = '1';
  bodyEl.textContent = 'Loading…';

  try {
    const res = await fetch(`/__review/api/reviews/${encodeURIComponent(item.dirName)}`);
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || 'Failed to load');
    const rev = data.review;

    bodyEl.innerHTML = '';

    const actions = document.createElement('div');
    actions.className = 'review-actions';

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'action-btn primary';
    const isResolved = rev.meta?.status === 'resolved';
    toggleBtn.textContent = isResolved ? 'Reopen' : 'Mark Resolved';
    toggleBtn.addEventListener('click', async () => {
      const nextStatus = rev.meta?.status === 'resolved' ? 'open' : 'resolved';
      const patchRes = await fetch(`/__review/api/reviews/${encodeURIComponent(item.dirName)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          ...(BOOT.csrfToken ? { 'X-Review-Studio-Csrf': BOOT.csrfToken } : {}),
        },
        body: JSON.stringify({ status: nextStatus, resolvedBy: 'human' }),
      });
      if (patchRes.ok) await refreshAll();
    });

    const openLink = document.createElement('a');
    openLink.className = 'action-btn';
    openLink.style.textDecoration = 'none';
    openLink.style.display = 'inline-flex';
    openLink.style.alignItems = 'center';
    openLink.href = `/__review/p/${encodeURIComponent(item.slug)}`;
    openLink.textContent = 'Open Target';

    actions.append(toggleBtn, openLink);
    bodyEl.appendChild(actions);

    if (rev.meta?.audioFile) {
      const audio = document.createElement('audio');
      audio.className = 'review-audio';
      audio.controls = true;
      audio.preload = 'metadata';
      audio.src = `/__review/api/reviews/${encodeURIComponent(item.dirName)}/files/${encodeURIComponent(rev.meta.audioFile)}`;
      bodyEl.appendChild(audio);
    }

    const drawings = Array.isArray(rev.meta?.drawings) ? rev.meta.drawings : [];
    if (drawings.length) {
      const grid = document.createElement('div');
      grid.className = 'drawings-grid';
      for (const dr of drawings) {
        const link = document.createElement('a');
        const src = `/__review/api/reviews/${encodeURIComponent(item.dirName)}/files/${encodeURIComponent(dr.file)}`;
        link.href = src;
        link.target = '_blank';
        link.rel = 'noopener';
        const img = document.createElement('img');
        img.src = src;
        img.alt = `Annotation ${dr.file}`;
        img.loading = 'lazy';
        link.appendChild(img);
        grid.appendChild(link);
      }
      bodyEl.appendChild(grid);
    }

    const pre = document.createElement('pre');
    pre.className = 'summary-pre';
    pre.textContent = rev.summary || 'No summary recorded.';
    bodyEl.appendChild(pre);
  } catch (err) {
    bodyEl.dataset.loaded = '';
    bodyEl.textContent = `Could not load review: ${err?.message || 'error'}`;
  }
}

function renderReviews() {
  reviewsList.innerHTML = '';
  const filtered = reviews.filter((r) => {
    if (activeFilter === 'open') return r.status !== 'resolved';
    if (activeFilter === 'resolved') return r.status === 'resolved';
    return true;
  });

  reviewsEmpty.hidden = filtered.length > 0;

  for (const item of filtered) {
    const details = document.createElement('details');
    details.className = 'review-item';

    const summary = document.createElement('summary');
    summary.className = 'review-summary';

    const left = document.createElement('div');
    left.className = 'review-left';

    const titleRow = document.createElement('div');
    titleRow.className = 'review-title-row';

    const title = document.createElement('span');
    title.className = 'review-title';
    title.textContent = item.title;

    const statusTag = document.createElement('span');
    statusTag.className = `status-tag ${item.status || 'open'}`;
    statusTag.textContent = item.status || 'open';

    titleRow.append(title, statusTag);

    const bits = [
      formatDate(item.createdAt),
      formatDuration(item.durationSec),
      `${item.eventCount} events`,
    ];
    if (item.drawingCount) bits.push(`${item.drawingCount} drawing${item.drawingCount > 1 ? 's' : ''}`);
    if (item.noteCount) bits.push(`${item.noteCount} note${item.noteCount > 1 ? 's' : ''}`);
    if (!item.audioFile) bits.push('silent');

    const meta = document.createElement('div');
    meta.className = 'review-meta';
    meta.textContent = bits.filter(Boolean).join(' · ');

    left.append(titleRow, meta);
    summary.appendChild(left);

    const body = document.createElement('div');
    body.className = 'review-body';

    details.addEventListener('toggle', () => {
      if (details.open) loadReviewDetails(item, body);
    });

    details.append(summary, body);
    reviewsList.appendChild(details);
  }
}

async function refreshAll() {
  try {
    const [tRes, rRes] = await Promise.all([
      fetch('/__review/api/targets'),
      fetch('/__review/api/reviews?limit=50'),
    ]);
    if (tRes.ok) {
      const tData = await tRes.json();
      targets = Object.entries(tData.targets || {}).map(([slug, t]) => ({
        slug,
        title: t.title,
        description: t.description || '',
        kind: t.kind || 'web',
        variantCount: (t.variants || []).length,
        pageCount: (t.pages || []).length,
      }));
      renderTargets();
    }
    if (rRes.ok) {
      const rData = await rRes.json();
      reviews = rData.reviews || [];
      renderReviews();
    }
  } catch (_) {}
}

filterBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    activeFilter = btn.dataset.filter || 'all';
    filterBtns.forEach((b) => b.setAttribute('aria-pressed', b === btn ? 'true' : 'false'));
    renderReviews();
  });
});

// Live updates via SSE
try {
  const es = new EventSource('/__review/api/events');
  es.addEventListener('connected', () => {
    sseDot.classList.remove('offline');
    sseLabel.textContent = 'Live';
  });
  es.addEventListener('review_saved', refreshAll);
  es.addEventListener('review_status', refreshAll);
  es.addEventListener('target_updated', refreshAll);
  es.onerror = () => {
    sseDot.classList.add('offline');
    sseLabel.textContent = 'Reconnecting…';
  };
} catch (_) {
  sseDot.classList.add('offline');
  sseLabel.textContent = 'Offline';
}

renderTargets();
renderReviews();
