// Helper tests for src/utils/format.js: missing values stay missing, categories are never invented.
import { describe, it, expect } from 'vitest'
import {
  isMissing, formatNumber, formatDateTime, shortId, localToIsoUtc, riskMeta,
  jobStatusMeta, ALERT_TRANSITIONS, ALERT_STATUSES, locationLabel, MISSING, RISK_CATEGORIES,
} from '../utils/format.js'

describe('missing values', () => {
  it('treats null, undefined, empty and NaN as missing but not 0', () => {
    expect(isMissing(null)).toBe(true)
    expect(isMissing(undefined)).toBe(true)
    expect(isMissing('')).toBe(true)
    expect(isMissing(NaN)).toBe(true)
    expect(isMissing(0)).toBe(false)
  })
  it('formats a measured 0 as 0 and a missing number as the dash', () => {
    expect(formatNumber(0)).toBe('0')
    expect(formatNumber(null)).toBe(MISSING)
    expect(formatNumber(undefined)).toBe(MISSING)
    expect(formatDateTime(null)).toBe(MISSING)
    expect(shortId(null)).toBe(MISSING)
  })
})

describe('time conversion', () => {
  it('reads a datetime-local value as India time (IST, UTC+05:30) and gives ISO UTC, whatever the computer timezone', () => {
    expect(localToIsoUtc('2026-12-16T09:30')).toBe('2026-12-16T04:00:00.000Z')
    expect(localToIsoUtc('2026-12-16T00:10')).toBe('2026-12-15T18:40:00.000Z')
  })
  it('returns null for empty or invalid input', () => {
    expect(localToIsoUtc('')).toBeNull()
    expect(localToIsoUtc('not a date')).toBeNull()
  })
})

describe('risk categories', () => {
  it('matches the approved tiers (D3)', () => {
    expect(RISK_CATEGORIES.map((c) => `${c.key} ${c.range}`)).toEqual([
      'Low 0–34', 'Medium 35–66', 'High 67–84', 'Critical 85–100',
    ])
  })
  it('never turns a missing category into a risk level', () => {
    expect(riskMeta(null)).toMatchObject({ label: 'Not assessed', tone: 'grey', known: false })
    expect(riskMeta(undefined)).toMatchObject({ label: 'Not assessed', known: false })
    expect(riskMeta('Insufficient data')).toMatchObject({ label: 'Insufficient data', tone: 'grey', known: false })
    expect(riskMeta('Critical')).toMatchObject({ tone: 'purple', known: true })
    expect(riskMeta('High')).toMatchObject({ tone: 'red', known: true })
  })
})

describe('job and alert statuses', () => {
  it('shows an unknown job status as given', () => {
    expect(jobStatusMeta('weird').label).toBe('weird')
    expect(jobStatusMeta(null).label).toBe(MISSING)
  })
  it('mirrors the backend alert transitions (F8)', () => {
    expect(ALERT_STATUSES).toEqual(['New', 'Under Review', 'Escalated', 'Resolved', 'Dismissed'])
    expect(ALERT_TRANSITIONS).toEqual({
      'New': ['Under Review', 'Dismissed'],
      'Under Review': ['Escalated', 'Resolved', 'Dismissed'],
      'Escalated': ['Resolved', 'Dismissed'],
      'Resolved': ['Under Review'],
      'Dismissed': ['Under Review'],
    })
  })
})

describe('location labels', () => {
  const byId = new Map([
    ['a', { id: 'a', name: 'Alpha', verified: false }],
    ['b', { id: 'b', name: 'Beta', verified: true }],
  ])
  it('shows the plain name and never invents one', () => {
    expect(locationLabel('a', byId)).toBe('Alpha')
    expect(locationLabel('b', byId)).toBe('Beta')
    expect(locationLabel('zzz', byId)).toBe('zzz')
    expect(locationLabel(null, byId)).toBe(MISSING)
  })
})
