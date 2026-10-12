import { it, expect, describe } from 'vitest'
import { nextTab } from '../../web/src/components/ReleasePicker.tsx'
import type { ReleaseGroup } from '../../src/ncore/ranking.ts'

const group = (resolution: ReleaseGroup['resolution']): ReleaseGroup =>
  ({ resolution, releases: [] }) as ReleaseGroup

const GROUPS_1080_2160 = [group('1080p'), group('2160p')]

describe('nextTab', () => {
  it('stays on the tab the user switched to while the selected release stays in the same group', () => {
    // User is looking at the 1080p release (selectedGroup unchanged) but has clicked the 2160p
    // tab button (tab is already '2160p' in state) — the tab must not snap back to 1080p.
    const result = nextTab(
      { tab: '2160p', selectedGroup: '1080p', groups: GROUPS_1080_2160 },
      { selectedGroup: '1080p', groups: GROUPS_1080_2160 },
    )
    expect(result).toBe('2160p')
  })

  it('follows the tab to the selected release when the selection changes to a 2160p release', () => {
    const result = nextTab(
      { tab: '1080p', selectedGroup: '1080p', groups: GROUPS_1080_2160 },
      { selectedGroup: '2160p', groups: GROUPS_1080_2160 },
    )
    expect(result).toBe('2160p')
  })

  it('falls back to the selected group when groups refresh without the current tab', () => {
    const result = nextTab(
      { tab: '2160p', selectedGroup: '1080p', groups: GROUPS_1080_2160 },
      { selectedGroup: '1080p', groups: [group('1080p')] },
    )
    expect(result).toBe('1080p')
  })

  it('falls back to the first group when groups refresh without the current tab or a selected release', () => {
    const result = nextTab(
      { tab: '2160p', selectedGroup: undefined, groups: GROUPS_1080_2160 },
      { selectedGroup: undefined, groups: [group('720p'), group('1080p')] },
    )
    expect(result).toBe('720p')
  })

  it('follows an empty selection back to the first group', () => {
    const result = nextTab(
      { tab: '1080p', selectedGroup: '1080p', groups: GROUPS_1080_2160 },
      { selectedGroup: undefined, groups: GROUPS_1080_2160 },
    )
    expect(result).toBe('1080p')
  })
})
