# Follow-ups

Known, accepted issues from the reviews (none blocks normal use). Grouped by area.

## Playback / HLS
- A backward seek of more than ~3 min can cause one avoidable ffmpeg restart when playback reaches the old live edge (segment pruning is keyed on the last requested segment). Fix: never prune current-run segments in `[lastRequested, highestDone]`.
- Prewarmed resume segments could be pruned if a client fetches segment 0 before seeking (unverified on AVPlay).
- A segment being served can be pruned under a stale (already aborted) request → ENOENT on that request only.
- Remux runs that keep crashing never fall back to transcode automatically (Force transcode works).
- Open-GOP HEVC remux cutting is untested; a wrong SeekHead Cues pointer gives up instead of tail-scanning; a non-timeout keyframe read error is cached as "no index".
- Text-subtitle cue spanning a seek point is not shown (spec limitation).
- The HLS fallback of a direct-play session (started only if direct play fails) can transcode without counting against `maxTranscodes`.
- A start refused with `transcode_limit` has already ended that client's previous session; the player keeps the dead session id until the user acts.
- StatsPanel's 1 s polling keeps running while the player controls are hidden.
- Release switch inside the player sends its progress report without waiting (≤10 s of resume position can be lost).
- `-tune ll` on NVENC may cost some quality; consider `-tune hq` after watching on the NAS.
- CPU tone-map fallback assumes 10-bit HDR input.

## Torrent / storage
- Rolling mode re-selects all wanted ranges on every window update (CPU only; correctness fine). Only re-select when the window changes.
- Legacy partial caches open in full mode; a torrent stays full once opened full; memory/window settings apply to newly opened torrents.
- Seeding restore re-downloads the `.torrent` from nCore (seeding is lost if the release disappears from search); consider persisting `.torrent` files.
- A start stuck on nCore/peers holds up only its own client's DELETE/idle sweep and the operations on that torrent (other viewers of it leaving, seeding pause, delete), since the `.torrent` download and `engine.open` run under the per-torrent lock; add timeouts to `downloadTorrent`/`engine.open`.
- Shrinking the per-torrent memory share (another movie starts streaming through memory) applies to later pieces only: chunks already in RAM stay until evicted, so the total can briefly exceed the limit.
- Status page: rolling-session rows (0 bytes) are hidden, so their ratio isn't shown; memory accounting excludes in-flight buffers.
- Background downloads: restore re-downloads the `.torrent` from nCore like seeding restore (a release gone from nCore turns the download into `error`; nCore down retries with backoff, in memory only); completion is noticed by a 5 s poll and the cache limit is enforced every 30 s per open download, so the disk can briefly overshoot by what downloads in 30 s; lowering `maxActiveDownloads` doesn't pause downloads already running; `cache_full` compares the release size with the limit minus downloads (full size) and seeding/playing torrents' last recorded bytes; an nCore error for a deleted torrent that isn't a NotFoundError is retried (capped at 10 min) rather than marked `error`.
- Movie page doesn't show a download's retrying state (last error / next try); only the Torrents page does.
- After an nCore login failure, downloads stay blocked (no retries, no promotions) until the user resumes one; fixing the login in Settings alone doesn't unblock them.
- Seeding restore failures at boot are reported but not retried (downloads retry with backoff).
- Movie page shows only the most recently added download of a movie (another release's download of the same movie is managed on the Torrents page).
- Idle-sweep ends are no longer awaited by `sweepIdle()` (a stuck client can't stall it); a failing end is only logged.

## TV app
- From Setup → Server address, switching to an already-configured server lands on the Setup form (Back/relaunch fixes it); navigate to Home when status says configured.
- Real-AVPlay behaviour to verify: remux time offset/calibration, buffering parameters, track mapping, `SET_MODE_4K` on HD files.
- Focus memory: stale opener restore after red/green shortcuts; duplicate cards restore the first match; unbounded focus map.
- f/m shortcuts are lowercase only.

## Server / misc
- nCore password is passed to `security` via argv on macOS (briefly visible in `ps`).
- Settings page stays blank if the settings fetch fails.
- EXTRAS-only seeded releases count as "available".
- TMDB stale-cache fallback can mask a revoked key; genre-list errors are swallowed on Home.

## Phase 2 residuals (final review)
- With broken nCore credentials and `maxActiveDownloads > 1`, one burst of up to `maxActiveDownloads` login attempts can happen before the auth block engages (no single-flight login in `NcoreClient`). Fix: share one in-flight relogin promise in `NcoreClient.authed()`.
- The Movie page's download button drops the `waiting` / `lastError` / `retryAt` fields, so a download waiting for a memory-streaming viewer shows "Downloading · 0%" there (the Torrents page is correct).
