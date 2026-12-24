import { describe, it, expect } from 'vitest'
import { installLabel, sortInstalls } from '../webapp/src/components/copy-installs.js'

describe('copies at a destination', () => {
  it('puts the most recently updated server first, and unreadable ones last', () => {
    const sorted = sortInstalls([
      { folder: 'no-info' },
      { folder: 'old', info: { lastUpdated: '2025-03-01T10:00:00Z' } },
      { folder: 'current', info: { lastUpdated: '2026-12-01T10:00:00Z' } }
    ])
    expect(sorted.map((i) => i.folder)).toEqual(['current', 'old', 'no-info'])
  })

  it('names the server, its hardware and the last copy', () => {
    const install = {
      folder: 'Petronella-pi5-2513',
      info: {
        installName: 'Petronella-pi5',
        hardware: 'Raspberry Pi 5',
        lastUpdated: '2026-12-01T10:00:00Z'
      }
    }
    expect(installLabel(install, (date) => `<${date}>`)).toBe(
      'Petronella-pi5 (Petronella-pi5-2513) · Raspberry Pi 5 · last copy <2026-12-01T10:00:00Z>'
    )
  })

  it('falls back to the folder name', () => {
    expect(installLabel({ folder: 'boat-2513' }, String)).toBe('boat-2513')
  })
})
