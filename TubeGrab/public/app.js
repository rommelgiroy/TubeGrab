'use strict';

const $ = (sel) => document.querySelector(sel);

const els = {
  form: $('#urlForm'),
  urlInput: $('#urlInput'),
  fetchBtn: $('#fetchBtn'),
  pasteBtn: $('#pasteBtn'),
  sampleBtn: $('#sampleBtn'),
  playlistToggle: $('#playlistToggle'),
  formError: $('#formError'),
  loadingCard: $('#loadingCard'),
  loadingText: $('#loadingText'),
  cancelFetchBtn: $('#cancelFetchBtn'),
  resultCard: $('#resultCard'),
  playlistCard: $('#playlistCard'),
  jobsList: $('#jobsList'),
  emptyState: $('#emptyState'),
  clearBtn: $('#clearBtn'),
  healthBadge: $('#healthBadge'),
  toasts: $('#toasts'),
};

let currentVideo = null;   // normalized single-video info
let currentPlaylist = null;
let activeInfoController = null; // AbortController for the in-flight /api/info request
let infoAbortReason = null;      // 'timeout' | 'cancelled' when aborting
let jobsSignature = '';
const jobStatuses = new Map();

/* -------------------------------------------------------------- utilities */

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

function formatDuration(sec) {
  if (sec == null || isNaN(sec)) return '';
  sec = Math.round(Number(sec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

function formatCount(n) {
  if (n == null) return '';
  return Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(Number(n));
}

function toast(msg, type = '') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  els.toasts.appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; setTimeout(() => el.remove(), 250); }, 4200);
}

function showFormError(msg) {
  if (!msg) { els.formError.hidden = true; els.formError.textContent = ''; return; }
  els.formError.textContent = msg;
  els.formError.hidden = false;
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

const downloadIcon = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 11 5 5 5-5"/><path d="M4 21h16"/></svg>';

/* ---------------------------------------------------------------- health */

async function checkHealth() {
  try {
    const h = await api('/api/health');
    if (h.ok) {
      els.healthBadge.textContent = `yt-dlp ${h.ytdlpVersion}`;
      els.healthBadge.classList.add('ok');
    } else {
      els.healthBadge.textContent = 'yt-dlp not found';
      els.healthBadge.classList.add('bad');
      els.healthBadge.title = h.hint || '';
      toast('yt-dlp is not installed on the server. See the README setup steps.', 'error');
    }
  } catch {
    els.healthBadge.textContent = 'Server offline';
    els.healthBadge.classList.add('bad');
  }
}

/* ------------------------------------------------------------ fetch info */

function guessedUrl() {
  return els.urlInput.value.trim();
}

function autoDetectPlaylist() {
  const url = guessedUrl();
  if (!url) return;
  try {
    const u = new URL(url);
    const hasList = u.searchParams.has('list');
    const hasVideo = u.searchParams.has('v') || u.pathname.startsWith('/shorts/') || u.pathname.startsWith('/live/');
    if (hasList && !hasVideo) els.playlistToggle.checked = true;
  } catch { /* not a URL yet */ }
}

async function fetchInfo(url) {
  showFormError('');
  els.loadingCard.hidden = false;
  els.resultCard.hidden = true;
  els.playlistCard.hidden = true;
  els.fetchBtn.disabled = true;
  els.fetchBtn.querySelector('span').textContent = 'Fetching…';
  els.loadingText.textContent = 'Contacting YouTube and listing every available quality…';

  // Hard client-side deadline + Cancel button, so the spinner can never
  // run forever even if the server/yt-dlp stalls.
  const controller = new AbortController();
  activeInfoController = controller;
  infoAbortReason = null;
  const timers = [
    setTimeout(() => { els.loadingText.textContent = 'Still working — YouTube is sometimes slow to respond…'; }, 12000),
    setTimeout(() => { els.loadingText.textContent = 'This is taking longer than usual. It will stop automatically in a few seconds…'; }, 35000),
    setTimeout(() => { infoAbortReason = 'timeout'; controller.abort(); }, 65000),
  ];

  try {
    const info = await api('/api/info', {
      method: 'POST',
      body: JSON.stringify({ url, playlist: els.playlistToggle.checked }),
      signal: controller.signal,
    });
    if (info.kind === 'playlist') {
      currentPlaylist = info;
      currentVideo = null;
      renderPlaylist(info);
      els.playlistCard.hidden = false;
    } else {
      currentVideo = info;
      currentPlaylist = null;
      renderVideo(info);
      els.resultCard.hidden = false;
    }
    els.resultCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    if (err.name === 'AbortError') {
      const msg = infoAbortReason === 'timeout'
        ? 'Fetching timed out after 65 seconds — YouTube did not respond. Check that the link is a specific video (not a channel/search page) and try again.'
        : 'Cancelled.';
      showFormError(msg);
      if (infoAbortReason === 'timeout') toast(msg, 'error');
    } else {
      showFormError(err.message);
      toast(err.message, 'error');
    }
  } finally {
    timers.forEach(clearTimeout);
    if (activeInfoController === controller) activeInfoController = null;
    els.loadingCard.hidden = true;
    els.fetchBtn.disabled = false;
    els.fetchBtn.querySelector('span').textContent = 'Get video';
  }
}

/* ---------------------------------------------------------- render video */

function codecLabel(f) {
  const parts = [];
  if (f.hasVideo) parts.push(`${f.ext} video${f.vcodec ? ` · ${f.vcodec.split('.')[0]}` : ''}${f.fps ? ` · ${Math.round(f.fps)}fps` : ''}`);
  if (f.hasAudio) parts.push(`${f.ext} audio${f.abr ? ` · ${Math.round(f.abr)}kbps` : ''}`);
  return parts.join(' + ');
}

function renderVideo(info) {
  const combined = info.formats.filter((f) => f.hasVideo && f.hasAudio);
  const videoOnly = info.formats.filter((f) => f.hasVideo && !f.hasAudio);
  const audioOnly = info.formats.filter((f) => !f.hasVideo && f.hasAudio);
  const bestRow = combined[0] || videoOnly[0] || null;

  const videoRows = [
    ...combined.map((f) => ({ f, merge: false, kindLabel: 'Video + audio' })),
    ...videoOnly.map((f) => ({ f, merge: true, kindLabel: 'Video only' })),
  ];

  const videoTable = videoRows.length ? `
    <div class="table-scroll"><table class="format-table">
      <thead><tr><th>Quality</th><th>Type</th><th>Size</th><th></th></tr></thead>
      <tbody>
      ${videoRows.map(({ f, merge, kindLabel }) => `
        <tr>
          <td class="quality">${esc(f.qualityLabel || '—')}
            ${bestRow && f.formatId === bestRow.formatId ? '<span class="badge badge-best">Best</span>' : ''}
            ${merge ? '<span class="badge badge-merge">+ best audio</span>' : ''}
          </td>
          <td><span class="sub">${esc(kindLabel)} · ${esc(codecLabel(f))}</span></td>
          <td>${esc(f.filesizeLabel)}</td>
          <td class="row-dl"><button type="button" class="dl-btn" data-action="dl-format" data-format="${esc(f.formatId)}" data-merge="${merge ? '1' : '0'}">${downloadIcon} MP4</button></td>
        </tr>`).join('')}
      </tbody>
    </table></div>` : '<p class="sub">No video formats were returned for this title.</p>';

  const audioTable = audioOnly.length ? `
    <div class="table-scroll"><table class="format-table">
      <thead><tr><th>Audio</th><th>Bitrate</th><th>Size</th><th></th></tr></thead>
      <tbody>
      ${audioOnly.map((f) => `
        <tr>
          <td class="quality">${esc(f.ext.toUpperCase())}<span class="sub"> · ${esc((f.acodec || '').split('.')[0])}</span></td>
          <td>${f.abr ? `${Math.round(f.abr)} kbps` : f.tbr ? `${Math.round(f.tbr)} kbps` : '—'}</td>
          <td>${esc(f.filesizeLabel)}</td>
          <td class="row-dl"><button type="button" class="dl-btn" data-action="dl-audio-format" data-format="${esc(f.formatId)}">${downloadIcon} Download</button></td>
        </tr>`).join('')}
      </tbody>
    </table></div>` : '<p class="sub">No audio-only formats were returned.</p>';

  const desc = info.description || '';
  const descShort = desc.length > 300 ? `${desc.slice(0, 300)}…` : desc;

  els.resultCard.innerHTML = `
    <div class="result-top">
      <a class="thumb-wrap" href="${esc(info.webpageUrl || '#')}" target="_blank" rel="noopener" title="Watch on YouTube">
        <img src="${esc(info.thumbnail || '')}" alt="${esc(info.title)} thumbnail" loading="lazy" />
        ${info.isLive ? '<span class="thumb-live">LIVE</span>' : ''}
        ${info.duration ? `<span class="thumb-duration">${esc(formatDuration(info.duration))}</span>` : ''}
      </a>
      <div>
        <h2 class="result-title">${esc(info.title)}</h2>
        ${info.uploader ? `
          <div class="channel-row">
            <span class="channel-avatar" aria-hidden="true">${esc(info.uploader.trim().charAt(0).toUpperCase())}</span>
            ${info.channelUrl
              ? `<a class="channel-link" href="${esc(info.channelUrl)}" target="_blank" rel="noopener">${esc(info.channel || info.uploader)}</a>`
              : `<span>${esc(info.channel || info.uploader)}</span>`}
          </div>` : ''}
        <p class="meta-row">
          ${info.viewCount != null ? `<span>${esc(formatCount(info.viewCount))} views</span>` : ''}
          ${info.uploadDate ? `<span>${esc(info.uploadDate)}</span>` : ''}
          ${info.likeCount != null ? `<span>${esc(formatCount(info.likeCount))} likes</span>` : ''}
        </p>
        <div class="quick-actions">
          <button type="button" class="dl-btn primary" data-action="dl-best">${downloadIcon} Best MP4</button>
          <button type="button" class="dl-btn" data-action="dl-extract" data-audio="mp3">${downloadIcon} MP3 audio</button>
          ${info.thumbnail ? `<a class="dl-btn" href="${esc(info.thumbnail)}" target="_blank" rel="noopener">${downloadIcon} Thumbnail</a>` : ''}
          <a class="dl-btn" href="${esc(info.webpageUrl || '#')}" target="_blank" rel="noopener">Open on YouTube</a>
        </div>
        ${desc ? `<p class="description" id="descText">${esc(descShort)}</p>
          ${desc.length > 300 ? '<button type="button" class="link-btn" data-action="toggle-desc" data-full="1">Show more</button>' : ''}` : ''}
      </div>
    </div>

    <div class="tabs" role="tablist">
      <button type="button" class="tab-btn active" data-action="tab" data-tab="video">Video (${videoRows.length})</button>
      <button type="button" class="tab-btn" data-action="tab" data-tab="audio">Audio (${audioOnly.length})</button>
    </div>

    <div id="tab-video">${videoTable}
      ${videoOnly.length ? '<p class="sub" style="margin-top:10px">“Video only” rows are merged with the best matching audio automatically — that is normal for 1080p and above.</p>' : ''}
    </div>
    <div id="tab-audio" hidden>
      <div class="quick-actions" style="margin-bottom:14px">
        <span class="sub">Convert to:</span>
        ${['mp3', 'm4a', 'opus', 'wav', 'flac'].map((fmt) => `<button type="button" class="dl-btn" data-action="dl-extract" data-audio="${fmt}">${downloadIcon} ${esc(fmt.toUpperCase())}${fmt === 'mp3' ? ' · best quality' : ''}</button>`).join('')}
      </div>
      <p class="sub" style="margin-bottom:8px">Or grab the original audio track exactly as uploaded:</p>
      ${audioTable}
    </div>`;
  els.resultCard.dataset.fullDesc = desc;
}

/* -------------------------------------------------------- render playlist */

function renderPlaylist(info) {
  els.playlistCard.innerHTML = `
    <h2 class="result-title">${esc(info.title)}</h2>
    <p class="meta-row">
      ${info.uploader ? `<span>By ${esc(info.uploader)}</span>` : ''}
      <span>${esc(info.totalCount)} videos</span>
      ${info.truncated ? `<span>Showing first ${esc(info.shownCount)}</span>` : ''}
    </p>
    <div class="playlist-actions">
      <button type="button" class="dl-btn primary" data-action="dl-playlist" data-audio="0">${downloadIcon} Download all as MP4 (ZIP)</button>
      <button type="button" class="dl-btn" data-action="dl-playlist" data-audio="1">${downloadIcon} Download all as MP3 (ZIP)</button>
    </div>
    <div class="playlist-list">
      ${info.entries.map((e) => `
        <div class="playlist-item">
          <span class="p-index">${esc(e.index)}</span>
          ${e.thumbnail ? `<img class="p-thumb" src="${esc(e.thumbnail)}" alt="" loading="lazy" onerror="if(!this.dataset.fbk){this.dataset.fbk='1';this.src='https://i.ytimg.com/vi/${esc(e.id)}/hqdefault.jpg'}else{this.style.visibility='hidden'}" />` : '<span class="p-thumb"></span>'}
          <div class="p-meta">
            <div class="p-title" title="${esc(e.title)}">${esc(e.title)}</div>
            <div class="p-sub">${e.uploader ? `${esc(e.uploader)} · ` : ''}${e.duration ? esc(formatDuration(e.duration)) : ''}</div>
          </div>
          <button type="button" class="dl-btn" data-action="entry-mp4" data-url="${esc(e.webpageUrl)}" data-title="${esc(e.title)}" title="Download this video as MP4">${downloadIcon} MP4</button>
          <button type="button" class="dl-btn" data-action="entry-mp3" data-url="${esc(e.webpageUrl)}" data-title="${esc(e.title)}" title="Download this video as MP3">${downloadIcon} MP3</button>
          <button type="button" class="icon-btn" data-action="entry-load" data-url="${esc(e.webpageUrl)}">Open</button>
        </div>`).join('')}
    </div>`;
}

/* -------------------------------------------------------------- downloads */

async function startDownload(payload) {
  try {
    const { job } = await api('/api/download', { method: 'POST', body: JSON.stringify(payload) });
    if (job.status === 'error') {
      toast(job.error || 'Could not start download', 'error');
      refreshJobs(true);
      return;
    }
    toast('Download started — track progress below.');
    refreshJobs(true);
    document.getElementById('downloads').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    toast(err.message, 'error');
  }
}

function renderJobs(list) {
  els.emptyState.hidden = list.length > 0;
  const cards = list.map((job) => {
    const pct = Math.min(100, Math.max(0, job.progress || 0));
    const active = job.status === 'downloading' || job.status === 'processing';
    const meta = [];
    if (active) {
      meta.push(`<span>${pct}%</span>`);
      if (job.downloaded) meta.push(`<span>${esc(job.downloaded)} downloaded</span>`);
      if (job.speed) meta.push(`<span>${esc(job.speed)}</span>`);
      if (job.eta) meta.push(`<span>ETA ${esc(job.eta)}</span>`);
      if (job.status === 'processing') meta.push('<span>Merging / converting with ffmpeg…</span>');
    } else if (job.status === 'complete') {
      meta.push(`<span>${esc(job.fileSizeLabel || '')}</span>`);
      if (job.fileCount) meta.push(`<span>${esc(job.fileCount)} file(s)</span>`);
      if (job.savedTo) meta.push(`<span>Saved to ${esc(job.savedTo)}</span>`);
    }
    return `
      <article class="job-card">
        <div class="job-top">
          <span class="job-title" title="${esc(job.title)}">${esc(job.title)}</span>
          <span class="job-status st-${esc(job.status)}">${esc(job.status)}</span>
        </div>
        ${active ? `<div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>` : ''}
        ${job.status === 'complete' ? `<div class="progress-track"><div class="progress-fill done" style="width:100%"></div></div>` : ''}
        ${meta.length ? `<div class="job-meta">${meta.join('')}</div>` : ''}
        ${job.error ? `<p class="job-error">${esc(job.error)}</p>` : ''}
        <div class="job-actions">
          ${job.status === 'complete' ? `<a class="dl-btn primary" href="${esc(job.downloadUrl)}" download="${esc(job.filename || '')}">${downloadIcon} Download a copy</a>` : ''}
          ${active ? `<button type="button" class="icon-btn" data-action="job-cancel" data-id="${esc(job.id)}">Cancel</button>` : ''}
          <button type="button" class="icon-btn danger" data-action="job-delete" data-id="${esc(job.id)}">Remove</button>
        </div>
      </article>`;
  }).join('');

  // Keep the empty-state node; replace everything else.
  els.jobsList.querySelectorAll('.job-card').forEach((n) => n.remove());
  els.jobsList.insertAdjacentHTML('beforeend', cards);

  for (const job of list) {
    const prev = jobStatuses.get(job.id);
    if (prev && prev !== 'complete' && job.status === 'complete') toast(`Saved to your Downloads folder: ${job.filename || job.title}`, 'ok');
    if (prev && !['error', 'cancelled', 'complete'].includes(prev) && job.status === 'error') toast(`Download failed: ${job.title}`, 'error');
    jobStatuses.set(job.id, job.status);
  }
}

async function refreshJobs(force = false) {
  try {
    const { jobs } = await api('/api/jobs');
    const sig = jobs.map((j) => [j.id, j.status, j.progress, j.filename, j.error].join(':')).join('|');
    if (force || sig !== jobsSignature) {
      jobsSignature = sig;
      renderJobs(jobs);
    }
  } catch { /* server busy; next poll retries */ }
}

/* ---------------------------------------------------------------- actions */

document.addEventListener('click', async (ev) => {
  const el = ev.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;

  if (action === 'tab') {
    const tab = el.dataset.tab;
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b === el));
    $('#tab-video').hidden = tab !== 'video';
    $('#tab-audio').hidden = tab !== 'audio';
    return;
  }

  if (action === 'toggle-desc') {
    const descEl = $('#descText');
    if (!descEl) return;
    const expanded = el.dataset.full === '1';
    descEl.textContent = expanded ? els.resultCard.dataset.fullDesc : `${els.resultCard.dataset.fullDesc.slice(0, 300)}…`;
    el.textContent = expanded ? 'Show less' : 'Show more';
    el.dataset.full = expanded ? '0' : '1';
    return;
  }

  if (action === 'job-cancel') {
    await api(`/api/jobs/${el.dataset.id}/cancel`, { method: 'POST' }).catch(() => {});
    refreshJobs(true);
    return;
  }
  if (action === 'job-delete') {
    await api(`/api/jobs/${el.dataset.id}`, { method: 'DELETE' }).catch(() => {});
    jobStatuses.delete(el.dataset.id);
    refreshJobs(true);
    return;
  }

  // Video-scoped downloads need a loaded single video.
  if (!currentVideo && !currentPlaylist && !action.startsWith('entry-')) return;

  if (action === 'dl-best') {
    startDownload({ url: currentVideo.webpageUrl || guessedUrl(), mode: 'best', title: currentVideo.title });
  } else if (action === 'dl-format') {
    startDownload({
      url: currentVideo.webpageUrl || guessedUrl(),
      mode: 'format',
      formatId: el.dataset.format,
      mergeWithAudio: el.dataset.merge === '1',
      title: currentVideo.title,
    });
  } else if (action === 'dl-audio-format') {
    startDownload({ url: currentVideo.webpageUrl || guessedUrl(), mode: 'audio-format', formatId: el.dataset.format, title: currentVideo.title });
  } else if (action === 'dl-extract') {
    startDownload({ url: currentVideo.webpageUrl || guessedUrl(), mode: 'extract', audioFormat: el.dataset.audio, title: currentVideo.title });
  } else if (action === 'dl-playlist') {
    startDownload({
      url: guessedUrl(),
      mode: 'playlist',
      playlistAudio: el.dataset.audio === '1',
      audioFormat: 'mp3',
      title: currentPlaylist ? currentPlaylist.title : 'playlist',
    });
  } else if (action === 'entry-mp4') {
    startDownload({ url: el.dataset.url, mode: 'best', title: el.dataset.title });
  } else if (action === 'entry-mp3') {
    startDownload({ url: el.dataset.url, mode: 'extract', audioFormat: 'mp3', title: el.dataset.title });
  } else if (action === 'entry-load') {
    els.urlInput.value = el.dataset.url;
    els.playlistToggle.checked = false;
    fetchInfo(el.dataset.url);
  }
});

/* ------------------------------------------------------------------ wiring */

els.form.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const url = guessedUrl();
  if (!url) { showFormError('Paste a YouTube link first.'); els.urlInput.focus(); return; }
  try { new URL(url); } catch { showFormError('That doesn’t look like a valid URL.'); return; }
  fetchInfo(url);
});

els.urlInput.addEventListener('input', autoDetectPlaylist);
els.urlInput.addEventListener('paste', () => setTimeout(autoDetectPlaylist, 0));

els.pasteBtn.addEventListener('click', async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (text) {
      els.urlInput.value = text.trim();
      autoDetectPlaylist();
      els.urlInput.focus();
    } else {
      toast('Clipboard is empty — press Ctrl+V in the box.');
    }
  } catch {
    els.urlInput.focus();
    toast('Clipboard access was blocked — press Ctrl+V in the box.');
  }
});

els.sampleBtn.addEventListener('click', () => {
  els.urlInput.value = 'https://www.youtube.com/watch?v=aqz-KE-bpKQ';
  els.playlistToggle.checked = false;
  fetchInfo(els.urlInput.value);
});

els.cancelFetchBtn.addEventListener('click', () => {
  if (!activeInfoController) return;
  infoAbortReason = 'cancelled';
  activeInfoController.abort();
});

els.clearBtn.addEventListener('click', async () => {
  await api('/api/jobs/clear-completed', { method: 'POST' }).catch(() => {});
  jobStatuses.clear();
  refreshJobs(true);
});

checkHealth();
refreshJobs(true);
setInterval(() => refreshJobs(false), 1500);
