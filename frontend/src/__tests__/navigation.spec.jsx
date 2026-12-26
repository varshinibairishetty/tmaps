// D81, D86: the Analytics, Video Library, Incident Log and Location Risk pages were removed from the menu and the routes.
// main.jsx renders on import, so its routes are checked from the source text.
import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

vi.mock('../services/socket.js', () => ({
  default: { connected: false, on: vi.fn(), off: vi.fn(), io: { on: () => {}, off: () => {} } },
  updateSocketAuth: vi.fn(),
}))

import { NAV_GROUPS } from '../components/ui/AppShell.jsx'

const main = readFileSync(resolve(process.cwd(), 'src/main.jsx'), 'utf8')
const routes = [...main.matchAll(/<Route path="([^"]+)"/g)].map((m) => m[1])

describe('Navigation (D81, D86)', () => {
  it('the menu shows the five remaining pages', () => {
    expect(NAV_GROUPS.flatMap((g) => g.links.map((l) => l.to))).toEqual([
      '/', '/analyses', '/signals', '/alerts', '/live-map',
    ])
  })

  it('every menu link has a route, and the removed pages have none', () => {
    for (const link of NAV_GROUPS.flatMap((g) => g.links)) expect(routes).toContain(link.to)
    for (const gone of ['/analytics', '/video-library', '/incidents', '/cameras', '/accident-risk']) expect(routes).not.toContain(gone)
  })

  it('an unknown or removed address opens the Command Center', () => {
    expect(main).toContain('<Route path="*" element={<Navigate to="/" replace />} />')
  })
})
