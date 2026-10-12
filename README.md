# nStream — a Netflix-style nCore streamer

A local, single-user web app: browse movies (catalogue from TMDB), see which nCore releases
exist and are seeded, and play one instantly. Video is fetched on demand over BitTorrent
(WebTorrent) and served to the browser, a Samsung Tizen TV app, or any device on the LAN —
played back as-is, repackaged, or transcoded, whichever the client needs.

Movies only (no TV series). Single user, no accounts, no auth beyond the local network.

## Requirements

Either:

- **macOS** (Apple Silicon recommended) with `ffmpeg`/`ffprobe` 8.x on `PATH`
  (`brew install ffmpeg`) and Node.js ≥ 25, run directly on the Mac; or
- **Docker** on Linux, e.g. a NAS with an NVIDIA GPU (NVENC/NVDEC) — see
  [`docs/DOCKER.md`](docs/DOCKER.md). The container bundles its own ffmpeg; nothing else to
  install.

Either way you need an nCore account (with a passkey) and a free TMDB API key
(themoviedb.org → Settings → API).

## Run

```bash
npm install
npm start            # builds the web app, then serves http://localhost:8080 (also reachable on your LAN)
```

Data (SQLite database, downloaded torrent payloads, HLS segments) lives under `./data`, or
wherever `DATA_DIR` points.

Development:

```bash
npm run dev           # API server, restarts on change (node --watch src/main.ts)
npm run dev:web       # Vite dev server on :5173, proxies /api and /stream to :8080
```

Other scripts: `npm test` (Vitest), `npm run typecheck`, `npm run build` (web app only),
`npm run tizen:build` / `scripts/tizen-install.sh` (the TV app — see
[`docs/TIZEN.md`](docs/TIZEN.md)).

## First-run setup

Opening the app with no nCore/TMDB credentials configured lands on a setup screen: nCore
username + password, TMDB API key, preferred language. The server verifies both (a real nCore
login, a TMDB test call) before saving.

- **nCore password**: on macOS, the system Keychain (service `ncore-streamer`, account = your
  nCore username). Everywhere else (Docker), an AES-256-GCM encrypted file,
  `<DATA_DIR>/secrets.enc`, keyed by `SECRET_KEY` (see below) — the key itself never touches the
  data directory. Set `SECRET_STORE=file` to use the encrypted file on macOS too.
- **Everything else** (settings, nCore session cookie, release cache, watch progress, cache
  index) lives in `<DATA_DIR>/app.db` (SQLite). The nCore password is never written there.
- **nCore passkey**: embedded in each release's download URL from nCore's own search response;
  stored server-side only and never sent to the browser or logged.

## How playback works

### Playback modes

Starting a session, the client sends its capabilities (`client: 'tizen' | 'browser'`, decodable
video codecs/bit depth, HDR support, audio codecs, direct-playable containers). The server picks
one of three modes per session (`src/transcode/modes.ts`):

| Mode | What happens | When |
|---|---|---|
| **direct** | Original file streamed as-is over HTTP byte ranges (`/stream/:id/file`) | Tizen only, when the client's reported codecs/container/HDR cover the file |
| **remux** | Video stream copied; audio copied or converted (Tizen: non-TS-safe audio → EAC3 with min(source channels, 6) channels, i.e. up to 5.1; browser: → AAC stereo); repackaged into MPEG-TS HLS segments cut at the file's real keyframes | H.264/HEVC video with a usable keyframe index, when direct isn't possible |
| **transcode** | Full decode → encode pipeline (the original path) | Unsupported/AV1/VP9 video, no keyframe index, Dolby Vision profile 5 (no HDR10/SDR-compatible base layer), burned-in image subtitles, or "Force transcode" |

The player shows the active mode and reason (e.g. "Original file", "Original video; audio DTS
converted to AAC", "Dolby Vision profile 5 has no HDR10/SDR base layer") and offers a **Force
transcode** toggle that sticks for the rest of that release.

Keyframe-accurate remux reads the keyframe times from the MKV Cues index (the file's head/tail
are already prefetched by the torrent engine); files without one, or where the index is too
sparse, fall back to transcode. AV1 and VP9 video are never remuxed (not copyable into MPEG-TS)
— always transcode.

### Encoders

Transcoding uses one hardware/software backend, auto-detected at startup (or forced with
`ENCODER`):

- **VideoToolbox** — macOS hardware encode, the default there.
- **NVENC** — NVIDIA hardware encode/decode + CUDA scaling/tone-mapping (the Docker/NAS image);
  a 0.2 s test encode runs at startup, and the server falls back to CPU with a logged warning if
  it fails inside a running container (missing `video` capability, driver too old for the NVENC
  API, etc.). Note that with the compose GPU reservation a broken host driver stops the container
  from starting at all — see [`docs/DOCKER.md`](docs/DOCKER.md).
- **CPU** — libx264 + software decode/scale/tone-map; always works, much slower.

HDR/Dolby Vision (profiles with a usable base layer) is tone-mapped to SDR during transcode
(`scale_vt` on macOS, `tonemap_cuda` or the `zscale`+`tonemap` CPU fallback elsewhere).

### Subtitles

- **Text** (SRT/ASS/embedded or external): emitted as WebVTT and rendered by the browser/TV's
  own text-track support — switching needs no restart.
- **Image** (PGS/VobSub/DVB): burned into the video with `overlay`, which forces transcode mode
  and restarts the session at the current position when picked.

### HLS sessions

A VOD-style HLS playlist covering the whole duration is returned immediately so scrubbing works
before any data exists. Segments are produced by ffmpeg (transcode) or by direct remux on
request; seeking far from what's currently being produced restarts the pipeline at the target
segment.

### Several viewers at once

The TV and any number of browsers can play at the same time, independently. Each client has a
random id (`localStorage` `nstream.clientId`) and a display name from its user agent ("Samsung
TV", "Chrome on Mac") sent with every start; starting playback replaces only that client's own
previous session. Viewers of the same release share one open torrent (one download, one probe)
but get their own HLS session, mode and rolling window; the torrent closes when its last viewer
leaves (unless it seeds). Watch progress is per movie — last writer wins. At most
`maxTranscodes` sessions may transcode at once; one more start fails with HTTP 429
`transcode_limit` (direct play and remux don't count).

## Buffering & storage modes

Two storage modes, chosen per session (settings default, or "Download & seed this one" on a
movie page):

- **rolling** (default) — only the window `[playhead − keep-behind, playhead + read-ahead]` is
  selected/downloaded. Pieces are held in a memory chunk store up to a configurable limit and
  spill to a temporary disk file beyond it; pieces outside the window are evicted as the playhead
  moves. Nothing is left on disk once the session ends, and evicted pieces are not re-seeded
  (BitTorrent can't revoke a `HAVE`, so a peer's request for an evicted piece is answered with a
  reject instead of silently hanging).
- **full** — the whole file downloads in the background and stays in the disk cache, seeding to
  other peers while the server runs (per-torrent pause/resume, global upload limit); the regular
  LRU cache-size limit applies.

The memory limit is a total: with several movies streaming through memory it is split evenly
between them (recomputed whenever one opens or closes). The Settings page shows how many minutes
of playback the memory limit holds at a few typical
bitrates (4K remux ≈ 80 Mbit/s, 4K WEB ≈ 25, 1080p ≈ 12, 720p ≈ 5) and, once known, at the
currently-playing release's own average bitrate (size ÷ duration).

The **Torrents** page (`/torrents`) shows: one card per playing session (client name, movie,
mode, position, its memory-window bar, encoder/segment status, and its torrent's piece map,
peers, speed, lifetime ratio and viewer count when shared), everything currently
seeding (with a pause button), and cache history (on-disk size, lifetime up/down, ratio, last
watched, seed/delete actions) plus total disk cache usage.

## TV app (Samsung Tizen)

A packaged `.wgt` build of the same web UI, talking to the server over the LAN. Build/install
with `scripts/tizen-install.sh <tv-ip> [cert-profile]`; full setup (developer mode, certificates,
first-launch server address) in [`docs/TIZEN.md`](docs/TIZEN.md).

Remote control summary:

| Keys | Action |
|---|---|
| Arrows | Move focus between rows/cards/buttons/panel items; during playback with nothing focused, ←/→ seek ±10 s |
| Play/Pause, Play, Pause, Stop, Rewind, Fast-forward | Standard media key behaviour |
| Red (Color F0) | Audio & Subtitles panel |
| Green (Color F1) | Quality panel |
| Return/Back | Close an open panel, else (in the player) hide the on-screen controls, else go back a page, else exit on Home |

The TV uses Samsung's native AVPlay for direct/remux playback where possible, with capability
negotiation as described above.

## Docker / NAS

See [`docs/DOCKER.md`](docs/DOCKER.md) for the full guide (driver setup, NVIDIA Container
Toolkit, image build, secrets, troubleshooting). Summary: `docker compose up -d` after setting
`SECRET_KEY` in `.env` (back that file up — without the key the stored nCore password can't be
decrypted); host networking recommended. Pascal Quadro cards (P400/P600/P1000…) need the
proprietary 535 or 580 driver (not `-open`). If the NVENC test encode fails the server falls back
to CPU encoding, but a broken host driver keeps the container (with its GPU reservation) from
starting — to run CPU-only, remove the `deploy.devices` reservation and set `ENCODER=cpu`.

## Security model

- **Host allowlist** (DNS-rebinding defence): every request's `Host` header is checked against
  this machine's loopback addresses, its own network interface IPs, its hostname (and
  `<hostname>.local`), plus anything listed in `ALLOWED_HOSTS` — otherwise `421 bad_host`.
  Checked on every route before anything else runs.
- **Origin guard**: state-changing `/api/*` requests (`POST`/`PUT`/`DELETE`) are only accepted
  with no `Origin` header, a same-origin `Origin` (matching the validated `Host`), or one listed
  in `ALLOWED_ORIGINS` — otherwise `403 forbidden_origin`. `GET` requests are unaffected.
- **No CORS plugin**: on-device testing showed Tizen's web runtime sends no `Origin` header and
  no preflight at all, so reflecting origins would protect nothing while widening exposure; the
  Origin guard above is the real defence.
- **Loopback-only internal route**: `GET /internal/file/:id` (used by ffprobe/ffmpeg to read the
  torrent payload over HTTP range requests) only accepts requests from `127.0.0.1`/`::1`.
- **Credentials never leave the server**: the nCore password is only ever written to the
  Keychain or the encrypted secrets file; the nCore passkey embedded in download URLs is used
  server-side only. Logs redact secret-bearing fields.

## Settings reference

(`src/settings/settings.ts`; `GET`/`PUT /api/settings`)

| Setting | Default | Meaning |
|---|---|---|
| `tmdbKey` | `null` | TMDB API key |
| `lang` | `hu` | Preferred language (`hu` \| `en`) — picks default release language and TMDB metadata locale |
| `maxResolution` | `1080p` | Default max quality for the auto-picked release (`2160p`\|`1080p`\|`720p`\|`SD`) |
| `cacheLimitGb` | `100` | Disk cache size limit (LRU eviction of finished, non-seeding torrents) |
| `showAllReleases` | `false` | Show EXTRAS/3D releases (hidden by default) |
| `ncoreUser` | `null` | nCore username (password lives in the secret store) |
| `memoryLimitMb` | `2048` | Rolling mode: RAM for the piece windows before they spill to a temp disk file — a total, split evenly over the torrents streaming through memory |
| `readAheadSec` | `60` | Rolling mode: seconds downloaded ahead of the playhead |
| `keepBehindSec` | `60` | Rolling mode: seconds kept behind the playhead before eviction |
| `storageMode` | `rolling` | Default storage mode per session (`rolling`\|`full`); overridable per movie |
| `uploadLimitKbps` | `0` | Global BitTorrent upload limit, kbit/s (`0` = unlimited) |
| `maxTranscodes` | `3` | Sessions allowed to transcode at the same time (1–10); direct play and remux don't count |

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | Listen port |
| `HOST` | `0.0.0.0` | Listen address |
| `DATA_DIR` | `data` (relative to cwd; `/data` in the Docker image) | Database, torrent downloads, HLS output, `secrets.enc` |
| `ALLOWED_HOSTS` | (none) | Extra accepted `Host` names/IPs, comma separated |
| `ALLOWED_ORIGINS` | (none) | Extra accepted `Origin` values for state-changing requests, comma separated |
| `ENCODER` | `auto` | Force the transcode backend: `videotoolbox` \| `nvenc` \| `cpu` \| `auto` (auto-detect, with an NVENC usability test) |
| `SECRET_STORE` | (none) | On macOS, set to `file` to use the encrypted file instead of the Keychain |
| `SECRET_KEY` | (none) | 32-byte key (64 hex chars or base64) for the encrypted secrets file; required wherever the Keychain isn't used. Alternative: a Docker secret mounted at `/run/secrets/nstream_key` |

## Known limitations

- Movies only — no TV series support.
- After seeking, a text-subtitle cue that started before the seek point is not shown (only cues
  starting from the new position are emitted).
- Dolby Vision profile 5 (no HDR10/SDR-compatible base layer) is always transcoded — no direct
  play or remux, since no client here has a DV decoder.
- AV1 and VP9 video are never remuxed into MPEG-TS; they always transcode.
- In rolling storage mode, pieces outside the current window are evicted, but BitTorrent has no
  way to revoke a `HAVE` already sent to peers — a peer's request for an evicted piece is
  answered with a protocol-level reject rather than served.
- Two viewers of the same movie share one resume position (last writer wins).
- When the Mac is the server, it must stay awake (and not go to sleep) for playback and
  background seeding to keep working — there's no built-in `caffeinate`/sleep-prevention.
