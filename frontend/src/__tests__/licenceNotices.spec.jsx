// src/__tests__/licenceNotices.spec.jsx
//
// T7.5 review: the OSM tile URL follows the OSMF Tile Usage Policy, the OSM attribution stays visible,
// and Open-Meteo data carry the CC BY 4.0 credit link required by https://open-meteo.com/en/licence.

import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import OpenMeteoCredit, { isOpenMeteoProvider } from '../components/OpenMeteoCredit.jsx'

const riskMapSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'components', 'dashboard', 'RiskMap.jsx'), 'utf8')

afterEach(() => cleanup())

describe('OpenStreetMap tiles (T7.5 review)', () => {
  it('uses exactly https://tile.openstreetmap.org/{z}/{x}/{y}.png, without the a/b/c subdomains', () => {
    expect(riskMapSrc).toContain('url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"')
    expect(riskMapSrc).not.toMatch(/\{s\}\.tile\.openstreetmap\.org/)
  })

  it('keeps the "© OpenStreetMap contributors" attribution linked to the copyright page', () => {
    expect(riskMapSrc).toContain('&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors')
  })
})

describe('Open-Meteo credit (T7.5 review)', () => {
  it('links to open-meteo.com and the CC BY 4.0 licence when the provider is Open-Meteo', () => {
    render(<OpenMeteoCredit provider="Open-Meteo" />)
    const credit = screen.getByTestId('open-meteo-credit')
    const links = [...credit.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href'), a.getAttribute('rel')])
    expect(links).toEqual([
      ['Weather data by Open-Meteo.com', 'https://open-meteo.com/', 'noopener noreferrer'],
      ['CC BY 4.0', 'https://creativecommons.org/licenses/by/4.0/', 'noopener noreferrer'],
    ])
  })

  it.each([undefined, null, '', 'TomTom', 'demo'])('renders nothing for provider %p', (provider) => {
    const { container } = render(<OpenMeteoCredit provider={provider} />)
    expect(container.textContent).toBe('')
  })

  it('matches provider names case-insensitively', () => {
    expect(isOpenMeteoProvider('open-meteo (forecast API)')).toBe(true)
    expect(isOpenMeteoProvider('OpenMeteo')).toBe(false)
  })
})
