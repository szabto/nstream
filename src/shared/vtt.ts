export interface Cue {
  start: number
  end: number
  text: string
}

function parseTimestamp(s: string): number {
  const parts = s.trim().split(':').map(Number)
  return parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1]
}

function formatTimestamp(sec: number): string {
  const ms = Math.round(sec * 1000)
  const h = Math.floor(ms / 3_600_000)
  const m = Math.floor((ms % 3_600_000) / 60_000)
  const s = Math.floor((ms % 60_000) / 1000)
  const pad = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(ms % 1000, 3)}`
}

export function parseVtt(text: string): Cue[] {
  const cues: Cue[] = []
  for (const block of text.replace(/\r\n/g, '\n').split(/\n{2,}/)) {
    const lines = block.split('\n').filter((l) => l.length > 0)
    const timing = lines.findIndex((l) => l.includes('-->'))
    if (timing === -1) continue
    const [a, rest] = lines[timing].split('-->')
    const b = rest.trim().split(/\s+/)[0]
    cues.push({ start: parseTimestamp(a), end: parseTimestamp(b), text: lines.slice(timing + 1).join('\n') })
  }
  return cues
}

export function serializeVtt(cues: Cue[]): string {
  return ['WEBVTT', '', ...cues.map((c) => `${formatTimestamp(c.start)} --> ${formatTimestamp(c.end)}\n${c.text}\n`)].join('\n')
}

export function mergeCues(lists: Cue[][]): Cue[] {
  const seen = new Map<string, Cue>()
  for (const list of lists) for (const c of list) seen.set(`${c.start}|${c.end}|${c.text}`, c)
  return [...seen.values()].sort((x, y) => x.start - y.start || x.end - y.end)
}

export function srtToVtt(srt: string): string {
  return serializeVtt(parseVtt(srt.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')))
}
