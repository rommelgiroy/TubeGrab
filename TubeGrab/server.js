#!/usr/bin/env node
/**
 * TubeGrab — YouTube Downloader
 * Zero-dependency Node.js server (built-in modules only).
 * Downloads are performed by yt-dlp (+ ffmpeg for merging / audio extraction),
 * which must be installed on the machine running this server.
 */
'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile, spawnSync } = require('child_process');
const { URL } = require('url');

// Prefer deno for yt-dlp's JS challenge solver, fall back to node if deno is absent.
function hasCommand(cmd, args) {
  try {
    const r = spawnSync(cmd, args, { timeout: 4000, windowsHide: true });
    return r.status === 0;
  } catch {
    return false;
  }
}
const JS_RUNTIME_ARGS = hasCommand('deno', ['--version'])
  ? ['--js-runtimes', 'deno']
  : hasCommand('node', ['--version'])
    ? ['--js-runtimes', 'node']
    : [];

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');

/**
 * Finished downloads go to the OS "Downloads" folder
 * (~/Downloads, honouring XDG_DOWNLOAD_DIR / user-dirs.dirs on Linux).
 * Set TUBEGRAB_DOWNLOAD_DIR to override. While a job runs, yt-dlp writes
 * into a hidden staging subfolder inside it (.tubegrab/<jobId>/), which is
 * moved into place on completion — so startup cleanup can only ever touch
 * our own staging area, never the user's existing files.
 */
function getOsDownloadsDir() {
  if (process.env.TUBEGRAB_DOWNLOAD_DIR) return path.resolve(process.env.TUBEGRAB_DOWNLOAD_DIR);
  const expand = (p) => p.replace(/^\$HOME/, os.homedir()).replace(/^~(?=\/)/, os.homedir());
  if (process.env.XDG_DOWNLOAD_DIR) return expand(process.env.XDG_DOWNLOAD_DIR);
  if (process.platform === 'linux') {
    try {
      const dirsFile = path.join(os.homedir(), '.config', 'user-dirs.dirs');
      const match = fs.readFileSync(dirsFile, 'utf8').match(/^XDG_DOWNLOADS_DIR="?([^"\n]+)"?/m);
      if (match) return expand(match[1].trim());
    } catch { /* fall through to the default below */ }
  }
  return path.join(os.homedir(), 'Downloads');
}

let DOWNLOADS_DIR = getOsDownloadsDir();
let STAGING_DIR;
try {
  fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
  STAGING_DIR = path.join(DOWNLOADS_DIR, '.tubegrab');
  fs.mkdirSync(STAGING_DIR, { recursive: true });
} catch {
  // OS Downloads folder unavailable — fall back to ./downloads in the project.
  DOWNLOADS_DIR = path.join(ROOT, 'downloads');
  STAGING_DIR = DOWNLOADS_DIR;
  fs.mkdirSync(STAGING_DIR, { recursive: true });
}
fs.mkdirSync(PUBLIC_DIR, { recursive: true });

// Clear staging leftovers from a previous run (jobs are kept in memory only).
// Only ever deletes inside STAGING_DIR — never the user's Downloads files.
for (const entry of fs.readdirSync(STAGING_DIR)) {
  if (STAGING_DIR === DOWNLOADS_DIR && entry === '.gitkeep') continue;
  fs.rmSync(path.join(STAGING_DIR, entry), { recursive: true, force: true });
}

/** Move a finished file into the OS Downloads folder, avoiding overwrites. */
function moveToDownloads(srcPath, filename) {
  const ext = path.extname(filename);
  const base = filename.slice(0, filename.length - ext.length) || 'download';
  let dest = path.join(DOWNLOADS_DIR, filename);
  for (let n = 1; fs.existsSync(dest); n++) {
    dest = path.join(DOWNLOADS_DIR, `${base} (${n})${ext}`);
  }
  try {
    fs.renameSync(srcPath, dest);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    fs.copyFileSync(srcPath, dest);
    fs.rmSync(srcPath, { force: true });
  }
  return dest;
}

/* ---------------------------------------------------------------- helpers */

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Request body is not valid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function isHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const u = new URL(value.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Reject YouTube pages that are not a single video/playlist. Passing a
 * channel or search page to yt-dlp makes it grind for minutes (this was
 * the "spinner forever" bug), so fail fast with a clear message instead.
 * Returns an error string, or null when the URL looks usable.
 */
function unsupportedPageError(value) {
  let u;
  try { u = new URL(value); } catch { return null; }
  const host = u.hostname.replace(/^www\.|^m\./, '');
  const isYoutube = ['youtube.com', 'youtube-nocookie.com', 'music.youtube.com'].includes(host);
  if (!isYoutube) return null; // other sites: let yt-dlp try (timeouts protect us)
  const p = u.pathname;
  if (p === '/' || p === '') return 'That is the YouTube homepage — paste a link to a specific video or playlist.';
  if (p.startsWith('/@') || p.startsWith('/channel/') || p.startsWith('/c/') || p.startsWith('/user/')) {
    return 'That is a channel page — open a specific video on the channel and paste its link instead.';
  }
  if (p.startsWith('/results')) return 'That is a search results page — paste a link to a specific video instead.';
  if (p.startsWith('/feed/')) return 'That is a YouTube feed page — paste a link to a specific video instead.';
  if (p === '/playlist' && !u.searchParams.has('list')) return 'That playlist link is missing its list ID — copy the full URL from your browser.';
  return null;
}

function sanitizeFilename(name, fallback = 'download') {
  const cleaned = String(name || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '');
  return (cleaned || fallback).slice(0, 160);
}

function humanBytes(bytes) {
  if (!bytes && bytes !== 0) return 'Unknown size';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let n = Number(bytes);
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

function meaningfulError(stderr) {
  const lines = String(stderr || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('WARNING: [youtube] No supported JavaScript runtime'));
  const err = [...lines].reverse().find((l) => /^ERROR:/.test(l));
  const picked = err || lines[lines.length - 1] || 'yt-dlp failed. The video may be private, removed, or region-locked.';
  return picked.replace(/^ERROR:\s*/, '').slice(0, 500);
}

/** Run yt-dlp and resolve with parsed JSON info. */
function ytDlpInfo(targetUrl, playlist) {
  return new Promise((resolve, reject) => {
    const args = [
      ...JS_RUNTIME_ARGS,
      '-J',
      '--socket-timeout', '10',
      '--retries', '3',
      playlist ? '--yes-playlist' : '--no-playlist',
    ];
    if (playlist) args.push('--flat-playlist');
    args.push('--', targetUrl);

    execFile(
      'yt-dlp',
      args,
      { timeout: 60000, maxBuffer: 100 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          if (error.killed) {
            return reject(Object.assign(
              new Error('YouTube took too long to respond (timed out after 60s). Check the link and try again.'),
              { status: 504 },
            ));
          }
          if (error.code === 'ENOENT') {
            return reject(Object.assign(
              new Error('yt-dlp was not found on this machine. Install it (see README) and restart the server.'),
              { status: 503 },
            ));
          }
          return reject(Object.assign(new Error(meaningfulError(stderr || error.message)), { status: 422 }));
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(Object.assign(new Error('Could not parse video information from yt-dlp.'), { status: 502 }));
        }
      },
    );
  });
}

function cleanFormats(formats) {
  const list = formats || [];
  // YouTube also exposes HLS (m3u8) duplicates of the same tracks with no
  // known filesize. When plain https DASH formats exist, drop the HLS copies.
  const hasHttp = list.some((f) => f && (f.protocol === 'https' || f.protocol === 'http'));
  const byKey = new Map();
  for (const f of list) {
    if (!f || !f.url || !f.ext || !f.format_id) continue;
    if (String(f.format_id).startsWith('sb')) continue; // storyboards
    if (f.protocol === 'mhtml' || f.format_note === 'storyboard') continue;
    if (hasHttp && f.protocol !== 'https' && f.protocol !== 'http') continue;
    const hasVideo = !!f.vcodec && f.vcodec !== 'none';
    const hasAudio = !!f.acodec && f.acodec !== 'none';
    if (!hasVideo && !hasAudio) continue;

    const item = {
      formatId: String(f.format_id),
      ext: f.ext,
      width: f.width || null,
      height: f.height || null,
      fps: f.fps || null,
      qualityLabel: f.height ? `${f.height}p${f.fps && f.fps > 30 ? Math.round(f.fps) : ''}` : (f.format_note || ''),
      vcodec: f.vcodec || null,
      acodec: f.acodec || null,
      abr: f.abr || null,
      tbr: f.tbr || null,
      filesize: f.filesize || f.filesize_approx || null,
      filesizeLabel: humanBytes(f.filesize || f.filesize_approx),
      hasVideo,
      hasAudio,
      formatNote: f.format_note || '',
    };

    // De-duplicate near-identical rows. Prefer a known filesize, then a
    // non-DRC track, then the highest bitrate.
    const isDrc = /drc/i.test(String(f.format_id)) || /DRC/.test(f.format_note || '');
    const rank = [item.filesize ? 1 : 0, isDrc ? 0 : 1, item.tbr || 0];
    const key = [item.height, Math.round(item.fps || 0), item.ext, hasVideo ? 'v' : '', hasAudio ? 'a' : ''].join('|');
    const existing = byKey.get(key);
    const better = !existing
      || rank[0] > existing._rank[0]
      || (rank[0] === existing._rank[0] && rank[1] > existing._rank[1])
      || (rank[0] === existing._rank[0] && rank[1] === existing._rank[1] && rank[2] > existing._rank[2]);
    if (better) byKey.set(key, { ...item, _rank: rank });
  }
  return [...byKey.values()]
    .map(({ _rank, ...item }) => item)
    .sort((a, b) => {
      if (a.hasVideo !== b.hasVideo) return a.hasVideo ? -1 : 1;
      return (b.height || 0) - (a.height || 0) || (b.fps || 0) - (a.fps || 0) || (b.tbr || 0) - (a.tbr || 0);
    });
}

function normalizeVideoInfo(info) {
  const thumbnails = info.thumbnails || [];
  const bestThumb = thumbnails.length ? thumbnails[thumbnails.length - 1].url : info.thumbnail;
  let uploadDate = null;
  if (info.upload_date && /^\d{8}$/.test(info.upload_date)) {
    uploadDate = `${info.upload_date.slice(0, 4)}-${info.upload_date.slice(4, 6)}-${info.upload_date.slice(6, 8)}`;
  }
  return {
    kind: 'video',
    id: info.id,
    title: info.title || 'Untitled video',
    uploader: info.uploader || info.channel || null,
    channel: info.channel || info.uploader || null,
    channelUrl: info.channel_url || null,
    duration: info.duration || null,
    viewCount: info.view_count || null,
    likeCount: info.like_count || null,
    uploadDate,
    description: info.description || '',
    thumbnail: bestThumb || info.thumbnail || null,
    webpageUrl: info.webpage_url || null,
    isLive: !!info.is_live,
    formats: cleanFormats(info.formats),
  };
}

/* ------------------------------------------------------------------- jobs */

const jobs = new Map();

function serializeJob(job) {
  return {
    id: job.id,
    url: job.url,
    title: job.title,
    mode: job.mode,
    status: job.status, // queued | downloading | processing | complete | error | cancelled
    progress: job.progress,
    speed: job.speed,
    eta: job.eta,
    downloaded: job.downloaded,
    filename: job.filename,
    fileSize: job.fileSize,
    fileSizeLabel: job.fileSize ? humanBytes(job.fileSize) : null,
    isArchive: !!job.isArchive,
    fileCount: job.fileCount || null,
    error: job.error || null,
    savedTo: job.status === 'complete' ? job.filePath : null,
    createdAt: job.createdAt,
    downloadUrl: job.status === 'complete' ? `/api/jobs/${job.id}/file` : null,
  };
}

function listJobFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJobFiles(full));
    else if (entry.isFile() && !/\.part$|\.ytdl$|\.temp$/.test(entry.name) && !entry.name.endsWith('.zip')) out.push(full);
  }
  return out;
}

// Pure-Node ZIP writer (STORE method, no compression) so playlist archives
// work on every platform without external tools like python3 or zip.
// Files >= 4 GB are not supported (no ZIP64) — fine for typical playlists.
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

async function crc32OfFile(file) {
  let crc = 0xffffffff;
  for await (const chunk of fs.createReadStream(file)) {
    for (let i = 0; i < chunk.length; i++) crc = CRC_TABLE[(crc ^ chunk[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function createZip(dir, archivePath, files) {
  const out = fs.createWriteStream(archivePath);
  let offset = 0;
  const write = (buf) => new Promise((resolve, reject) => {
    offset += buf.length;
    out.write(buf, (err) => (err ? reject(err) : resolve()));
  });
  try {
    const central = [];
    for (const file of files) {
      const nameBuf = Buffer.from(path.basename(file), 'utf8');
      const size = fs.statSync(file).size;
      const crc = await crc32OfFile(file);
      const localOffset = offset;

      const header = Buffer.alloc(30);
      header.writeUInt32LE(0x04034b50, 0); // local file header
      header.writeUInt16LE(20, 4); // version needed
      header.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
      header.writeUInt16LE(0, 8); // method: STORE
      header.writeUInt16LE(0, 10); // mod time (1980-01-01)
      header.writeUInt16LE(0x21, 12); // mod date
      header.writeUInt32LE(crc, 14);
      header.writeUInt32LE(size, 18);
      header.writeUInt32LE(size, 22);
      header.writeUInt16LE(nameBuf.length, 26);
      await write(header);
      await write(nameBuf);
      for await (const chunk of fs.createReadStream(file)) await write(chunk);
      central.push({ nameBuf, crc, size, localOffset });
    }

    const cdOffset = offset;
    for (const e of central) {
      const c = Buffer.alloc(46);
      c.writeUInt32LE(0x02014b50, 0); // central directory header
      c.writeUInt16LE(20, 4); // version made by
      c.writeUInt16LE(20, 6); // version needed
      c.writeUInt16LE(0x0800, 8);
      c.writeUInt16LE(0, 10);
      c.writeUInt16LE(0, 12);
      c.writeUInt16LE(0x21, 14);
      c.writeUInt32LE(e.crc, 16);
      c.writeUInt32LE(e.size, 20);
      c.writeUInt32LE(e.size, 24);
      c.writeUInt16LE(e.nameBuf.length, 28);
      c.writeUInt32LE(e.localOffset, 42);
      await write(c);
      await write(e.nameBuf);
    }
    const cdSize = offset - cdOffset;

    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); // end of central directory
    end.writeUInt16LE(central.length, 8);
    end.writeUInt16LE(central.length, 10);
    end.writeUInt32LE(cdSize, 12);
    end.writeUInt32LE(cdOffset, 16);
    await write(end);
    await new Promise((resolve) => out.end(resolve));
  } catch (err) {
    out.destroy();
    throw err;
  }
}

function buildDownloadArgs(job, opts) {
  const outDir = path.join(STAGING_DIR, job.id);
  fs.mkdirSync(outDir, { recursive: true });
  const isPlaylist = opts.mode === 'playlist';

  const template = isPlaylist
    ? path.join(outDir, '%(playlist_index)03d - %(title).200B.%(ext)s')
    : path.join(outDir, 'download.%(ext)s');

  const args = [
    ...JS_RUNTIME_ARGS,
    '--newline',
    '--progress',
    '--no-warnings',
    '--restrict-filenames',
    '--socket-timeout', '10',
    '--retries', '3',
    isPlaylist ? '--yes-playlist' : '--no-playlist',
    '-o', template,
  ];

  switch (opts.mode) {
    case 'best':
      // Prefer AAC (m4a) audio inside the MP4 for maximum player compatibility,
      // and plain https DASH formats over HLS/m3u8 ones: the HLS "Premium"
      // streams are prone to HTTP 403s (see the failed-job retry below).
      args.push('-f', 'bv*[protocol^=http]+ba[ext=m4a]/bv*[protocol^=http]+ba/best', '--merge-output-format', 'mp4');
      break;
    case 'format': {
      const id = String(opts.formatId || '').replace(/[^A-Za-z0-9._-]/g, '');
      if (!id) throw Object.assign(new Error('Missing format id'), { status: 400 });
      if (opts.mergeWithAudio) {
        args.push('-f', `${id}+ba[ext=m4a]/${id}+bestaudio/bestvideo+bestaudio/best`, '--merge-output-format', 'mp4');
      } else {
        args.push('-f', id);
      }
      break;
    }
    case 'audio-format': {
      const id = String(opts.formatId || '').replace(/[^A-Za-z0-9._-]/g, '');
      if (!id) throw Object.assign(new Error('Missing format id'), { status: 400 });
      args.push('-f', id);
      break;
    }
    case 'extract': {
      const allowed = ['mp3', 'm4a', 'opus', 'wav', 'flac'];
      const fmt = allowed.includes(opts.audioFormat) ? opts.audioFormat : 'mp3';
      args.push('-f', 'bestaudio/best', '-x', '--audio-format', fmt);
      if (fmt === 'mp3') args.push('--audio-quality', '0'); // highest-quality VBR
      break;
    }
    case 'playlist': {
      if (opts.playlistAudio) {
        const fmt = ['mp3', 'm4a', 'opus'].includes(opts.audioFormat) ? opts.audioFormat : 'mp3';
        args.push('-f', 'bestaudio/best', '-x', '--audio-format', fmt);
        if (fmt === 'mp3') args.push('--audio-quality', '0'); // highest-quality VBR
      } else {
        args.push('-f', 'bv*[protocol^=http]+ba[ext=m4a]/bv*[protocol^=http]+ba/best', '--merge-output-format', 'mp4');
      }
      break;
    }
    default:
      throw Object.assign(new Error('Unknown download mode'), { status: 400 });
  }

  args.push('--', opts.url);
  return { args, outDir };
}

function startJob(opts) {
  const id = crypto.randomUUID().slice(0, 8);
  const job = {
    id,
    url: opts.url,
    title: opts.title || 'YouTube download',
    mode: opts.mode,
    status: 'downloading',
    progress: 0,
    speed: null,
    eta: null,
    downloaded: null,
    filename: null,
    filePath: null,
    fileSize: null,
    isArchive: false,
    fileCount: null,
    error: null,
    createdAt: new Date().toISOString(),
    proc: null,
    stderrTail: [],
    playlistTotal: null,
    playlistIndex: null,
  };

  let built;
  try {
    built = buildDownloadArgs(job, opts);
  } catch (e) {
    job.status = 'error';
    job.error = e.message;
    jobs.set(id, job);
    return job;
  }
  const { args, outDir } = built;
  jobs.set(id, job);

  // launch() is re-invoked on a 403 (see close handler): a fresh yt-dlp run
  // re-extracts the video, which yields fresh googlevideo URLs.
  const launch = (attempt) => {
    job.stderrTail = [];
    const child = spawn('yt-dlp', args, { windowsHide: true });
  job.proc = child;

  const handleLine = (line) => {
    const dl = line.match(/\[download\]\s+([\d.]+)%\s+of\s+(?:~\s*)?([\d.]+\s*[A-Za-z]+)?(?:\s+at\s+([\d.]+\s*[A-Za-z\/]+))?(?:\s+ETA\s+(\S+))?/);
    if (dl) {
      const base = Number(dl[1]);
      if (job.playlistTotal && job.playlistTotal > 1 && job.playlistIndex) {
        job.progress = Math.round((((job.playlistIndex - 1) + base / 100) / job.playlistTotal) * 1000) / 10;
      } else {
        // Single download may fetch video+audio as separate streams; keep
        // the bar monotonic instead of bouncing back to 0% for the 2nd stream.
        job.progress = Math.max(job.progress || 0, base);
      }
      job.downloaded = dl[2] || job.downloaded;
      job.speed = dl[3] || job.speed;
      job.eta = dl[4] && dl[4] !== 'Unknown' ? dl[4] : job.eta;
      if (job.status !== 'processing') job.status = 'downloading';
      return;
    }
    const item = line.match(/Downloading item\s+(\d+)\s+of\s+(\d+)/);
    if (item) {
      job.playlistIndex = Number(item[1]);
      job.playlistTotal = Number(item[2]);
      return;
    }
    if (/\[(Merger|ExtractAudio|FFmpeg|Fixup)/.test(line) || /Merging formats into/.test(line) || /Destination:/.test(line)) {
      job.status = 'processing';
      job.speed = null;
    }
  };

  let buffer = '';
  const onData = (streamName) => (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const line of lines) {
      handleLine(line);
      if (streamName === 'stderr') {
        job.stderrTail.push(line.trim());
        if (job.stderrTail.length > 40) job.stderrTail.shift();
      }
    }
  };
  child.stdout.on('data', onData('stdout'));
  child.stderr.on('data', onData('stderr'));

  child.on('error', (err) => {
    job.status = 'error';
    job.error = err.code === 'ENOENT'
      ? 'yt-dlp was not found on this machine. Install it (see README) and restart the server.'
      : err.message;
  });

  child.on('close', async (code) => {
    job.proc = null;
    if (job.status === 'cancelled') return;
    if (code !== 0) {
      const tail = job.stderrTail.join('\n');
      if (/403|Forbidden/.test(tail) && attempt < 2 && job.status !== 'cancelled') {
        console.log(`[download] ${job.id} hit HTTP 403 (attempt ${attempt + 1}), retrying with fresh URLs…`);
        fs.rmSync(outDir, { recursive: true, force: true });
        fs.mkdirSync(outDir, { recursive: true });
        job.progress = 0;
        job.speed = null;
        job.eta = null;
        job.downloaded = null;
        job.status = 'downloading';
        launch(attempt + 1);
        return;
      }
      job.status = 'error';
      job.error = meaningfulError(tail) || 'Download failed.';
      if (/403|Forbidden/.test(tail)) {
        job.error += ' — YouTube is rejecting the download URL (rate-limiting or a stale token). Wait a minute and try again, or pick a different quality.';
      }
      return;
    }
    try {
      const files = listJobFiles(outDir);
      if (!files.length) throw new Error('yt-dlp finished but no file was produced.');

      let srcPath;
      if (files.length > 1 || opts.mode === 'playlist') {
        const archiveName = `${sanitizeFilename(opts.title || 'playlist', 'playlist')}.zip`;
        const archivePath = path.join(outDir, 'playlist.zip');
        await createZip(outDir, archivePath, files);
        srcPath = archivePath;
        job.filename = archiveName;
        job.isArchive = true;
        job.fileCount = files.length;
      } else {
        const ext = path.extname(files[0]).slice(1);
        srcPath = files[0];
        job.filename = `${sanitizeFilename(opts.title || path.basename(files[0], path.extname(files[0])))}.${ext}`;
        job.fileCount = 1;
      }

      // Deliver the finished file into the OS Downloads folder, then drop
      // the (now empty / intermediate-only) staging folder for this job.
      job.filePath = moveToDownloads(srcPath, job.filename);
      job.filename = path.basename(job.filePath);
      job.fileSize = fs.statSync(job.filePath).size;
      fs.rmSync(outDir, { recursive: true, force: true });
      job.status = 'complete';
      job.progress = 100;
      job.speed = null;
      job.eta = null;
    } catch (e) {
      job.status = 'error';
      job.error = e.message;
    }
  });
  };

  launch(0);
  return job;
}

function deleteJob(job) {
  if (job.proc) {
    try { job.proc.kill('SIGTERM'); } catch { /* already gone */ }
    job.proc = null;
  }
  // Only the staging folder is removed. A completed job's file already
  // lives in the user's OS Downloads folder and is intentionally kept.
  fs.rmSync(path.join(STAGING_DIR, job.id), { recursive: true, force: true });
  jobs.delete(job.id);
}

/* ------------------------------------------------------------------ http */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

function serveStatic(req, res, pathname) {
  const file = pathname === '/' ? 'index.html' : pathname.replace(/^\//, '');
  const full = path.join(PUBLIC_DIR, file);
  if (!full.startsWith(PUBLIC_DIR) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) return false;
  const ext = path.extname(full).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(full).pipe(res);
  return true;
}

function serveJobFile(req, res, job) {
  if (!job.filePath || !fs.existsSync(job.filePath)) {
    return sendJson(res, 404, { error: 'File no longer available. Download it again.' });
  }
  const stat = fs.statSync(job.filePath);
  const encodedName = encodeURIComponent(job.filename || path.basename(job.filePath));
  const range = req.headers.range;

  if (range) {
    const m = range.match(/bytes=(\d+)-(\d*)/);
    if (m) {
      const start = Number(m[1]);
      const end = m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
      if (start <= end) {
        res.writeHead(206, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename*=UTF-8''${encodedName}`,
          'Content-Length': end - start + 1,
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Accept-Ranges': 'bytes',
        });
        return fs.createReadStream(job.filePath, { start, end }).pipe(res);
      }
    }
  }

  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodedName}`,
    'Content-Length': stat.size,
    'Accept-Ranges': 'bytes',
  });
  fs.createReadStream(job.filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = parsed.pathname;
  const method = req.method || 'GET';

  try {
    /* health */
    if (pathname === '/api/health' && method === 'GET') {
      const probe = (cmd, args) => new Promise((resolve) => {
        execFile(cmd, args, { timeout: 5000 }, (e, stdout) => resolve(e ? null : stdout.trim()));
      });
      const [version, ffmpegOut] = await Promise.all([
        probe('yt-dlp', ['--version']),
        probe('ffmpeg', ['-version']),
      ]);
      return sendJson(res, 200, {
        ok: !!version,
        ytdlpVersion: version,
        ffmpeg: !!ffmpegOut,
        downloadsDir: DOWNLOADS_DIR,
        hint: version ? 'Ready' : 'Install yt-dlp and ffmpeg (see README), then restart.',
      });
    }

    /* video / playlist info */
    if (pathname === '/api/info' && method === 'POST') {
      const body = await readJsonBody(req);
      const url = (body.url || '').trim();
      if (!isHttpUrl(url)) return sendJson(res, 400, { error: 'Please paste a valid URL.' });
      const unsupported = unsupportedPageError(url);
      if (unsupported) return sendJson(res, 400, { error: unsupported });
      const playlist = !!body.playlist;
      const startedAt = Date.now();
      console.log(`[info] fetching ${url}`);
      let info;
      try {
        info = await ytDlpInfo(url, playlist);
      } catch (err) {
        console.log(`[info] failed after ${Math.round((Date.now() - startedAt) / 1000)}s: ${err.message}`);
        throw err;
      }
      console.log(`[info] ok in ${Math.round((Date.now() - startedAt) / 1000)}s: ${info.title || info.id || ''}`);

      if (info._type === 'playlist' || Array.isArray(info.entries)) {
        const entries = (info.entries || [])
          .filter(Boolean)
          .slice(0, 200)
          .map((e, i) => ({
            index: i + 1,
            id: e.id,
            title: e.title || 'Untitled',
            duration: e.duration || null,
            uploader: e.uploader || e.channel || null,
            // --flat-playlist entries carry no thumbnail; derive it from the video id.
            thumbnail: e.thumbnail || (e.id ? `https://i.ytimg.com/vi/${e.id}/mqdefault.jpg` : null),
            webpageUrl: e.url && /^https?:/.test(e.url) ? e.url : (e.id ? `https://www.youtube.com/watch?v=${e.id}` : url),
          }));
        return sendJson(res, 200, {
          kind: 'playlist',
          id: info.id,
          title: info.title || 'Playlist',
          uploader: info.uploader || info.channel || null,
          thumbnail: entries.find((e) => e.thumbnail)?.thumbnail || null,
          totalCount: info.playlist_count || entries.length,
          shownCount: entries.length,
          truncated: (info.playlist_count || entries.length) > entries.length,
          entries,
        });
      }

      return sendJson(res, 200, normalizeVideoInfo(info));
    }

    /* start a download */
    if (pathname === '/api/download' && method === 'POST') {
      const body = await readJsonBody(req);
      const url = (body.url || '').trim();
      if (!isHttpUrl(url)) return sendJson(res, 400, { error: 'Please paste a valid URL.' });
      const unsupported = unsupportedPageError(url);
      if (unsupported) return sendJson(res, 400, { error: unsupported });
      const job = startJob({
        url,
        mode: body.mode || 'best',
        formatId: body.formatId,
        mergeWithAudio: !!body.mergeWithAudio,
        audioFormat: body.audioFormat,
        playlistAudio: !!body.playlistAudio,
        title: body.title ? sanitizeFilename(body.title, 'download') : null,
      });
      return sendJson(res, 201, { job: serializeJob(job) });
    }

    /* jobs: list + clear completed */
    if (pathname === '/api/jobs' && method === 'GET') {
      const list = [...jobs.values()]
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
        .map(serializeJob);
      return sendJson(res, 200, { jobs: list });
    }
    if (pathname === '/api/jobs/clear-completed' && method === 'POST') {
      for (const job of [...jobs.values()]) {
        if (job.status === 'complete' || job.status === 'error' || job.status === 'cancelled') deleteJob(job);
      }
      return sendJson(res, 200, { ok: true });
    }

    /* single job actions */
    const jobMatch = pathname.match(/^\/api\/jobs\/([A-Za-z0-9-]+)(\/(file|cancel))?$/);
    if (jobMatch) {
      const job = jobs.get(jobMatch[1]);
      if (!job) return sendJson(res, 404, { error: 'Download not found (the server may have restarted).' });
      const action = jobMatch[3];

      if (method === 'GET' && !action) return sendJson(res, 200, { job: serializeJob(job) });
      if (method === 'GET' && action === 'file') return serveJobFile(req, res, job);
      if (method === 'POST' && action === 'cancel') {
        if (job.proc) {
          job.status = 'cancelled';
          try { job.proc.kill('SIGTERM'); } catch { /* ignore */ }
          job.proc = null;
        }
        return sendJson(res, 200, { job: serializeJob(job) });
      }
      if (method === 'DELETE' && !action) {
        deleteJob(job);
        return sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    /* static + SPA */
    if (method === 'GET') {
      if (serveStatic(req, res, pathname)) return;
      if (!pathname.startsWith('/api/')) {
        // SPA fallback for unknown page routes
        const index = path.join(PUBLIC_DIR, 'index.html');
        if (fs.existsSync(index)) {
          res.writeHead(200, { 'Content-Type': MIME['.html'] });
          return fs.createReadStream(index).pipe(res);
        }
      }
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    const status = err.status || 500;
    return sendJson(res, status, { error: status === 500 ? `Server error: ${err.message}` : err.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`\n  TubeGrab is running at  http://${HOST}:${PORT}\n`);
  execFile('yt-dlp', ['--version'], { timeout: 5000 }, (err, stdout) => {
    if (err) console.log('  WARNING: yt-dlp not found — installs:  pip install -U yt-dlp  (or see README)\n');
    else console.log(`  yt-dlp ${stdout.trim()} detected. Finished files go to: ${DOWNLOADS_DIR}\n`);
  });
});
