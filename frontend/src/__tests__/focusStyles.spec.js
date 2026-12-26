// UI acceptance fix 3: keyboard focus must stay visible. jsdom cannot evaluate :focus-visible, so these
// are static checks on the stylesheets that guard the two ways the ring was lost before:
//   1. a zero-specificity :where() rule that any class rule overrode, and
//   2. a ring drawn with box-shadow, which state rules (primary button, active nav, pressed segment) replace.
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const stylesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'styles')
const main = readFileSync(join(stylesDir, 'roadsense.css'), 'utf8')
const pageFiles = readdirSync(join(stylesDir, 'pages')).filter((f) => f.endsWith('.css'))
const allSheets = [['roadsense.css', main], ...pageFiles.map((f) => [`pages/${f}`, readFileSync(join(stylesDir, 'pages', f), 'utf8')])]

function rules(css) {
  const out = []
  const re = /([^{}]+)\{([^{}]*)\}/g
  let m
  while ((m = re.exec(css))) out.push({ selector: m[1].replace(/\/\*[\s\S]*?\*\//g, '').trim(), body: m[2] })
  return out
}

describe('global keyboard focus rule', () => {
  const focusRule = rules(main).find((r) => /^:is\(a, button,/.test(r.selector) && r.selector.endsWith(':focus-visible'))

  it('exists, uses :is() (real specificity) and no longer uses :where()', () => {
    expect(focusRule).toBeTruthy()
    expect(/:where\([^)]*\):focus-visible/.test(main)).toBe(false)
  })

  it('draws a 2px cyan outline (not a box-shadow that state styles can replace)', () => {
    expect(focusRule.body).toMatch(/outline:\s*2px solid var\(--rs-cyan\)/)
    expect(focusRule.body).not.toMatch(/box-shadow/)
    expect(focusRule.body).not.toMatch(/outline:\s*none/)
  })

  it('covers buttons and links, which include primary buttons, nav links and segment buttons', () => {
    expect(focusRule.selector).toMatch(/\ba\b/)
    expect(focusRule.selector).toMatch(/\bbutton\b/)
  })

  it('uses an inset ring for nav links and segment buttons, so it is not clipped', () => {
    const inset = rules(main).find((r) => r.selector.includes('.rs-nav__link:focus-visible') && r.selector.includes('.rs-segment button:focus-visible'))
    expect(inset).toBeTruthy()
    expect(inset.body).toMatch(/outline-offset:\s*-2px/)
  })

  it('applies to keyboard focus only (:focus-visible), so mouse clicks on buttons show no ring', () => {
    expect(focusRule.selector).toMatch(/:focus-visible$/)
  })
})

describe('no stylesheet removes the focus ring without a replacement', () => {
  it('every :focus-visible rule that sets outline: none draws its own ring', () => {
    const offenders = []
    for (const [name, css] of allSheets) {
      for (const r of rules(css)) {
        if (!r.selector.includes(':focus-visible')) continue
        if (!/outline:\s*none/.test(r.body)) continue
        const hasRing = /box-shadow:[^;]*(--rs-focus|--rs-cyan)/.test(r.body)
        if (!hasRing) offenders.push(`${name}: ${r.selector}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('the state rules that hid the ring before do not set an outline', () => {
    const stateSelectors = ['.rs-btn--primary', '.rs-nav__link.is-active', ".rs-segment button[aria-pressed='true']"]
    for (const sel of stateSelectors) {
      const matching = rules(main).filter((r) => r.selector.split(',').map((s) => s.trim()).includes(sel))
      expect(matching.length).toBeGreaterThan(0)
      for (const r of matching) expect(r.body).not.toMatch(/outline/)
    }
  })
})
