import { useEffect, useState } from 'react'
import type { ReleaseGroup } from '../api.ts'
import { formatBytes } from '../format.ts'
import { releaseChips, seederTone } from '../releaseLabel.ts'

interface Props {
  groups: ReleaseGroup[]
  selectedId: string | null
  onSelect: (torrentId: string) => void
  checking: boolean
}

export function ReleasePicker({ groups, selectedId, onSelect, checking }: Props) {
  const selectedGroup = groups.find((g) => g.releases.some((r) => r.torrentId === selectedId))?.resolution
  const [tab, setTab] = useState(selectedGroup ?? groups[0]?.resolution)
  useEffect(() => {
    if (selectedGroup) setTab(selectedGroup)
    else if (!groups.some((g) => g.resolution === tab)) setTab(groups[0]?.resolution)
  }, [selectedGroup, groups, tab])

  if (groups.length === 0) {
    return <div className="picker picker--empty">{checking ? 'Checking nCore…' : 'No streamable releases on nCore right now.'}</div>
  }
  const current = groups.find((g) => g.resolution === tab) ?? groups[0]
  return (
    <div className="picker">
      <div className="picker__tabs" role="tablist">
        {groups.map((g) => (
          <button key={g.resolution} role="tab" aria-selected={g.resolution === current.resolution}
            className={`picker__tab ${g.resolution === current.resolution ? 'is-active' : ''}`} onClick={() => setTab(g.resolution)}>
            {g.resolution} <span className="muted">{g.releases.length}</span>
          </button>
        ))}
        {checking && <span className="picker__checking">Refreshing…</span>}
      </div>
      <ul className="picker__list">
        {current.releases.map((r) => {
          const tone = seederTone(r.seeders)
          return (
            <li key={r.torrentId}>
              <button className={`release ${r.torrentId === selectedId ? 'is-selected' : ''}`} disabled={r.seeders === 0} onClick={() => onSelect(r.torrentId)}>
                <span className={`release__lang lang-${r.lang}`}>{r.lang.toUpperCase()}</span>
                <span className="release__body">
                  <span className="release__name">{r.name}</span>
                  <span className="release__chips">
                    {releaseChips(r).map((c) => <span key={c} className="tag">{c}</span>)}
                    {r.freeleech && <span className="tag tag--free">Freeleech</span>}
                  </span>
                </span>
                <span className="release__size">{formatBytes(r.sizeBytes)}</span>
                <span className={`release__seed tone-${tone}`} title={`${r.seeders} seeders / ${r.leechers} leechers`}>▲ {r.seeders}</span>
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
