import { useEffect, useRef, useState } from 'react'
import type { ReleaseGroup } from '../api.ts'
import type { Resolution } from '../../../src/ncore/types.ts'
import { formatBytes } from '../format.ts'
import { releaseChips, seederTone } from '../releaseLabel.ts'

interface Props {
  groups: ReleaseGroup[]
  selectedId: string | null
  onSelect: (torrentId: string) => void
  checking: boolean
}

/**
 * Decides which tab should be active after `selectedGroup`/`groups` change, without ever
 * reacting to the user's own tab click. Bug this fixes: the old effect depended on `tab` itself,
 * so clicking a different tab re-ran it and (since the selected release's group hadn't changed)
 * immediately snapped the tab back — e.g. clicking the 2160p tab jumped straight back to 1080p.
 * The tab should only follow the selection when the *selection* changes (user picked a release
 * in another tab, or the default selection changed after a refresh), or when the tab the user is
 * currently on no longer exists in a refreshed `groups` list.
 */
export function nextTab(
  prev: { tab: Resolution | undefined; selectedGroup: Resolution | undefined; groups: ReleaseGroup[] },
  next: { selectedGroup: Resolution | undefined; groups: ReleaseGroup[] },
): Resolution | undefined {
  if (next.selectedGroup !== prev.selectedGroup) return next.selectedGroup ?? next.groups[0]?.resolution
  if (next.groups.some((g) => g.resolution === prev.tab)) return prev.tab
  return next.selectedGroup ?? next.groups[0]?.resolution
}

export function ReleasePicker({ groups, selectedId, onSelect, checking }: Props) {
  const selectedGroup = groups.find((g) => g.releases.some((r) => r.torrentId === selectedId))?.resolution
  const [tab, setTab] = useState<Resolution | undefined>(selectedGroup ?? groups[0]?.resolution)
  // Snapshot of the inputs `nextTab` last saw, so a later run can tell "the selection/groups
  // actually changed" apart from "only the user's own tab click changed `tab`" — see nextTab.
  const prevInputs = useRef({ selectedGroup, groups })
  useEffect(() => {
    const prev = prevInputs.current
    prevInputs.current = { selectedGroup, groups }
    setTab((cur) => nextTab({ tab: cur, selectedGroup: prev.selectedGroup, groups: prev.groups }, { selectedGroup, groups }))
  }, [selectedGroup, groups])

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
