import { describe, it, expect } from 'vitest'
import fs from 'node:fs'

// The TV's GPU composites transform/opacity cheaply but repaints slowly: anything that animates
// another property repaints every frame and makes remote navigation stutter (measured: an endless
// background-position shimmer kept the home page repainting even at rest).
const css = fs.readFileSync(new URL('../../web/src/styles.css', import.meta.url), 'utf8')
const COMPOSITOR = new Set(['transform', 'opacity'])

/** Declarations of `selector { … }` rules (top-level, single-line or multi-line). */
function rules(selector: RegExp): string[] {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => selector.test(m[1].trim())).map((m) => m[2])
}

describe('TV performance: animations stay on the compositor', () => {
  it('every @keyframes animates only transform / opacity', () => {
    const bad: string[] = []
    for (const m of css.matchAll(/@keyframes\s+([\w-]+)\s*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)) {
      for (const step of m[2].matchAll(/\{([^{}]*)\}/g)) {
        for (const decl of step[1].split(';')) {
          const prop = decl.split(':')[0].trim()
          if (prop && !COMPOSITOR.has(prop)) bad.push(`${m[1]}: ${prop}`)
        }
      }
    }
    expect(bad).toEqual([])
  })

  it('remote focus on a card and a row title does not animate paint properties', () => {
    const transitioned = (decls: string) => (/transition:\s*([^;]+)/.exec(decls)?.[1] ?? '').split(',').map((t) => t.trim().split(/\s+/)[0]).filter(Boolean)
    const card = rules(/^\.card$/).flatMap(transitioned)
    const title = rules(/\.row__title$/).flatMap(transitioned)
    expect(card.filter((p) => !COMPOSITOR.has(p))).toEqual([])
    expect(title.filter((p) => !COMPOSITOR.has(p))).toEqual([])
  })
})
