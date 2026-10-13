# nStream — TV series

Date: 2026-10-13
Status: Draft — awaiting user review
Builds on: `2026-10-12-ncore-streamer-design.md` (series were "Phase 2 / separate spec").

## 1. Goal

Netflix-style series in the same app (browser and Samsung TV): browse and search series next to
movies, open a show, pick a season and an episode, and play it instantly from nCore. Releases are
mostly season packs and complete packs, plus single-episode releases for shows still airing. The
player offers the next episode with a countdown, progress is kept per episode, and "Continue
watching" points at the next episode to watch.

**Success criteria**
- Playing an episode from a season pack starts as fast as a movie (typically < 20 s to first
  frame on a seeded release), without downloading other episodes.
- "Next episode" from the same pack continues in the same torrent, with no new torrent added.
- Two viewers can watch different episodes of the same pack at the same time.
- The episode → file mapping is correct for every video file in real packs (verified: lenient
  matching recognised 76/76 episode files of `Game.of.Thrones.S01-S08.720p…`; only `sample.mkv`
  was skipped).
- Movies behave exactly as before. The schema change is additive (the NAS database keeps working).

**Out of scope (v1):** anime absolute numbering (`Show - 123`), specials/season 0 handling beyond
listing, multi-episode files (`S01E01E02` plays as the first episode), subtitles download from
external sites.

## 2. Decisions (agreed during brainstorming)

| Topic | Decision |
|---|---|
| Experience | Netflix-like: show page with seasons + episodes, auto next episode, per-episode progress, "Continue watching" shows the next episode, on the TV too. |
| Placement | Mixed home page: series rows and series genre rows among the movie rows; one search for both. |
| Downloads | Per episode: "Download for later" / "Download & seed" fetch only that episode's file from a pack. |
| Model | Approach 1: the episode is a first-class item (`episode: { showId, season, number }`), plus a `fileIndex` per playback session. |

## 3. Verified facts

- nCore series categories: `hdser`, `hdser_hun`, `xvidser`, `xvidser_hun`. IMDb-id search works
  for series. For example, `tt0944947` (Game of Thrones) returns 83 releases: per-season packs
  (`…S03.2160p…`), complete packs (`S01-S08`, `COMPLETE`) and single seasons in several languages.
- A pack's file list is in the `.torrent` file. `parse-torrent` (already a dependency) reads it
  offline. Fetching the `.torrent` from the website is not a tracker download.
- File names vary within one pack: `Game.of.Thrones.S06E10…`, `gameofthrones.s04.e01…`,
  `Tronok.harca.S02…`. The pattern `s(\d{1,2})[ ._-]?e(\d{1,3})|(\d{1,2})x(\d{2})`, matched
  against the path (file name or folder), recognised every episode file. `Sample/` files and
  small extras are excluded.
- The engine already accepts `fileIndex` when opening a torrent (`OpenOptions.fileIndex`), and
  the rolling window is already per viewer (owner = session), united at piece level.
- The IMDb ratings dataset (already imported daily) includes series (`tvSeries` tconsts) and
  episodes.
- TMDB: `/3/tv/{id}` (append `external_ids,videos,credits`), `/3/tv/{id}/season/{n}` (episodes,
  stills, runtimes), `/3/trending/tv/week`, `/3/tv/popular`, `/3/tv/top_rated`,
  `/3/discover/tv?with_genres=…`, `/3/genre/tv/list`, `/3/search/multi`.

## 4. Data model (SQLite, additive migration)

| Table | Columns | Purpose |
|---|---|---|
| `series_releases` | `torrent_id` PK, `show_id`, `json` (browser-safe Release), `download_url` (server only), `kind` (`episode`/`season`/`multi`), `seasons` (JSON array, from the name), `files_checked_at` NULL until the file list was read, `fetched_at` | nCore releases per show |
| `series_files` | `torrent_id`, `file_index`, `season`, `number`, `size`, `path`; PK (`torrent_id`, `file_index`) | episode → file map from the `.torrent` file list |
| `episode_progress` | `show_id`, `season`, `number`, `torrent_id`, `file_index`, `position_s`, `duration_s`, `watched`, `updated_at`; PK (`show_id`, `season`, `number`) | per-episode progress |
| `downloads` | + `season`, `episode`, `file_index` (NULL for movies) | per-episode background download |
| `cache_entries` | + `season`, `episode`, `file_index` (NULL for movies) | Torrents page labelling, cache accounting |

TMDB show and season data use the existing `tmdb_cache` (keys `tv:{id}:{lang}`,
`season:{id}:{n}:{lang}`). Movie tables and rows are untouched.

**Identity in code:** a movie keeps `tmdbId`. An episode is `episode: { showId, season, number }`.
`StartRequest` gains optional `episode` and `fileIndex`. Progress reports go to `episode_progress`
when the session has an `episode`, otherwise to the movie `progress` table.

## 5. Releases and pack handling (`src/series/`)

- **Search:** use the show's IMDb id (TMDB `external_ids`) in the four series categories. If
  that finds nothing, fall back to the original name, filtered by name similarity. Results are
  cached in `series_releases`, refreshed when the show page opens (like movie releases).
- **Name classification:** `S02E05` → `episode`; `S02` → `season`; `S01-S08`, `COMPLETE`,
  `Complete Series` → `multi` (seasons unknown means "all"). The name is only a hint for which
  file lists to read.
- **File lists, read lazily and kept forever:** when a season is opened, take the releases whose
  name hint covers it, rank them by the default rule (below), read the file lists of the best 6,
  and fill `series_files`. Others are read when their version picker opens. A file list never
  changes, so it is read once.
- **Episode → file:** the pattern from §3 applied to the file path. Video files only. Skip
  `sample` paths and files under 50 MB. When two files map to one episode, keep the largest.
- **Versions of an episode:** every release with a `series_files` row for (season, number),
  grouped by resolution like movies. Each is labelled "Single episode" / "Season pack (S02, 10
  episodes)" / "Complete series". The shown size is the episode file's size.
- **Default version, in this order:**
  1. The release this show was last watched from, if it contains the episode.
  2. Preferred language.
  3. Max resolution setting.
  4. Seeders.
  5. A pack over a single episode on a tie, so the next episode continues in the same torrent.
- **Availability:** an episode is available if a seeded release contains it. A season shows how
  many of its episodes are available.

## 6. Engine (`src/torrent/`, `src/playback/`)

- **`OpenedTorrent`:** `file(index)` gives a streamable file (byte ranges / read streams) for
  any file in the torrent. `video` / `videoIndex` stay as the default file (movies unchanged).
- **Rolling window per file:** `setWindow(position, duration, owner, fileIndex?)` maps seconds
  within that file to its piece range. The torrent keeps the union over owners, so several
  viewers on different files of one pack share one torrent.
- **Head/tail prefetch:** for the MKV cues index, done per file the first time that file is used.
- **Probe and keyframe caches:** keyed by (`torrentId`, `fileIndex`) in the torrent pool.
- **Sessions:** a session carries `fileIndex`. Starting the next episode in the same torrent
  reuses the open torrent; the previous file's pieces leave through normal rolling eviction.
- **External subtitles:** only files whose name matches the episode (same SxxEyy, or the same
  base name as the video).
- **Full mode / downloads:** select only the episode's file (WebTorrent file selection). Another
  episode of the same pack adds its file to the selection. Seeding serves the pieces we hold.
  The cache limit and the size check use the episode file's size.
- **Unchanged:** transcode/remux/direct decisions, HLS, tracker announces.

## 7. Next episode and "Continue watching"

- **Watched:** at 90 % of the episode (`WATCHED_RATIO`), as for movies.
- **Next episode:**
  - (season, number + 1) if TMDB lists it, else (season + 1, 1).
  - Played from the current torrent if it contains it, else the default version (§5).
  - Not offered when no seeded release contains it.
- **Player end card:**
  - In the last 30 s, a card "Next episode: S02E06 – Title" with a 10 s countdown.
  - Enter/OK plays it at once; Back cancels. On the TV the card's button has focus.
  - Without a next episode: "Back to the show".
- **Player controls:** a ⏭ "Next episode" button (episode sessions only).
- **"Continue watching" row (mixed with movies, newest first):**
  - One card per show, with the show's poster.
  - A started, unfinished episode shows "S02E05 · 12 min left". Its Play resumes it.
  - After a finished episode, the card shows "Next: S02E06". Its Play starts that one.
  - The show leaves the row once its last aired episode is watched.

## 8. API (outline)

| Route | Returns |
|---|---|
| `GET /api/browse/home` | adds `tv-trending`, `tv-popular`, `tv-top_rated` rows; TV genres join the daily-shuffled genre rows (`tvgenre-{id}`); cards carry `kind: 'movie' \| 'show'`; "Continue watching" mixes both |
| `GET /api/browse/grid/:kind/:id` | adds kinds `tvlist`, `tvgenre` |
| `GET /api/browse/genres` | `{ movie: GenreTile[], tv: GenreTile[] }` |
| `GET /api/search` | TMDB multi-search; movies and shows (people dropped) |
| `GET /api/shows/:id` | show details (IMDb score), seasons with episode counts and per-season progress/availability, resume target (next episode) |
| `GET /api/shows/:id/season/:n` | episodes (still, runtime, overview, progress, availability, default version id); reads the needed file lists first (§5) |
| `GET /api/shows/:id/episode/:s/:e/releases` | version picker payload (grouped, labelled, sizes per episode file); reads any unread file lists of candidate releases |
| `POST /api/shows/:id/episode/:s/:e/watched` | toggle watched |
| `POST /api/sessions` | accepts `episode` + `fileIndex` |
| `POST /api/downloads` | accepts `episode` + `fileIndex` |

## 9. Web UI

- **Home:**
  - Series cards look like movie cards plus a small "SERIES" tag and the IMDb badge.
  - A series can be the hero, with its TMDB trailer.
  - The sticky hero / pinned rows layout applies as today.
- **Search:** one field; results mixed, with the "SERIES" tag.
- **Genres:** movie genres, then a "Series" section.
- **Show page `/show/:id`:**
  - Hero: backdrop, title, years ("2011–2019"), seasons count, IMDb, overview, cast.
  - Buttons: ▶ Play (resume / next / S01E01), Trailer, Mark watched.
  - Season selector: horizontal pills with "6/10" progress.
  - Episode list: still, "E05 · Title · 52 min", two-line overview, progress bar or ✓, an
    unavailable state.
  - Enter or click plays the default version. A "Versions" button opens the version picker,
    which also holds the download buttons.
- **Player:**
  - Title "Show · S02E05 · Title".
  - The Quality panel lists the versions containing this episode.
  - ⏭ next episode button, and the end card (§7).
- **Torrents / Downloads pages:** rows labelled "Show · S02E05", sizes per episode file.
- **TV:** everything remote-navigable.
  - Show page: initial focus on Play; down goes to the season pills (left/right), down again to
    the episodes.
  - The end card takes focus.

## 10. Error handling

- **No release / no file for an episode:** shown as unavailable, never a broken play button.
  Other episodes keep working.
- **`.torrent` download fails:** that release is skipped for this request and retried on the
  next one.
- **A pack whose files match no episode pattern:** listed only as "Complete pack — episodes not
  recognised", with no play button (not guessed).
- **nCore auth errors:** behave as today (re-login, else setup).

## 11. Testing

- **Episode pattern:** real file names from packs (`S06E10`, `s04.e01`, `4x01`, folder-based,
  `Sample/…`, extras).
- **Release-name classification** (`episode` / `season` / `multi`) and the default-version
  ranking.
- **`series_files` building** from a stored real `.torrent` fixture (GoT 720p pack, 85 files).
- **Engine:**
  - `file(index)` streams the right bytes.
  - Two owners on two files of one torrent keep both windows.
  - Per-file probe cache.
  - Full-mode selection of one file.
- **Next-episode resolution:** same torrent, season boundary, missing next.
- **"Continue watching" merging** of movie and episode progress.
- **API routes** via Fastify `inject`.
- **Web:** pure helpers (labels, countdown state, focus order) unit-tested, as today.
- **Regression:** the movie flows' existing tests stay green.
