# TubeGrab — YouTube Downloader

A local web app for downloading YouTube videos (MP4 up to 4K) and audio
(MP3 / M4A / Opus / WAV / FLAC), including playlists — powered by
[`yt-dlp`](https://github.com/yt-dlp/yt-dlp) and `ffmpeg`.

The server uses **only Node.js built-in modules** — there are no npm
dependencies to install.

## Requirements

| Tool | Why | Install |
|------|-----|---------|
| Node.js ≥ 18 | runs the web server | <https://nodejs.org> |
| yt-dlp | fetches video info & downloads | `pip install -U yt-dlp` · or `brew install yt-dlp` · or download the binary from the yt-dlp releases page |
| ffmpeg | merges video+audio, converts MP3 | `brew install ffmpeg` · `sudo apt install ffmpeg` · Windows: <https://ffmpeg.org/download.html> |
| deno (recommended) | solves YouTube JS challenges; without it some downloads fail with HTTP 403 | <https://deno.land> — or Node.js ≥ 18 as a fallback runtime |

Verify everything is on your `PATH`:

```bash
node --version
yt-dlp --version
ffmpeg -version
```

## Run it

```bash
npm start          # or: node server.js
```

Then open <http://127.0.0.1:3000> in your browser.

To use a different port or bind address:

```bash
PORT=8080 HOST=0.0.0.0 node server.js
```

(`npm run dev` restarts automatically when `server.js` changes.)

## Windows desktop app (C#)

The Windows app is **pure C#** (.NET 8) and lives in the separate sibling
directory **`../TubeGrab-Windows/`**: the tray app (`TubeGrab.Desktop`,
WinForms) hosts the web server **in-process** (`TubeGrab.Server`, Kestrel
— same API/UI as `server.js`, no Node.js anywhere) and bundles **yt-dlp,
ffmpeg, and deno** (deno only serves as yt-dlp's JS challenge-solver
runtime). Double-click `TubeGrab.exe`: it extracts the bundled tools to
`%LOCALAPPDATA%\TubeGrab\tools` on first run (no prerequisite installs
needed), starts the C# server on a free port from 3000, and opens the app
in your browser. Right-click the tray icon for Open / Downloads folder /
Restart / Exit. Rebuild from that directory with
`./windows-csharp/build-release.sh` (Linux/macOS, downloads and caches
the tools) or `.\windows-csharp\build-release.ps1` (Windows). An earlier
6 MB Go launcher without bundled tools remains there in `windows/launcher/`
as a lightweight alternative.

1. Copy **`../TubeGrab-Windows/TubeGrab.exe`** anywhere (or unzip
   `../TubeGrab-Windows/dist-windows/TubeGrab-Windows.zip`) and
   double-click it. An internet connection is still needed to download
   from YouTube.
2. Exit from the tray icon menu. Downloads are saved to
   `%USERPROFILE%\Downloads`.

See `../TubeGrab-Windows/windows/README-WINDOWS.txt` for details.

## How to use

1. Paste a YouTube link (`youtube.com/watch?v=…`, `youtu.be/…`, Shorts, Music)
   and press **Get video** (or Enter). The **Paste** button reads your clipboard.
2. Pick a format:
   - **Best MP4** — highest quality, video and audio merged.
   - **A specific row** — exact resolution/codec/size. Rows marked
     “+ best audio” are merged with the best audio track automatically.
   - **MP3 · best quality** (VBR `0`) or M4A / Opus / WAV / FLAC — audio extraction.
   - **Original audio** — the untouched audio track at its native bitrate.
   - **Thumbnail** — opens the video thumbnail image.
3. Track progress in the **Downloads** panel — finished files are saved
   straight into your system Downloads folder.
4. For a **playlist** link, tick “show all videos”: browse every entry,
   download single entries, or download the whole playlist as one ZIP
   (MP4 or MP3).

## Project structure

```
server.js           zero-dependency Node server: /api/info, /api/download,
                    /api/jobs (progress polling), file serving
public/
  index.html        page layout
  styles.css        dark YouTube-inspired theme
  app.js            UI logic: fetch info, render formats, poll jobs, toasts
  favicon.svg
```

Finished files are delivered to your OS Downloads folder (`~/Downloads`;
set `TUBEGRAB_DOWNLOAD_DIR` to override). Active jobs stage into a hidden
`.tubegrab/<jobId>/` subfolder inside it, which is emptied on server start.

## API (same origin)

| Endpoint | Description |
|----------|-------------|
| `GET  /api/health` | `{ ok, ytdlpVersion }` — engine check shown in the header |
| `POST /api/info` `{ url, playlist }` | video metadata + cleaned format list, or playlist entries |
| `POST /api/download` `{ url, mode, formatId?, mergeWithAudio?, audioFormat?, playlistAudio?, title? }` | start a job → `{ job }` |
| `GET  /api/jobs` | all jobs in this session (newest first) |
| `GET  /api/jobs/:id` | one job incl. progress/speed/ETA |
| `GET  /api/jobs/:id/file` | download the finished file (supports HTTP Range) |
| `POST /api/jobs/:id/cancel` | cancel a running download |
| `DELETE /api/jobs/:id` | remove a job and its staging files (a finished file in Downloads is kept) |
| `POST /api/jobs/clear-completed` | remove all finished/failed jobs |

Download modes: `best`, `format`, `audio-format`, `extract`, `playlist`.

## Troubleshooting

- **“yt-dlp was not found”** — install yt-dlp (above), make sure it is on your
  `PATH` in the terminal you launch the server from, then restart.
- **Missing / low formats** — yt-dlp warns when no JavaScript runtime is
  available. This app passes `--js-runtimes node`, so having Node on `PATH`
  covers it.
- **Private / age-restricted videos** — export your browser cookies to a
  Netscape-format `cookies.txt` next to `server.js`, then add
  `--cookies cookies.txt` to every yt-dlp invocation in `server.js`
  (the info call in `ytDlpInfo` and the download call in `buildDownloadArgs`).
- **“Sign in to confirm you’re not a bot”** — update yt-dlp
  (`pip install -U yt-dlp` / `yt-dlp -U`) and retry; use the cookies step above
  if it persists.
- **“unable to download video data: HTTP Error 403”** — YouTube rejected a
  format URL. Make sure yt-dlp is up to date **and** a JavaScript runtime is
  installed (deno is recommended: <https://deno.land>; the server passes
  `--js-runtimes` automatically). TubeGrab also prefers https DASH formats
  over HLS and automatically retries a 403 twice with fresh URLs; if it
  still fails, wait a minute (rate-limiting) or pick a different quality.
- **ffmpeg errors when converting** — run `ffmpeg -version`; MP4 merging and
  MP3 extraction need a working ffmpeg.

## Notes & legal

- Downloads are delivered to your OS Downloads folder (`~/Downloads`).
  Active jobs stage under `~/Downloads/.tubegrab/<jobId>/`, cleaned up when
  the server restarts or a job is removed; existing files in Downloads are
  never overwritten (a ` (1)` suffix is added) or touched by cleanup.
  Jobs are kept in memory only.
- Download only content you own or that is licensed for offline use
  (your uploads, Creative Commons, public domain). Respect YouTube’s Terms
  of Service and creators’ rights. This tool is for personal/educational use.
- Not affiliated with YouTube or Google.
