// D111: the shared Refresh button shows that it ran, and whether it worked.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import RefreshButton from '../components/ui/RefreshButton.jsx'

afterEach(() => cleanup())

describe('RefreshButton', () => {
  it('calls the reload, shows Refreshing… while it runs, then says Updated', async () => {
    const onRefresh = vi.fn().mockResolvedValue(undefined)
    render(<RefreshButton onRefresh={onRefresh} label="Refresh the list" />)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh the list' }))
    expect(onRefresh).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Refreshing…')).toBeTruthy()
    await waitFor(() => expect(screen.getByText('Updated')).toBeTruthy(), { timeout: 2000 })
    expect(screen.getByRole('button', { name: 'Refresh the list' }).disabled).toBe(false)
  })

  it('says Refresh failed when the reload fails (false or a rejected promise)', async () => {
    render(<RefreshButton onRefresh={() => Promise.resolve(false)} label="A" />)
    fireEvent.click(screen.getByRole('button', { name: 'A' }))
    await waitFor(() => expect(screen.getByText('Refresh failed')).toBeTruthy(), { timeout: 2000 })
    cleanup()
    render(<RefreshButton onRefresh={() => Promise.reject(new Error('down'))} label="B" />)
    fireEvent.click(screen.getByRole('button', { name: 'B' }))
    await waitFor(() => expect(screen.getByText('Refresh failed')).toBeTruthy(), { timeout: 2000 })
  })

  it('ignores a second click while it is still refreshing', async () => {
    const onRefresh = vi.fn().mockResolvedValue(undefined)
    render(<RefreshButton onRefresh={onRefresh} label="C" />)
    const button = screen.getByRole('button', { name: 'C' })
    fireEvent.click(button)
    fireEvent.click(button)
    expect(onRefresh).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.getByText('Updated')).toBeTruthy(), { timeout: 2000 })
  })
})
