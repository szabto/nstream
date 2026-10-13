# Series — Stage 2a: Multi-file Engine Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One opened torrent can serve any of its files: each playback session plays the file it asks for (`fileIndex`), several sessions can play different files of one torrent at once, and every per-file cache (probe, keyframe index, subtitles) follows the session's file. There is no user-visible change, and movies behave exactly as before.

**Architecture:** The `RollingController` becomes torrent-wide. It still takes the default file's span, so the existing single-file use and tests are unchanged, and it can also take every file's span plus a default file. Each owner's window and each reader carries its file, and selection/eviction is computed over the whole torrent, so pieces at file boundaries and switching episodes are handled in one place. `OpenedTorrent` gains `file(i)`, `ensureFile(i)` (full mode: select that file plus its head/tail) and `fileStats(i)`. `setWindow` takes a file index. The torrent pool caches probe and keyframes per file. Sessions carry a `fileIndex` (default: the torrent's default video file), which is used for the internal/direct file routes, the probe, the keyframes, the external subtitles, the window and the size/bitrate figures.

**Tech Stack:** Node ≥ 25 (native TS), WebTorrent 3, Vitest; the existing local-seeder engine tests.

**Spec:** `docs/superpowers/specs/2026-10-13-series-design.md` §6 (Engine). Stage 2b (series releases + episode playback UI) and Stage 3 (per-episode downloads/seeding, next episode) follow separately.

## Global Constraints

- Erasable TypeScript only; `import type` for types; relative imports end in `.ts`.
- **Movies unchanged.** With no `fileIndex`, everything uses `videoIndex` (`pickVideoFile`), and every existing test keeps passing without edits, except where a task says otherwise.
- **Stage 2a scope:** streaming only. Background downloads, seeding and the Torrents page's per-torrent rows stay per torrent (their default file); Stage 3 makes them per file.
- The flaky real-WebTorrent tests (`tests/torrent/engine.test.ts` full-mode, `tests/playback/downloads.integration.test.ts`) can time out under full-suite load. If only those fail, re-run them alone.
- `npm run typecheck` and `npx vitest run` pass at the end of every task.

## Review Focus

1. **A piece shared by two adjacent files** (the end of episode 1 and the start of episode 2 in one piece) must not be evicted while either file's window or reader needs it. Test: Task 1 `a piece shared by two files stays while either needs it`.
2. **Switching a session to the next file** must let the previous file's pieces go (not pin them forever). Test: Task 1 `clearing the last owner of a file releases its pieces`.
3. **Two sessions on two files of one torrent** must each get their own probe and keyframes, never the other episode's. Test: Task 4 `two sessions on two files of one torrent probe and index separately`.
4. **An invalid or non-video `fileIndex`** must fail the start cleanly (404) and release the session's claim on the torrent. Test: Task 4 `a fileIndex that is not a video file fails the start and releases the torrent`.
5. **Full mode on a pack:** asking for another file must select only that file. The rest of the pack must not start downloading. Test: Task 2 `full mode: ensureFile selects just that file`.

---

### Task 1: Torrent-wide rolling controller

**Files:**
- Modify: `src/torrent/rolling.ts`
- Test: `tests/torrent/rolling.test.ts` (new describe block; the existing tests stay untouched)

**Interfaces:**
- Produces:
  - `interface FileSpan { offset: number; length: number }`
  - `RollingOptions.files?: FileSpan[]`, `RollingOptions.defaultFile?: number`
  - `setWindow(positionSec, durationSec, owner = 'default', file = defaultFile)`
  - `openReader(start, end, file = defaultFile)`
  - `windowInfo(owner?)` (uses the owner's file's duration)

- [ ] **Step 1: Write the failing tests.** Append to `tests/torrent/rolling.test.ts`:

```ts
describe('RollingController over several files (season packs)', () => {
  // Two 50-piece files back to back: file 0 = pieces 0..49, file 1 = pieces 50..99.
  const files = [{ offset: 0, length: 50 * PL }, { offset: 50 * PL, length: 50 * PL }]
  function mk2() {
    const f = fake()
    const c = new RollingController(f.t, f.store, { fileOffset: 0, fileLength: 50 * PL, files, defaultFile: 0, readAheadSec: 5, keepBehindSec: 3, headTailPieces: 2 })
    return { ...f, c }
  }

  it('initially pins only the default file\'s head and tail', () => {
    const { t } = mk2()
    expect(sorted(t.selected)).toEqual([0, 1, 48, 49])
  })

  it('a window on another file pins that file\'s head/tail and selects its window', () => {
    const { t, c } = mk2()
    c.setWindow(10, 50, 'b', 1) // 50 s over 50 pieces → one piece per second; file 1 starts at piece 50
    expect(sorted(t.selected)).toEqual([0, 1, 48, 49, 50, 51, ...range(60, 65), 98, 99])
    expect(c.windowInfo('b')).toEqual({ fromSec: 7, playheadSec: 10, toSec: 15, durationSec: 50 })
  })

  it('two owners on two files keep both windows; clearing the last owner of a file releases its pieces', async () => {
    const { t, c, store, gain } = mk2()
    c.setWindow(10, 50, 'a', 0)
    c.setWindow(10, 50, 'b', 1)
    for (const i of [10, 11, 60, 61]) gain(i)
    await tick()
    expect(sorted(store.held)).toEqual([10, 11, 60, 61])
    c.clearWindow('b')
    await tick()
    expect(sorted(store.held)).toEqual([10, 11])
    expect(sorted(t.selected).filter((i) => i >= 50)).toEqual([])
  })

  it('readers on a file read that file\'s pieces', () => {
    const { t, c } = mk2()
    c.setWindow(0, 50, 'x', 1) // gives file 1 a duration (bitrate) for the reader's read-ahead
    c.clearWindow('x')
    const r = c.openReader(5 * PL, 9 * PL, 1)
    expect(sorted(t.selected).filter((i) => i >= 50 && i < 98)).toEqual([50, 51, ...range(55, 59)])
    r.close()
  })

  it('a piece shared by two files stays while either needs it', async () => {
    // File 0 ends mid-piece 49; file 1 starts in that same piece.
    const f = fake()
    const shared = [{ offset: 0, length: 49 * PL + 50 }, { offset: 49 * PL + 50, length: 51 * PL - 50 }]
    const c = new RollingController(f.t, f.store, { fileOffset: 0, fileLength: shared[0].length, files: shared, defaultFile: 0, readAheadSec: 5, keepBehindSec: 3, headTailPieces: 1 })
    c.setWindow(0, 50, 'b', 1) // file 1's head piece is 49, also file 0's tail
    f.gain(49)
    await tick()
    c.clearWindow('b')
    await tick()
    expect(f.store.held.has(49)).toBe(true) // still file 0's pinned tail
  })
})
```

Run: `npx vitest run tests/torrent/rolling.test.ts`. Expected: the new tests FAIL (TypeScript accepts the extra args only after Step 2; the runtime sees no file awareness).

- [ ] **Step 2: Implement** in `src/torrent/rolling.ts`:

1. Add the span type and options:

```ts
export interface FileSpan {
  offset: number
  length: number
}
```

and to `RollingOptions`, after `fileLength`:

```ts
  /** Every file of the torrent (season packs): any of them can be played. Default: just the default file. */
  files?: FileSpan[]
  /** Index into `files` of the default file (setWindow/openReader without a file use it). */
  defaultFile?: number
```

2. Replace the private state and constructor. Remove the `private readonly duration = 0` usage and the single-file `positions` map:

```ts
interface ReaderState {
  file: number
  cursor: number
  end: number
}

export class RollingController {
  private readonly t: RollingTorrent
  private readonly store: RollingStore
  private readonly o: RollingOptions
  private readonly spans: FileSpan[]
  private readonly defaultFile: number
  private readonly first: number
  private readonly last: number
  private selected: Uint8Array
  private kept: Uint8Array
  /** Playhead per owner (a playback session) and the file it plays; insertion order = recency. */
  private readonly positions = new Map<string, { file: number; sec: number }>()
  /** Duration (s) per file, as reported by its viewers. */
  private readonly durations = new Map<number, number>()
  private readonly readers = new Set<ReaderState>()
  private sweepQueued = false
  private destroyed = false
  private readonly onVerified = () => this.queueSweep()

  constructor(t: RollingTorrent, store: RollingStore, opts: RollingOptions) {
    this.t = t
    this.store = store
    this.o = opts
    this.spans = opts.files ?? [{ offset: opts.fileOffset, length: opts.fileLength }]
    this.defaultFile = opts.files ? (opts.defaultFile ?? 0) : 0
    const pieces = this.spans.filter((s) => s.length > 0).map((s) => this.pieceSpan(s))
    this.first = Math.min(...pieces.map((p) => p[0]))
    this.last = Math.max(...pieces.map((p) => p[1]))
    this.selected = new Uint8Array(this.last - this.first + 1)
    this.kept = new Uint8Array(this.last - this.first + 1)
    t.on('verified', this.onVerified)
    this.apply()
  }
```

3. Public methods (replace `setWindow`, `clearWindow` is unchanged, `openReader`, `windowInfo`):

```ts
  /** Moves `owner`'s playhead window on `file` (each viewer of a shared torrent has its own). */
  setWindow(positionSec: number, durationSec: number, owner: string = DEFAULT_OWNER, file: number = this.defaultFile): void {
    if (this.destroyed || !this.spans[file]) return
    this.positions.delete(owner) // re-insert: the most recently moved window is last
    this.positions.set(owner, { file, sec: positionSec })
    if (durationSec > 0) this.durations.set(file, durationSec)
    this.apply()
  }

  /** Registers a byte-range read [start, end] of `file`; its read-ahead follows `advance()`. */
  openReader(start: number, end: number, file: number = this.defaultFile): Reader {
    const r: ReaderState = { file, cursor: start, end }
    this.readers.add(r)
    this.apply()
    return {
      advance: (bytes) => {
        const before = this.pieceOf(r.file, r.cursor)
        r.cursor += bytes
        if (this.pieceOf(r.file, r.cursor) !== before) this.apply()
      },
      close: () => {
        if (this.readers.delete(r)) this.apply()
      },
    }
  }

  /** `owner`'s window in seconds (on its file); without an owner, the most recently moved one. */
  windowInfo(owner?: string): WindowInfo | null {
    const pos = owner === undefined ? [...this.positions.values()].at(-1) : this.positions.get(owner)
    const duration = pos ? (this.durations.get(pos.file) ?? 0) : 0
    if (!pos || !(duration > 0)) return null
    const p = Math.min(duration, Math.max(0, pos.sec))
    return {
      fromSec: Math.max(0, p - this.o.keepBehindSec),
      playheadSec: p,
      toSec: Math.min(duration, p + this.o.readAheadSec),
      durationSec: duration,
    }
  }
```

4. Helpers (replace `pieceOf` and `readerAheadPieces`):

```ts
  private pieceSpan(s: FileSpan): [number, number] {
    return [Math.floor(s.offset / this.t.pieceLength), Math.floor((s.offset + Math.max(0, s.length - 1)) / this.t.pieceLength)]
  }

  private pieceOf(file: number, fileByte: number): number {
    return Math.floor((this.spans[file].offset + fileByte) / this.t.pieceLength)
  }

  private readerAheadPieces(file: number): number {
    const duration = this.durations.get(file) ?? 0
    if (!(duration > 0)) return UNKNOWN_BITRATE_AHEAD_PIECES
    const bps = this.spans[file].length / duration
    return Math.max(2, Math.ceil((this.o.readAheadSec * bps) / this.t.pieceLength))
  }
```

5. In `apply()`, replace everything from `const h = …` up to and including the reader loop with:

```ts
    const h = Math.max(1, this.o.headTailPieces)
    // Files in use: the default one (always pinned, as before) and every file a window or reader is on.
    const active = new Set<number>([this.defaultFile])
    for (const p of this.positions.values()) active.add(p.file)
    for (const r of this.readers) active.add(r.file)
    for (const file of active) {
      const span = this.spans[file]
      if (!span || span.length <= 0) continue
      const [a, b] = this.pieceSpan(span)
      mark(want, a, a + h - 1)
      mark(want, b - h + 1, b)
    }
    for (const { file, sec } of this.positions.values()) {
      const span = this.spans[file]
      const w = windowPieces({
        positionSec: sec,
        durationSec: this.durations.get(file) ?? 0,
        fileOffset: span.offset,
        fileLength: span.length,
        pieceLength: this.t.pieceLength,
        readAheadSec: this.o.readAheadSec,
        keepBehindSec: this.o.keepBehindSec,
      })
      mark(want, w.fetchFrom, w.fetchTo)
      mark(keep, w.keepFrom, w.keepTo)
    }
    for (const r of this.readers) {
      if (r.cursor > r.end) continue
      const from = this.pieceOf(r.file, r.cursor)
      mark(want, from, Math.min(this.pieceOf(r.file, r.end), from + this.readerAheadPieces(r.file) - 1))
    }
```

(`mark` already clamps to `[first, last]`. `runs()` and `sweep()` stay as they are: they already cover `[first, last]`, which is now the whole torrent when `files` is given.)

- [ ] **Step 3: Verify.** Run `npx vitest run tests/torrent && npm run typecheck`. Expected: PASS. All existing rolling tests are unchanged and green: single-file construction behaves as before.

- [ ] **Step 4: Commit**

```bash
git add src/torrent/rolling.ts tests/torrent/rolling.test.ts
git commit -m "feat(torrent): torrent-wide rolling controller — per-owner file, per-file durations and readers"
```

---

### Task 2: OpenedTorrent serves any file

**Files:**
- Modify: `src/torrent/engine.ts`, `tests/helpers/manager.ts` (fake torrent gets the new members)
- Test: `tests/torrent/multifile.test.ts`

**Interfaces:**
- Consumes: Task 1 (`files`, `defaultFile`, `setWindow(…, file)`, `openReader(…, file)`)
- Produces (on `OpenedTorrent`):
  - `file(index: number): StreamableFile` (throws `Error('No such file in torrent')` when out of range)
  - `ensureFile(index: number): void` (full mode: select the file plus head/tail at high priority; rolling: no-op)
  - `fileStats(index): { length: number; progress: number; pieceMap: number[] }`
  - `setWindow(positionSec, durationSec, owner?, fileIndex?)`
  - exported `isVideoFile(name: string): boolean`

- [ ] **Step 1: Write the failing test** — `tests/torrent/multifile.test.ts`:

```ts
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Readable } from 'node:stream'
import WebTorrent from 'webtorrent'
import type { WTTorrent } from 'webtorrent'
import { TorrentEngine, isVideoFile } from '../../src/torrent/engine.ts'

const PIECE = 256 * 1024
const collect = async (s: Readable) => Buffer.concat(await s.toArray())
const opts = { dht: false, lsd: false, natUpnp: false, natPmp: false, webSeeds: false }

describe('one torrent, several files (season pack)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-multi-'))
  const src = path.join(root, 'src', 'Show.S01')
  // Odd sizes so files share boundary pieces; ep3 is the largest (the default video file).
  const eps = [crypto.randomBytes(6 * PIECE + 123), crypto.randomBytes(5 * PIECE + 7), crypto.randomBytes(8 * PIECE + 99)]
  let seeder: WebTorrent
  let seeded: WTTorrent
  let engine: TorrentEngine

  beforeAll(async () => {
    fs.mkdirSync(src, { recursive: true })
    eps.forEach((b, i) => fs.writeFileSync(path.join(src, `Show.S01E0${i + 1}.mkv`), b))
    seeder = new WebTorrent(opts)
    seeded = await new Promise<WTTorrent>((resolve) => seeder.seed(src, { private: true, announce: [], pieceLength: PIECE } as Parameters<WebTorrent['seed']>[1], resolve))
    engine = new TorrentEngine({ dir: path.join(root, 'data'), spillDir: path.join(root, 'spill'), client: new WebTorrent(opts), headTailBytes: PIECE })
  })
  afterAll(async () => {
    await engine.destroy()
    await new Promise<void>((r) => seeder.destroy(() => r()))
  })
  const seederAddr = async () => {
    for (let i = 0; i < 50; i++) {
      const a = seeder.address()
      if (a?.port) return `127.0.0.1:${a.port}`
      await new Promise((r) => setTimeout(r, 50))
    }
    throw new Error('seeder not listening')
  }
  const indexOf = (t: { files: { name: string }[] }, name: string) => t.files.findIndex((f) => f.name === name)

  it('isVideoFile', () => {
    expect(isVideoFile('a.mkv')).toBe(true)
    expect(isVideoFile('a.srt')).toBe(false)
  })

  it('rolling: two viewers read two different files of one torrent at the same time', async () => {
    const t = await engine.open(seeded.torrentFile, 'roll', { mode: 'rolling', readAheadSec: 4, keepBehindSec: 2 })
    t.addPeer(await seederAddr())
    const e1 = indexOf(t, 'Show.S01E01.mkv')
    const e2 = indexOf(t, 'Show.S01E02.mkv')
    expect(t.videoIndex).toBe(indexOf(t, 'Show.S01E03.mkv'))
    t.setWindow(0, 60, 'a', e1)
    t.setWindow(0, 50, 'b', e2)
    const [a, b] = await Promise.all([
      collect(t.file(e1).createReadStream({ start: 0, end: eps[0].length - 1 })),
      collect(t.file(e2).createReadStream({ start: 0, end: eps[1].length - 1 })),
    ])
    expect(a.equals(eps[0])).toBe(true)
    expect(b.equals(eps[1])).toBe(true)
    expect(t.file(e2).length).toBe(eps[1].length)
    expect(() => t.file(99)).toThrow(/No such file/)
    await engine.close('roll')
  }, 30_000)

  it('full mode: ensureFile selects just that file, the rest of the pack stays untouched', async () => {
    const e1 = 0
    const t = await engine.open(seeded.torrentFile, 'full', { mode: 'full', fileIndex: e1 })
    t.addPeer(await seederAddr())
    const i1 = indexOf(t, 'Show.S01E01.mkv')
    const i2 = indexOf(t, 'Show.S01E02.mkv')
    const i3 = indexOf(t, 'Show.S01E03.mkv')
    t.ensureFile(i2)
    for (let k = 0; k < 400 && (t.fileStats(i1).progress < 1 || t.fileStats(i2).progress < 1); k++) await new Promise((r) => setTimeout(r, 50))
    expect(t.fileStats(i1).progress).toBe(1)
    expect(t.fileStats(i2).progress).toBe(1)
    // E03 only shares boundary pieces with its neighbours: far from complete.
    expect(t.fileStats(i3).progress).toBeLessThan(0.5)
    expect(t.fileStats(i2).pieceMap.length).toBeGreaterThan(0)
    await engine.close('full')
  }, 30_000)
})
```

(`fileIndex: 0` in full mode means the first file in torrent order. The test looks the files up by name, because WebTorrent sorts them by path.)

Run: `npx vitest run tests/torrent/multifile.test.ts`. Expected: FAIL (`isVideoFile` is not exported, `t.file` is not a function).

- [ ] **Step 2: Implement** in `src/torrent/engine.ts`:

1. Export the video check next to `VIDEO_EXT`:

```ts
export function isVideoFile(name: string): boolean {
  return VIDEO_EXT.test(name)
}
```

2. Add to `OpenedTorrent` (after `video`):

```ts
  /** Any file of the torrent (season packs); `video` is file(videoIndex). Throws for a bad index. */
  file(index: number): StreamableFile
  /** Full mode: download this file too (plus its head/tail first). Rolling mode: no-op — windows drive it. */
  ensureFile(index: number): void
  /** Size, download progress and piece map of one file. */
  fileStats(index: number): { length: number; progress: number; pieceMap: number[] }
```

and change `setWindow`'s signature (and its doc line) to:

```ts
  setWindow(positionSec: number, durationSec: number, owner?: string, fileIndex?: number): void
```

3. In `prepare()`:

```ts
    const spans = t.files.map((f) => ({ offset: f.offset, length: f.length }))
    const pieceSpan = (f: { offset: number; length: number }): [number, number] => [Math.floor(f.offset / pl), Math.floor((f.offset + Math.max(0, f.length - 1)) / pl)]
    const fileAt = (index: number) => {
      const f = Number.isInteger(index) ? t.files[index] : undefined
      if (!f) throw new Error('No such file in torrent')
      return f
    }
```

(Place these after `const pl = t.pieceLength`.) Pass `files: spans, defaultFile: videoIndex` into the `RollingController` options. In the returned object:
- `video.createReadStream` becomes `(range) => (rolling ? rollingStream(t, video, rolling, range, videoIndex) : video.createReadStream(range))`;
- `setWindow` becomes `(positionSec, durationSec, owner, fileIndex) => rolling?.setWindow(positionSec, durationSec, owner, fileIndex)`;
- add:

```ts
      file: (index) => {
        const f = fileAt(index)
        return { name: f.name, length: f.length, createReadStream: (range) => (rolling ? rollingStream(t, f, rolling, range, index) : f.createReadStream(range)) }
      },
      ensureFile: (index) => {
        if (rolling) return
        const f = fileAt(index)
        f.select(0)
        const [a, b] = pieceSpan(f)
        t.select(a, Math.min(b, a + n - 1), 1)
        t.select(Math.max(a, b - n + 1), b, 1)
      },
      fileStats: (index) => {
        const f = fileAt(index)
        const [a, b] = pieceSpan(f)
        return { length: f.length, progress: f.progress, pieceMap: computePieceMap((i) => t.bitfield.get(i), a, b) }
      },
```

4. `rollingStream(t, video, rolling, range)` gains a last parameter `fileIndex: number` and calls `rolling.openReader(range.start, end, fileIndex)`.

5. `tests/helpers/manager.ts` → `fakeTorrent` gets:

```ts
    file: (i: number) => {
      const f = files[i]
      if (!f) throw new Error('No such file in torrent')
      return { name: f.name, length: f.length, createReadStream: () => Readable.from([Buffer.alloc(1)]) }
    },
    ensureFile: vi.fn(),
    fileStats: (i: number) => ({ length: files[i]?.length ?? 0, progress: counters.progress, pieceMap: new Array(100).fill(0.5) }),
```

Here `files` is a `const files = [...]` declared above the returned object, using the existing two entries, and the object's `files:` property points at it.

- [ ] **Step 3: Verify.** Run `npx vitest run tests/torrent tests/playback && npm run typecheck`. Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src/torrent/engine.ts tests/torrent/multifile.test.ts tests/helpers/manager.ts
git commit -m "feat(torrent): an opened torrent serves any of its files (file, ensureFile, fileStats, per-file windows)"
```

---

### Task 3: External subtitles for the played file

**Files:**
- Create: `src/playback/subtitleFiles.ts`
- Modify: `src/playback/manager.ts` (`externalSubtitleTracks`)
- Test: `tests/playback/subtitleFiles.test.ts`

**Interfaces:**
- Produces: `subtitlesForFile(files: { name: string; path: string }[], subtitleIndexes: number[], videoIndex: number): number[]`. For a movie (one video file in the torrent) it returns every subtitle. In a pack it returns the subtitles whose name shares the video's base name or its SxxEyy, or that sit in the video's own folder when that folder holds just that one video.

- [ ] **Step 1: Failing test** — `tests/playback/subtitleFiles.test.ts`:

```ts
import { it, expect } from 'vitest'
import { subtitlesForFile } from '../../src/playback/subtitleFiles.ts'

const f = (path: string) => ({ name: path.split('/').pop()!, path })

it('a movie keeps all its subtitles', () => {
  const files = [f('M/movie.mkv'), f('M/movie.hun.srt'), f('M/Subs/eng.srt')]
  expect(subtitlesForFile(files, [1, 2], 0)).toEqual([1, 2])
})

it('a pack offers only the played episode\'s subtitles', () => {
  const files = [
    f('Show.S01/Show.S01E01.mkv'), f('Show.S01/Show.S01E02.mkv'),
    f('Show.S01/Show.S01E01.hun.srt'), f('Show.S01/Show.S01E02.hun.srt'), f('Show.S01/Subs/show.s01.e02.eng.srt'),
    f('Show.S01/Show.S01E01.mkv.srt'),
  ]
  expect(subtitlesForFile(files, [2, 3, 4, 5], 1)).toEqual([3, 4])
  expect(subtitlesForFile(files, [2, 3, 4, 5], 0)).toEqual([2, 5])
})

it('a folder per episode: subtitles in the video\'s own folder belong to it', () => {
  const files = [f('S/E1/video.mkv'), f('S/E1/hun.srt'), f('S/E2/video.mkv'), f('S/E2/hun.srt')]
  expect(subtitlesForFile(files, [1, 3], 2)).toEqual([3])
})
```

Run: `npx vitest run tests/playback/subtitleFiles.test.ts`. Expected: FAIL.

- [ ] **Step 2: Implement** `src/playback/subtitleFiles.ts`:

```ts
import { isVideoFile } from '../torrent/engine.ts'

const EPISODE = /s(\d{1,2})[ ._-]?e(\d{1,3})|(\d{1,2})x(\d{2})/i

function episodeKey(s: string): string | null {
  const m = EPISODE.exec(s)
  if (!m) return null
  return `${Number(m[1] ?? m[3])}x${Number(m[2] ?? m[4])}`
}

const dirOf = (p: string) => p.slice(0, p.lastIndexOf('/') + 1)
const stem = (name: string) => name.replace(/\.[^.]+$/, '').toLowerCase()

/**
 * External subtitle files that belong to the played video. A movie torrent (one video) keeps all
 * of them; in a pack, a subtitle belongs to an episode when it carries the video's base name or
 * its SxxEyy, or sits in a folder holding only that video.
 */
export function subtitlesForFile(files: { name: string; path: string }[], subtitleIndexes: number[], videoIndex: number): number[] {
  const videos = files.filter((f) => isVideoFile(f.name) && !/sample/i.test(f.path))
  if (videos.length <= 1) return subtitleIndexes
  const video = files[videoIndex]
  const base = stem(video.name)
  const ep = episodeKey(video.path)
  const dir = dirOf(video.path)
  const aloneInDir = videos.filter((v) => dirOf(v.path) === dir).length === 1
  return subtitleIndexes.filter((i) => {
    const s = files[i]
    const sName = s.name.toLowerCase()
    if (sName.startsWith(base)) return true
    const sEp = episodeKey(s.path)
    if (sEp) return sEp === ep
    return aloneInDir && dirOf(s.path) === dir
  })
}
```

- [ ] **Step 3: Use it** — in `src/playback/manager.ts`, `externalSubtitleTracks(t: OpenedTorrent)` becomes `externalSubtitleTracks(t: OpenedTorrent, fileIndex: number)`:

```ts
function externalSubtitleTracks(t: OpenedTorrent, fileIndex: number): SubtitleTrack[] {
  const mine = new Set(subtitlesForFile(t.files, t.subtitles.map((s) => s.index), fileIndex))
  return t.subtitles
    .filter((s) => mine.has(s.index) && /\.(srt|vtt)$/i.test(s.name))
    .map((s) => ({ /* unchanged mapping */ }))
}
```

The caller in `prepare()` passes `session.fileIndex`. That field arrives in Task 4; until then, pass `entry.torrent.videoIndex`. Add the import.

- [ ] **Step 4: Verify** — Run: `npx vitest run tests/playback && npm run typecheck`. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/playback/subtitleFiles.ts src/playback/manager.ts tests/playback/subtitleFiles.test.ts
git commit -m "feat(playback): offer only the played file's external subtitles (season packs)"
```

---

### Task 4: Sessions play a chosen file

**Files:**
- Modify: `src/playback/torrentPool.ts`, `src/playback/manager.ts`, `src/playback/status.ts`, `src/api/sessions.ts`
- Test: `tests/playback/manager.multifile.test.ts`

**Interfaces:**
- Consumes: Task 2 (`file`, `ensureFile`, `fileStats`, `setWindow(…, fileIndex)`, `isVideoFile`), Task 3
- Produces:
  - `StartRequest.fileIndex?: number`; `SessionInfo.fileIndex: number`
  - `LiveSession.fileIndex: number`; `ActiveSession.fileIndex: number`
  - `PoolEntry.files: Map<number, FileCache>` replacing `info` / `keyframes` / `keyframesRead`
  - exported `FileCache { info: Promise<MediaInfo> | null; keyframes: number[] | null | undefined; keyframesRead: Promise<number[] | null | undefined> | null }` and `fileCache(entry, index): FileCache`
  - `ManagerDeps.readKeyframes?: (file: StreamableFile, info: MediaInfo) => Promise<number[] | null>`
  - `POST /api/sessions` accepts `fileIndex` (integer ≥ 0)

- [ ] **Step 1: Failing tests** — `tests/playback/manager.multifile.test.ts`:

```ts
import { describe, it, expect } from 'vitest'
import { setup } from '../helpers/manager.ts'
import { NotFoundError } from '../../src/errors.ts'

/** The helper's fake torrent, given a second video file (a two-episode pack). */
function twoEpisodes(h: ReturnType<typeof setup>) {
  const open = h.engine.open.getMockImplementation()!
  h.engine.open.mockImplementation(async (buf, key, opts) => {
    const t = await open(buf, key, opts)
    if (t.files.length === 2) t.files.push({ name: 'Show.S01E02.mkv', path: 'S/Show.S01E02.mkv', length: 200 })
    return t
  })
}

describe('sessions on a chosen file', () => {
  it('without fileIndex a session plays the default video file (movies unchanged)', async () => {
    const h = setup()
    const s = await h.mgr.start({ tmdbId: 603, torrentId: '42' })
    expect(s.fileIndex).toBe(0)
    expect(h.mgr.file(s.sessionId).name).toBe('movie.mkv')
  })

  it('two sessions on two files of one torrent probe and index separately and window their own file', async () => {
    const h = setup()
    twoEpisodes(h)
    const a = await h.mgr.start({ tmdbId: 1, torrentId: '42', clientId: 'tv' })
    const b = await h.mgr.start({ tmdbId: 1, torrentId: '42', clientId: 'web', fileIndex: 2 })
    expect(h.mgr.file(b.sessionId).name).toBe('Show.S01E02.mkv')
    expect(h.mgr.file(a.sessionId).name).toBe('movie.mkv')
    expect(h.probe).toHaveBeenCalledTimes(2) // one probe per file, not one per torrent
    expect(h.readKeyframes.mock.calls.map((c) => (c[0] as { name: string }).name).sort()).toEqual(['Show.S01E02.mkv', 'movie.mkv'])
    const t = h.opened.get('42')!
    expect(t.setWindow).toHaveBeenCalledWith(expect.any(Number), expect.any(Number), b.sessionId, 2)
    expect(t.ensureFile).toHaveBeenCalledWith(2)
    // A third session on file 2 reuses its probe.
    await h.mgr.start({ tmdbId: 1, torrentId: '42', clientId: 'phone', fileIndex: 2 })
    expect(h.probe).toHaveBeenCalledTimes(2)
  })

  it('a fileIndex that is not a video file fails the start and releases the torrent', async () => {
    const h = setup()
    await expect(h.mgr.start({ tmdbId: 1, torrentId: '42', fileIndex: 1 })).rejects.toBeInstanceOf(NotFoundError) // the .srt
    await expect(h.mgr.start({ tmdbId: 1, torrentId: '42', fileIndex: 9 })).rejects.toBeInstanceOf(NotFoundError)
    expect(h.engine.close).toHaveBeenCalledWith('42')
  })
})
```

Run: `npx vitest run tests/playback/manager.multifile.test.ts`. Expected: FAIL.

- [ ] **Step 2: Pool caches per file** — `src/playback/torrentPool.ts`:
- replace the three cache fields of `PoolEntry` with `files: Map<number, FileCache>`;
- in `open()` initialise with `files: new Map()`;
- add:

```ts
/** Probe + keyframe index of one file of an open torrent (shared by its sessions). */
export interface FileCache {
  info: Promise<MediaInfo> | null
  /** undefined = not read yet; null = no usable index. */
  keyframes: number[] | null | undefined
  keyframesRead: Promise<number[] | null | undefined> | null
}

export function fileCache(entry: PoolEntry, index: number): FileCache {
  let c = entry.files.get(index)
  if (!c) {
    c = { info: null, keyframes: undefined, keyframesRead: null }
    entry.files.set(index, c)
  }
  return c
}
```

Update the `reopen()` doc comment: "Keeps the probe/index caches — same files."

- [ ] **Step 3: Manager** — `src/playback/manager.ts`:
- `StartRequest`: add `/** The torrent file to play (season packs); default: the torrent's video file. */ fileIndex?: number`.
- `SessionInfo`: add `fileIndex: number`.
- `ManagerDeps.readKeyframes?: (file: StreamableFile, info: MediaInfo) => Promise<number[] | null>`, the private field gets the same type, and the default becomes `(f, info) => readFileKeyframes(f, info.container)`.
- In `startInner`, inside the existing `try` right after `entry = await …acquire(…)`:

```ts
      fileIndex = this.sessionFile(entry, req.fileIndex)
```

  with `let fileIndex: number` declared next to `entry`. Add `fileIndex` to the `session` object literal.
- New private method:

```ts
  /** The file a start asked for (default: the torrent's video file); must be a video file of it. */
  private sessionFile(entry: PoolEntry, requested: number | undefined): number {
    const t = entry.torrent
    if (requested === undefined || requested === t.videoIndex) return t.videoIndex
    const f = t.files[requested]
    if (!f || !isVideoFile(f.name)) throw new NotFoundError(`No video file #${requested} in this release`)
    t.ensureFile(requested)
    return requested
  }
```

- `prepare()` uses the session's file everywhere:

```ts
    const { id, entry, fileIndex } = session
    const file = entry.torrent.file(fileIndex)
    const media = await this.mediaInfo(entry, fileIndex, `${this.deps.internalBaseUrl}/internal/file/${id}`)
    session.subtitles = [...media.subtitles, ...externalSubtitleTracks(entry.torrent, fileIndex)]
    // …
    const keyframes = req.forceTranscode === true ? fileCache(entry, fileIndex).keyframes : await this.keyframesFor(entry, fileIndex, media)
    // …
    entry.torrent.setWindow(startAt, media.duration, id, fileIndex)
    // …
    this.deps.cache.touch(req.torrentId, entry.torrent.dir, 0, { name: releaseName, tmdbId: req.tmdbId, sizeBytes: file.length })
    // … in the returned SessionInfo:
      fileIndex,
    // … and mediaSummary({ …, videoBytes: file.length, … })
```

- `mediaInfo(entry, fileIndex, input)` and `keyframesFor(entry, fileIndex, media)` read and write `fileCache(entry, fileIndex)` instead of `entry.info` / `entry.keyframes` / `entry.keyframesRead`. The logic is unchanged; `keyframesFor` calls `this.readKeyframes(entry.torrent.file(fileIndex), media)`.
- `file(sessionId)`: `const s = this.get(sessionId, false); return s.entry.torrent.file(s.fileIndex)`.
- `directFile(sessionId, rangeStart)`: `const video = s.entry.torrent.file(s.fileIndex)` (the rest is unchanged).
- Every other `entry.torrent.setWindow(pos, dur, s.id)` call (`reportProgress`, `noteDemand`, and any restart path; `grep -n "setWindow(" src/playback/manager.ts`) gets `s.fileIndex` as the fourth argument.
- Import `fileCache` from `./torrentPool.ts` and `isVideoFile` from `../torrent/engine.ts`.

- [ ] **Step 4: Session rows and API.**
- `src/playback/status.ts`: add `fileIndex: number` to `LiveSession` and `ActiveSession`, and `fileIndex: s.fileIndex,` to `sessionRows`.
- `src/api/sessions.ts`: in `startSchema.body.properties` add `fileIndex: { type: 'integer', minimum: 0 },`.

Any other code that constructs a `LiveSession`, or a test that builds one by hand, gets `fileIndex: 0`. `npm run typecheck` lists them.

- [ ] **Step 5: Verify.** Run `npx vitest run tests/playback tests/api tests/torrent && npm run typecheck`. Expected: PASS. The existing manager tests stay green: without `fileIndex`, every path uses `videoIndex`.

- [ ] **Step 6: Commit**

```bash
git add src/playback src/api/sessions.ts tests/playback/manager.multifile.test.ts tests/helpers/manager.ts
git commit -m "feat(playback): sessions play a chosen file; probe/keyframes cached per file"
```

---

## After Stage 2a

Stage 2b plan: nCore series search + `series_releases` / `series_files` (file lists from `.torrent`), version picker and default version, episode progress, `POST /api/sessions` with `episode` (the server resolves the `fileIndex`), Show page play and Player episode mode. Stage 3: next episode, "Continue watching" with episodes, per-episode downloads/seeding (`downloads` and `cache_entries` per file, Torrents page per-file rows).
