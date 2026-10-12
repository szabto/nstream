# nCore Streamer — Design Spec

Date: 2026-10-12
Status: Approved 2026-10-12 (amended during planning — see §14)

## 1. Purpose

A personal, self-hosted, Netflix-style web app running on the user's Mac. Browse any movie
(catalogue from TMDB), open it, see which nCore releases exist and whether they are seeded,
press Play and watch immediately while the torrent downloads — with seeking anywhere,
release (quality) switching, and audio/subtitle track switching.

**Success criteria**
- From pressing Play on a seeded 1080p release to first frame: typically < 20 s.
- Seeking to an arbitrary point starts playback there without downloading the whole file.
- Any common release plays in Chrome/Safari regardless of container/codec (MKV, HEVC, DTS, TrueHD…).
- Watched state and resume position persist across restarts.

**Scope**
- In: movies only; single user; runs on localhost / LAN; macOS host.
- Out (v1): TV series (separate follow-up spec), multi-user accounts, app-level auth,
  remote/VPS deployment, seeding management beyond the active session.

## 2. Decisions (agreed during brainstorming)

| Topic | Decision |
|---|---|
| Deployment | Local Mac, browser on same machine or LAN. No app auth. |
| Quality | = choosing among nCore releases (720p/1080p/2160p…). No adaptive bitrate ladder. |
| Language | Preferred language (HU/EN) picks default release; in-player audio + subtitle track menu. |
| Catalogue | TMDB (user supplies free API key). nCore is queried only when a movie page opens. |
| Series | Phase 2. |
| Pipeline | On-demand HLS (Jellyfin-style), always transcode video. |
| Hit & run | User is nCore VIP — stop torrent when playback session ends; keep cached data. |

## 3. Architecture

Single Node.js 25 process (TypeScript), one `npm start`.

```
Browser (React + hls.js)
   │  REST /api/*      HLS /stream/*
   ▼
Fastify server
 ├─ tmdb/        TMDB client + SQLite cache
 ├─ ncore/       login, session, search JSON, release-name parser, .torrent fetch
 ├─ torrent/     WebTorrent engine wrapper, file selection, range server with piece priority
 ├─ transcode/   ffprobe, HLS session manager, ffmpeg process control
 ├─ library/     watched state, resume positions, availability
 ├─ settings/    config + Keychain credential storage
 └─ db/          node:sqlite, migrations
```

Each module exposes a small typed interface; consumers never reach into internals.
Data directory: `./data` (SQLite file, torrent payloads, HLS segments).

## 4. nCore integration (`ncore/`)

Findings from inspecting the live site (2026-10-12):

- **Login:** `POST https://ncore.pro/login.php` form fields `nev`, `pass`, `ne_leptessen_ki=1`,
  `set_lang=hu`, `submitted=1`. Session cookie `PHPSESSID` (store whole cookie jar).
  Expired session = request redirects to `login.php` → re-login silently with Keychain password.
- **Search JSON:** `GET /torrents.php?mire=<q>&miben=<imdb|name>&tipus=kivalasztottak_kozott&kivalasztott_tipus=<cats>&jsons=true`
  → `{ results[], total_results, onpage, perpage }` (strings for numbers).
  Each result: `torrent_id, category, release_name, details_url, download_url, freeleech,
  imdb_id (string | false), imdb_rating, size, type, leechers, seeders`.
- **Download:** `download_url` = `/torrents.php?action=download&id=<id>&key=<32-char passkey>`.
  Passkey never leaves the server and is never logged.
- **Categories used:** `hd_hun, hd, xvid_hun, xvid`. `_hun` → HU, otherwise EN.
  DVD categories are excluded.
- **Lookup strategy:** search by IMDb id; if TMDB has no IMDb id or zero results, fall back to
  `miben=name` with the original title and filter by year in the release name.

**Release parser** (pure function, heavily unit-tested) extracts from `release_name`:
resolution (2160p/1080p/720p/SD), source (BluRay, REMUX, WEB-DL, WEBRip, BDRip…),
video codec (x264/x265/HEVC/AVC/VC-1), HDR flags (HDR, HDR10, DV/DoVi), audio (DTS, DTS-HD,
TrueHD, Atmos, DD/DDP, channels), flags (REPACK, REMASTERED, EXTRAS, 3D, Open.Matte),
foreign-language markers (e.g. `German.DL`), group. Free-text names like `Mátrix 2160p UHD Bluray`
fall back to resolution-only.

**Filtering:** drop disc images (`BD25`, `BD50`, `DVD9`, `COMPLETE.BLURAY`, `ISO`).
Hide `EXTRAS` and `3D` unless "show all releases" is toggled.

**Ranking / default pick:** group by resolution (2160p, 1080p, 720p, SD); within group sort by
preferred language, then seeders. Default = preferred language, ≤1080p by default
(configurable max), most seeders, seeders > 0.

**Caching:** releases cached per IMDb id in SQLite. Opening a movie page returns cached releases
instantly and always triggers a fresh nCore query (stale-while-revalidate); UI updates when it
lands. Availability = any visible release with seeders > 0; stored with `checked_at`.
If nCore fails, cached data is shown with a "couldn't refresh" notice.

## 5. TMDB (`tmdb/`)

- Endpoints: trending, popular, top rated, now playing, discover by genre, search, movie details
  (with `external_ids`, `credits`, `videos`, `images`).
- Metadata language follows preferred language (`hu-HU` / `en-US`), with English fallback for
  empty overviews.
- Responses cached in SQLite (lists 6 h, details 7 d). Search queries cached as well
  ("local DB cache of what I already searched"); search page also shows recent searches.
- Images loaded directly from TMDB's image CDN.

## 6. Streaming engine

### 6.1 Torrent layer (`torrent/`)
- WebTorrent in Node. Private torrents: tracker only (no DHT/PEX/LSD) — verify engine honours
  the `private` flag; force-disable otherwise.
- On play: fetch `.torrent`, choose largest video file (`.mkv/.mp4/.avi/.m2ts/.ts`; ignore
  `sample`), deselect all other files except small external subtitle files (`.srt/.ass`).
- Internal range server: `GET /internal/file/:sessionId` with HTTP Range; reading a range
  raises priority of those pieces (sequential from read offset). On start, prioritise first and
  last ~10 MB (container headers / MKV cues / MP4 moov).
- When the playback session ends (player closed + idle timeout 2 min), torrent is stopped;
  payload stays on disk for instant re-watch.

### 6.2 Transcode layer (`transcode/`)
- `ffprobe` the internal URL → duration, video stream info (codec, resolution, HDR transfer),
  audio tracks (language, codec, channels, title), subtitle tracks (language, codec,
  forced/default flags) + external subtitle files.
- **Playlist:** a full VOD HLS playlist of fixed 6 s segments covering the whole duration is
  returned immediately (scrubbing works before data exists).
- **Encoding:** always `h264_videotoolbox`, keyframes forced every 6 s
  (`-force_key_frames expr:gte(t,n_forced*6)`), source resolution kept, bitrate scaled by
  resolution. Hardware decode via `-hwaccel videotoolbox`.
- **HDR/DV → SDR tone mapping** via `scale_vt` colour conversion (no zscale/libplacebo in local
  ffmpeg 8.1). Verified during planning on a synthetic 4K PQ HEVC clip: 4K→1080p SDR at ~6× realtime,
  4K→4K at ~2.6×; visual quality on real DV/HDR10 content is checked in final acceptance.
- **Audio:** selected track → AAC stereo 192 kbps.
- **Subtitles:** local ffmpeg has no libass/`subtitles` filter, so **text** subtitles (embedded SRT/ASS
  and external `.srt` files) are emitted as WebVTT (side output of the same ffmpeg run / converted
  external file) and rendered by the browser — switching them needs no restart. **Image** subtitles
  (PGS/VobSub) are burned in with `overlay` (switch = restart at current position).
- **Seeking:** segment N requested →
  - exists on disk → serve;
  - current ffmpeg will produce it within ~3 segments → wait;
  - otherwise kill ffmpeg, restart with `-ss N*6`, `-start_number N`, `-output_ts_offset`.
- **Track switch** (audio, or image subtitle) = new transcode session variant starting at current
  position; player reloads source (~2 s pause). Text subtitle switches are client-side only.
- Segments stored per session under `data/hls/<session>/`; deleted when session ends.
- Only one active playback session at a time (single user); starting a new one ends the old one.

### 6.3 Player status
Player overlay while buffering shows peers, download speed, buffered-ahead seconds, and a
"waiting for torrent data" vs "transcoding" state. Exposed via `GET /api/sessions/:id/status`
(polled every 2 s).

## 7. Library (`library/`)

- Resume position saved every 10 s from the player and on pause/close.
- Watched when position ≥ 90 % of duration; can be toggled manually.
- Rows: "Continue watching", "Watched" (filterable), and availability badges on any title whose
  nCore releases have been checked ("available" / "not available" / no badge if unchecked).
- Filter toggle "only available" applies to checked titles.

## 8. Data model (SQLite via `node:sqlite`)

- `settings(key PK, value)` — tmdb key, preferred language, max default resolution,
  cache size limit, nCore username. (Password lives in macOS Keychain, service `ncore-streamer`.)
- `ncore_session(id=1, cookies, updated_at)`
- `tmdb_cache(key PK, json, fetched_at)`
- `search_history(query PK, last_used_at)`
- `releases(torrent_id PK, tmdb_id, json, download_url, fetched_at)` + index on `tmdb_id`
  (`json` = browser-safe parsed release; `download_url` with passkey never leaves the server)
- `availability(tmdb_id PK, imdb_id, available, best_seeders, checked_at)`
- `progress(tmdb_id PK, imdb_id, torrent_id, position_s, duration_s, watched, updated_at)`
- `cache_entries(torrent_id PK, path, bytes, last_access)` — LRU eviction
  (default limit 100 GB) of torrents not in an active session.

## 9. Frontend

React + Vite + TypeScript, hls.js. Dark Netflix-like visual language.

- **Setup screen** (first run / logged out): nCore username + password, TMDB key, preferred
  language. Validates by logging in and making a test TMDB call.
- **Home:** hero banner (trending item, backdrop, Play / More info), horizontal rows: Continue
  watching, Trending, Popular, Top rated, genre rows. Cards show poster, watched tick, progress
  bar, availability badge.
- **Search:** debounced instant search, recent searches, results grid.
- **Movie page/modal:** backdrop, title, year, runtime, rating, overview, cast; release picker
  grouped by resolution with language, size, seeders, source/HDR/audio chips; Play button uses
  default pick; marks watched/unwatched.
- **Player:** full-screen hls.js player; controls: play/pause, scrub bar with full duration,
  ±10 s, volume, fullscreen; menus: Quality (switch release → new session at current
  position), Audio, Subtitles; buffering overlay with torrent stats; keyboard shortcuts
  (space, ←/→, f, m).
- **Settings:** account (logout/relogin), TMDB key, language, default max resolution, cache
  limit + "clear cache", show-all-releases toggle.

## 10. API (outline)

```
POST /api/setup                     {ncoreUser, ncorePass, tmdbKey, lang}
GET  /api/settings | PUT /api/settings
GET  /api/browse/home               rows for home
GET  /api/search?q=                 TMDB search (cached) + recent searches
GET  /api/movies/:tmdbId            details + cached releases + progress
GET  /api/movies/:tmdbId/releases   fresh nCore query (SWR refresh)
POST /api/movies/:tmdbId/watched    {watched}
POST /api/sessions                  {tmdbId, torrentId, audio?, subtitle?, startAt?} → {sessionId, tracks, duration}
GET  /api/sessions/:id/status
POST /api/sessions/:id/progress     {position}
DELETE /api/sessions/:id
GET  /stream/:sessionId/index.m3u8
GET  /stream/:sessionId/seg/:n.ts
GET  /stream/:sessionId/subs/:subId.vtt   (emb-N | ext-N)
GET  /internal/file/:sessionId           (loopback only; byte ranges for ffprobe/ffmpeg)
POST /api/search/history | POST /api/cache/clear | POST /api/logout | GET /api/status
```

## 11. Error handling

- nCore login failure → setup screen with message; network failure → cached data + notice.
- Torrent with 0 peers after 30 s → player shows "no peers" with option to pick another release.
- ffprobe fails (header pieces unavailable) → retry while data arrives, timeout 60 s → error.
- ffmpeg crash → one automatic restart at current segment, then surface error.
- TMDB key invalid / rate-limited → settings prompt / cached data.
- Passkey and password never logged; logs redact `key=` params.

## 12. Testing

- **Unit (Vitest):** release-name parser (table of real nCore names incl. those in §4),
  ranking/default pick, filtering, segment-scheduling logic (serve / wait / restart decision),
  playlist generation, LRU eviction, SWR cache.
- **Integration:** nCore client against recorded fixture responses (JSON with fake passkey);
  transcode pipeline against a local generated test file (ffmpeg `testsrc` MKV with 2 audio
  tracks + subtitle) served through the range server, including seek-restart and track switch.
- **Torrent:** local tracker-less test using WebTorrent seeding a generated file in-process.
- **Manual acceptance:** real nCore 1080p HU release; 4K HDR release; seek to 75 %; switch audio;
  switch release; restart server and resume.

## 13. Risks

1. HDR tone mapping with `scale_vt` — validated first.
2. WebTorrent native deps (`utp-native`, `node-datachannel`) on Node 25 — fall back to TCP-only
   / disable WebRTC if they fail to build.
3. Slow swarms (few seeders) → long waits; mitigated by seeder-ranked default pick.
4. nCore markup/JSON changes — isolated in `ncore/` with fixture tests.

## 14. Amendments during planning (2026-10-12)

- Text subtitles are delivered as WebVTT instead of burned in (local ffmpeg lacks libass); image subtitles still burned.
- HLS restarts use `-copyts -start_at_zero -muxdelay 0 -muxpreload 0` and offset forced keyframes so segment N always starts at PTS N·6 (verified).
- ffmpeg is paused (SIGSTOP) when more than 20 segments ahead of the viewer, resumed within 10.
- Data model keyed by TMDB id; cache index keyed by nCore torrent id (torrent data stored under `data/torrents/<torrentId>`).
- Known limitation: after a seek, a text-subtitle cue that started before the seek point is not shown.

## 15. Phase 1.5 additions (approved by the user 2026-10-12)

User context: Samsung QE83S90DAE (2024, Tizen 9 web runtime), Mac M5 Pro today, custom Linux NAS with an NVIDIA Quadro P1000 next.

### 15.1 Playback modes (original quality first)
Client sends capabilities when starting a session (`client: 'tizen' | 'browser'`, decodable video codecs incl. HEVC 10-bit, HDR support, audio codecs). Server chooses per session:
- **direct** — the client plays the original file over HTTP byte ranges (`/stream/:sid/file`). Only for the Tizen app (Samsung AVPlay), when video, audio track and container are supported. Samsung TVs do not support Dolby Vision: DV with an HDR10/SDR-compatible base layer (profile 8.x, 7) is treated as HDR10; DV profile 5 (no compatible base layer) is NOT direct-playable.
- **remux** — video stream copied, audio copied or converted (Tizen: DTS/TrueHD → EAC3 5.1; browser: non-AAC → AAC stereo), HLS MPEG-TS segments cut at the real keyframes. Keyframe times come from the MKV Cues index (read from the file tail already prefetched); files without a usable index fall back to transcode.
- **transcode** — current path (VideoToolbox / NVENC / CPU), also used for burned image subtitles, unsupported codecs, DV profile 5, or when the user picks "Force transcode".
The player shows the active mode ("Original", "Remux – audio converted", "Transcoded") and offers "Force transcode".

### 15.2 Buffering & storage modes
Settings: memory limit (MB), read-ahead (s), keep-behind (s), default storage mode (`rolling` | `full`), global upload limit. The settings page shows how much playback the memory limit holds at typical bitrates (4K remux ≈ 80 Mbit/s, 4K WEB ≈ 25, 1080p ≈ 12, 720p ≈ 5) and, when known, at the current release's average bitrate (size ÷ duration).
- **rolling**: only the window [playhead − keep-behind, playhead + read-ahead] is selected/downloaded; pieces are kept in a memory chunk store up to the memory limit and spill to a temporary disk store beyond it; pieces outside the window are evicted; nothing remains after the session; no seeding of evicted pieces.
- **full**: whole video file downloads in the background, stays in the disk cache, and keeps seeding while the server runs (per-torrent pause/resume, global upload limit); the existing LRU cache limit applies.
Movie page offers a per-movie override ("Download & seed this one"). Status page shows the window bar, memory used vs limit, spilled bytes, and seeding torrents.

### 15.3 Docker on the NAS
Multi-stage image (web build → runtime on an NVIDIA CUDA base with an ffmpeg build that has NVENC/NVDEC/CUDA filters). Encoder backend selectable/auto-detected: `videotoolbox` | `nvenc` | `cpu`. Secrets without Keychain: nCore password in an AES-GCM encrypted file in the data volume, key from env/Docker secret. docker-compose with GPU reservation, data volume, host networking. Allowed hosts include the container host's addresses + `ALLOWED_HOSTS`.

## 16. Phase 2: multiple viewers and background downloads (approved 2026-10-12)

Supersedes "only one active playback session at a time".

### 16.1 Multiple simultaneous viewers
- Each client (browser profile / TV app) has a random `clientId` (localStorage `nstream.clientId`) and a display name (derived from the user agent: "Samsung TV", "Chrome on Mac", …) sent with `POST /api/sessions`. Starting playback replaces only the previous session of the same `clientId`.
- PlaybackManager holds a map of sessions; per-session HLS session, mode, idle timer, tracks. Torrents are reference-counted: shared by all sessions (and downloads) using the same release; closed when the last user leaves unless seeding/downloading.
- Serialization: per-client queue for start/end; per-torrent lock for open/close; cache eviction global and never evicts a torrent in use.
- Rolling window: union of all readers' windows of that torrent. Memory limit is a total across rolling torrents, divided evenly among open rolling torrents (recomputed on open/close).
- `maxTranscodes` setting (default 3): a start that would need a transcode beyond the limit fails with a clear error (`transcode_limit`); direct/remux don't count.
- Torrents page: one live card per session (client name, movie, mode, position) + shared-torrent viewer count.
- Progress stays per movie (last writer wins).

### 16.2 Background downloads
- `POST /api/downloads {tmdbId, torrentId}` queues a full download (no viewer); `maxActiveDownloads` setting (default 3), others queued FIFO; pause/resume/remove (with or without files); persisted in SQLite and resumed on startup; becomes seeding when complete.
- Refuse when the release size exceeds free cache space (`cacheLimitGb` minus protected usage) with a clear message; LRU never evicts queued/active/seeding downloads.
- Movie page "Download for later" (uses the selected release); badges on cards/movie page ("⬇ 45%", "Downloaded"); Torrents page "Downloads" section (progress, speed, peers, ETA, state).
- Watching a downloading movie shares the torrent (full mode); once complete playback reads from disk.
