import { it, expect, describe, beforeEach } from 'vitest'
import { createAvPlayer, AvPlayError } from '../../web/src/player/avplay.ts'
import type { AvPlayApi, AvPlayListener, AvPlayStreamInfo } from '../../web/src/player/avplay.ts'

type State = 'NONE' | 'IDLE' | 'READY' | 'PLAYING' | 'PAUSED'

class WebApiError extends Error {
  constructor(name: string, message: string) {
    super(message)
    this.name = name
  }
}

/** Behaves like webapis.avplay: a global state machine with async prepare/seek callbacks. */
class FakeAvPlay implements AvPlayApi {
  state: State = 'NONE'
  calls: string[] = []
  time = 0 // ms, as AVPlay reports it
  /** Raw stream time at READY (before any seek) — 0 for players that hide the stream's start PTS. */
  readyTime = 0
  dur = 7_200_000
  prepareFails: string | null = null
  seekFails = false
  /** Seek callbacks are held until flushed, to model overlapping seeks. */
  holdSeeks = false
  pendingSeeks: Array<() => void> = []
  listener: AvPlayListener | null = null
  url: string | null = null
  silent: boolean | null = null
  trackInfo: AvPlayStreamInfo[] = [
    { index: 0, type: 'VIDEO', extra_info: '{"fourCC":"hvc1","Width":"3840"}' },
    { index: 1, type: 'AUDIO', extra_info: '{"language":"hun","channels":"6","fourCC":"ac-3"}' },
    { index: 2, type: 'AUDIO', extra_info: '{"language":"eng","channels":"6","fourCC":"ec-3"}' },
    { index: 3, type: 'TEXT', extra_info: '{"track_num":"0","track_lang":"hun","subtitle_type":"0","fourCC":"subrip"}' },
    { index: 4, type: 'TEXT', extra_info: 'not json' },
  ]
  selected: Array<[string, number]> = []

  private need(...ok: State[]) {
    if (!ok.includes(this.state)) throw new WebApiError('InvalidStateError', `Invalid state ${this.state}`)
  }
  open(url: string) {
    this.calls.push('open')
    this.need('NONE', 'IDLE')
    this.url = url
    this.state = 'IDLE'
  }
  close() { this.calls.push('close'); this.state = 'NONE' }
  stop() { this.calls.push('stop'); if (this.state !== 'NONE') this.state = 'IDLE' }
  prepareAsync(ok?: () => void, err?: (e: unknown) => void) {
    this.calls.push('prepareAsync')
    this.need('IDLE', 'READY')
    queueMicrotask(() => {
      if (this.state === 'NONE') return
      if (this.prepareFails) { err?.(new WebApiError('PLAYER_ERROR_NOT_SUPPORTED_FILE', this.prepareFails)); return }
      this.state = 'READY'
      this.time = this.readyTime
      ok?.()
    })
  }
  play() { this.calls.push('play'); this.need('READY', 'PAUSED', 'PLAYING'); this.state = 'PLAYING' }
  pause() { this.calls.push('pause'); this.need('PLAYING', 'PAUSED'); this.state = 'PAUSED' }
  seekTo(ms: number, ok?: () => void, err?: (e: unknown) => void) {
    this.calls.push(`seekTo:${ms}`)
    this.need('IDLE', 'READY', 'PLAYING', 'PAUSED')
    const done = () => {
      if (this.seekFails) { err?.(new WebApiError('InvalidValuesError', 'bad seek')); return }
      this.time = ms
      ok?.()
    }
    if (this.holdSeeks) this.pendingSeeks.push(done)
    else queueMicrotask(done)
  }
  getCurrentTime() { return this.time }
  getDuration() { return this.dur }
  getState() { return this.state }
  getTotalTrackInfo() { this.need('READY', 'PLAYING', 'PAUSED'); return this.trackInfo }
  setSelectTrack(type: string, index: number) { this.need('PLAYING', 'PAUSED'); this.selected.push([type, index]) }
  setSilentSubtitle(on: boolean) { this.silent = on }
  setListener(l: AvPlayListener) { this.listener = l }
  setDisplayRect(x: number, y: number, w: number, h: number) { this.calls.push(`rect:${x},${y},${w},${h}`) }
  setDisplayMethod(m: string) { this.calls.push(`method:${m}`) }
  setStreamingProperty(k: string, v: string) { this.calls.push(`prop:${k}=${v}`); this.need('IDLE') }
  setTimeoutForBuffering(sec: number) { this.calls.push(`bufTimeout:${sec}`) }
  setBufferingParam(option: string, _unit: string, amount: number) { this.calls.push(`bufParam:${option}=${amount}`); this.need('IDLE') }
  suspend() { this.calls.push('suspend') }
  restore() { this.calls.push('restore') }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

let av: FakeAvPlay
beforeEach(() => { av = new FakeAvPlay() })

describe('open', () => {
  it('open → listener → full-screen rect → 4K mode → prepareAsync → play', async () => {
    const p = createAvPlayer(null, av)
    await p.open('http://mac:8080/stream/s/file')
    expect(av.url).toBe('http://mac:8080/stream/s/file')
    expect(av.calls).toEqual([
      'open', 'rect:0,0,1920,1080', 'method:PLAYER_DISPLAY_MODE_LETTER_BOX', 'prop:SET_MODE_4K=TRUE',
      'bufTimeout:30', 'bufParam:PLAYER_BUFFER_FOR_PLAY=5', 'bufParam:PLAYER_BUFFER_FOR_RESUME=10', 'prepareAsync', 'play',
    ])
    expect(av.listener).not.toBeNull()
    expect(av.state).toBe('PLAYING')
    expect(p.paused()).toBe(false)
    expect(p.duration()).toBe(7200)
  })

  it('seeks to the start position (ms) before playing', async () => {
    const p = createAvPlayer(null, av)
    await p.open('u', { startAt: 1303.5 })
    expect(av.calls.slice(-2)).toEqual(['seekTo:1303500', 'play'])
    expect(p.currentTime()).toBeCloseTo(1303.5)
  })

  it('a prepare failure rejects with a readable AvPlayError', async () => {
    av.prepareFails = 'Unsupported container'
    const p = createAvPlayer(null, av)
    const err = await p.open('u').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AvPlayError)
    expect((err as Error).message).toMatch(/prepare/i)
    expect((err as Error).message).toMatch(/Unsupported container/)
  })

  it('a synchronous throw from open() is wrapped too', async () => {
    av.state = 'PLAYING' // e.g. a stale instance nobody closed — open() throws InvalidStateError
    av.open = () => { throw new WebApiError('InvalidStateError', 'Invalid state PLAYING') }
    const err = await createAvPlayer(null, av).open('u').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AvPlayError)
    expect((err as Error).message).toMatch(/Invalid state PLAYING/)
  })

  it('closes a previous stream before opening the next one', async () => {
    const p = createAvPlayer(null, av)
    await p.open('a')
    av.calls = []
    await p.open('b')
    expect(av.calls.slice(0, 3)).toEqual(['stop', 'close', 'open'])
    expect(av.url).toBe('b')
  })

  it('close() during prepare abandons the open (rejects, never plays)', async () => {
    const p = createAvPlayer(null, av)
    const opening = p.open('u')
    p.close()
    const err = await opening.catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AvPlayError)
    expect((err as AvPlayError).aborted).toBe(true)
    expect(av.calls).not.toContain('play')
  })

  it('a missing optional method (setStreamingProperty) is not fatal', async () => {
    ;(av as { setStreamingProperty?: unknown }).setStreamingProperty = undefined
    await expect(createAvPlayer(null, av).open('u')).resolves.toBeUndefined()
  })
})

describe('remux timestamp offset', () => {
  it('no correction when AVPlay hides the stream start PTS', async () => {
    const p = createAvPlayer(null, av)
    await p.open('hls', { startAt: 60, timeOffset: 2 })
    expect(p.timeCorrection()).toBe(0)
    expect(av.calls).toContain('seekTo:60000')
    av.time = 75_000
    expect(p.currentTime()).toBe(75)
  })

  it('subtracts the offset when AVPlay reports raw PTS (start PTS visible at READY), and adds it to seeks', async () => {
    av.readyTime = 2000
    const p = createAvPlayer(null, av)
    await p.open('hls', { startAt: 60, timeOffset: 2 })
    expect(p.timeCorrection()).toBe(2)
    expect(av.calls).toContain('seekTo:62000')
    av.time = 77_000
    expect(p.currentTime()).toBe(75)
    await p.seek(100)
    expect(av.calls).toContain('seekTo:102000')
  })

  it('detects raw PTS from the first play-time report when starting at 0', async () => {
    const p = createAvPlayer(null, av)
    await p.open('hls', { timeOffset: 2 })
    expect(p.timeCorrection()).toBe(0)
    av.time = 2100
    av.listener!.oncurrentplaytime!(2100)
    expect(p.timeCorrection()).toBe(2)
    expect(p.currentTime()).toBeCloseTo(0.1)
  })

  it('a first report near 0 keeps the correction at 0', async () => {
    const p = createAvPlayer(null, av)
    await p.open('hls', { timeOffset: 2 })
    av.listener!.oncurrentplaytime!(150)
    av.listener!.oncurrentplaytime!(2150)
    expect(p.timeCorrection()).toBe(0)
  })

  it('direct play (no offset) never corrects', async () => {
    av.readyTime = 5000
    const p = createAvPlayer(null, av)
    await p.open('file')
    expect(p.timeCorrection()).toBe(0)
  })
})

describe('transport', () => {
  it('play/pause follow the AVPlay state', async () => {
    const p = createAvPlayer(null, av)
    await p.open('u')
    p.pause()
    expect(av.state).toBe('PAUSED')
    expect(p.paused()).toBe(true)
    p.play()
    expect(av.state).toBe('PLAYING')
  })

  it('seek clamps at 0 and converts to ms', async () => {
    const p = createAvPlayer(null, av)
    await p.open('u')
    await p.seek(-5)
    expect(av.calls).toContain('seekTo:0')
  })

  it('overlapping seeks: only the latest target runs after the in-flight one; currentTime shows the target meanwhile', async () => {
    const p = createAvPlayer(null, av)
    await p.open('u')
    av.holdSeeks = true
    const a = p.seek(10)
    const b = p.seek(20)
    const c = p.seek(30)
    expect(p.currentTime()).toBe(30)
    expect(av.calls.filter((x) => x.startsWith('seekTo'))).toEqual(['seekTo:10000'])
    av.pendingSeeks.shift()!()
    await flush()
    expect(av.calls.filter((x) => x.startsWith('seekTo'))).toEqual(['seekTo:10000', 'seekTo:30000'])
    av.pendingSeeks.shift()!()
    await Promise.all([a, b, c])
    expect(p.currentTime()).toBe(30)
  })

  it('a failed seek rejects with AvPlayError', async () => {
    const p = createAvPlayer(null, av)
    await p.open('u')
    av.seekFails = true
    await expect(p.seek(10)).rejects.toBeInstanceOf(AvPlayError)
  })

  it('suspend/restore pass through', async () => {
    const p = createAvPlayer(null, av)
    await p.open('u')
    p.suspend()
    p.restore()
    expect(av.calls.slice(-2)).toEqual(['suspend', 'restore'])
  })

  it('close stops and closes the player; later calls are harmless', async () => {
    const p = createAvPlayer(null, av)
    await p.open('u')
    p.close()
    expect(av.state).toBe('NONE')
    expect(() => { p.play(); p.pause() }).not.toThrow()
    expect(p.currentTime()).toBe(0)
  })
})

describe('tracks', () => {
  it('lists audio and text tracks with language and codec from extra_info', async () => {
    const p = createAvPlayer(null, av)
    await p.open('u')
    expect(p.tracks()).toEqual({
      audio: [{ index: 1, lang: 'hun', codec: 'ac-3' }, { index: 2, lang: 'eng', codec: 'ec-3' }],
      text: [{ index: 3, lang: 'hun', codec: 'subrip' }, { index: 4, lang: null, codec: null }],
    })
  })

  it('no tracks before the stream is prepared', () => {
    expect(createAvPlayer(null, av).tracks()).toEqual({ audio: [], text: [] })
  })

  it('selectAudio / selectText switch via setSelectTrack; selectText(null) silences subtitles', async () => {
    const p = createAvPlayer(null, av)
    await p.open('u')
    p.selectAudio(2)
    p.selectText(3)
    expect(av.selected).toEqual([['AUDIO', 2], ['TEXT', 3]])
    expect(av.silent).toBe(false)
    p.selectText(null)
    expect(av.silent).toBe(true)
  })

  it('a rejected track switch throws a readable AvPlayError', async () => {
    const p = createAvPlayer(null, av)
    await p.open('u')
    av.setSelectTrack = () => { throw new WebApiError('NotSupportedError', 'no switching') }
    expect(() => p.selectAudio(2)).toThrow(AvPlayError)
    expect(() => p.selectAudio(2)).toThrow(/no switching/)
  })
})

describe('events', () => {
  it('buffering, subtitle, ended, error and time callbacks', async () => {
    const p = createAvPlayer(null, av)
    const log: unknown[] = []
    p.onBuffering((b) => log.push(['buf', b]))
    p.onSubtitle((text, ms) => log.push(['sub', text, ms]))
    p.onEnded(() => log.push(['ended']))
    p.onError((m) => log.push(['err', m]))
    p.onTime((t) => log.push(['time', t]))
    await p.open('u')
    const l = av.listener!
    l.onbufferingstart!()
    l.onbufferingcomplete!()
    l.onsubtitlechange!(2500, 'Hello<br>world', 0, null)
    l.oncurrentplaytime!(4000)
    l.onstreamcompleted!()
    l.onerror!('PLAYER_ERROR_CONNECTION_FAILED')
    expect(log).toEqual([
      ['buf', true],
      ['buf', false],
      ['sub', 'Hello\nworld', 2500],
      ['time', 4],
      ['ended'],
      ['err', expect.stringMatching(/connection/i)],
    ])
  })

  it('a throwing callback does not break the listener', async () => {
    const p = createAvPlayer(null, av)
    p.onBuffering(() => { throw new Error('boom') })
    await p.open('u')
    expect(() => av.listener!.onbufferingstart!()).not.toThrow()
  })
})

describe('fix round 1: errors never outlive their stream; seek guards; calibration window', () => {
  it('ignores listener onerror while open() is in flight (the open rejection reports it instead)', async () => {
    const errors: string[] = []
    const p = createAvPlayer(null, av)
    p.onError((m) => errors.push(m))
    const prepare = av.prepareAsync.bind(av)
    av.prepareAsync = (ok, err) => {
      prepare(ok, err)
      av.listener!.onerror!('PLAYER_ERROR_NOT_SUPPORTED_FILE')
    }
    av.prepareFails = 'nope'
    await expect(p.open('u')).rejects.toBeInstanceOf(AvPlayError)
    expect(errors).toEqual([])
  })

  it('drops events from a listener whose stream was closed or replaced', async () => {
    const log: string[] = []
    const p = createAvPlayer(null, av)
    p.onError((m) => log.push(`err:${m}`))
    p.onEnded(() => log.push('ended'))
    p.onBuffering((b) => log.push(`buf:${b}`))
    await p.open('a')
    const stale = av.listener!
    await p.open('b')
    stale.onerror!('PLAYER_ERROR_CONNECTION_FAILED')
    stale.onstreamcompleted!()
    stale.onbufferingstart!()
    expect(log).toEqual([])
    const current = av.listener!
    p.close()
    current.onerror!('PLAYER_ERROR_CONNECTION_FAILED')
    expect(log).toEqual([])
  })

  it('an onerror during playback of the current stream is still reported', async () => {
    const errors: string[] = []
    const p = createAvPlayer(null, av)
    p.onError((m) => errors.push(m))
    await p.open('u')
    av.listener!.onerror!('PLAYER_ERROR_CONNECTION_FAILED')
    expect(errors).toHaveLength(1)
  })

  it('seek is a no-op before the stream is prepared or while open() is in flight', async () => {
    const p = createAvPlayer(null, av)
    await p.seek(30)
    expect(av.calls.filter((c) => c.startsWith('seekTo'))).toEqual([])
    const opening = p.open('u')
    await p.seek(40)
    await opening
    expect(av.calls.filter((c) => c.startsWith('seekTo'))).toEqual([])
  })

  it('seek clamps to one second before the end', async () => {
    const p = createAvPlayer(null, av)
    await p.open('u')
    await p.seek(9999)
    expect(av.calls).toContain('seekTo:7199000')
  })

  it('a first play-time report more than ~1 s after play() does not calibrate', async () => {
    let t = 0
    const p = createAvPlayer(null, av, { now: () => t })
    await p.open('hls', { timeOffset: 2 })
    t = 2500
    av.listener!.oncurrentplaytime!(2100)
    expect(p.timeCorrection()).toBe(0)
  })

  it('configures generous buffering for slow torrent starts', async () => {
    await createAvPlayer(null, av).open('u')
    expect(av.calls).toContain('bufTimeout:30')
    expect(av.calls).toContain('bufParam:PLAYER_BUFFER_FOR_PLAY=5')
    expect(av.calls).toContain('bufParam:PLAYER_BUFFER_FOR_RESUME=10')
  })
})
