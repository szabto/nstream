import { useEffect, useState } from 'react'
import { buildStats } from './stats.ts'
import type { StatsInput } from './stats.ts'
import type { MediaControl } from './media.ts'

interface Props extends Omit<StatsInput, 'bufferAheadSec'> {
  media: MediaControl | null
}

/** Seconds buffered past the playhead, or null when the engine doesn't report it (AVPlay). */
function bufferAhead(media: MediaControl | null): number | null {
  if (!media) return null
  const end = media.buffered()
  return end > 0 ? Math.max(0, end - media.time()) : null
}

/** "Stats for nerds": rendered inside the controls overlay, so it shows/hides with them. */
export function StatsPanel({ media, ...input }: Props) {
  // Status arrives every 2 s; the player buffer moves continuously — refresh it once a second.
  const [, setTick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [])

  const sections = buildStats({ ...input, bufferAheadSec: bufferAhead(media) })
  return (
    <div className="stats" aria-label="Playback statistics">
      {sections.map((s) => (
        <section key={s.title} className="stats__section">
          <h4>{s.title}</h4>
          <dl>
            {s.rows.map((r) => (
              <div key={r.label} className="stats__row">
                <dt>{r.label}</dt>
                <dd>{r.value}</dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </div>
  )
}
