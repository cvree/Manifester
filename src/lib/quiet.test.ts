import { describe, expect, it } from 'vitest'
import { decodeSharedLoop, encodeSharedLoop } from './share'
import { isAudible, silenced } from './quiet'
import { DEFAULT_SETTINGS, DEFAULT_SOUND, type SavedLoop } from './types'

describe('quiet by default', () => {
  it('starts with nothing under the voice', () => {
    expect(DEFAULT_SOUND.mode).toBe('off')
    expect(DEFAULT_SOUND.layers).toEqual([])
    expect(DEFAULT_SETTINGS.brainwave.enabled).toBe(false)
    expect(isAudible(DEFAULT_SETTINGS)).toBe(false)
  })

  it('switches everything off but keeps what was chosen', () => {
    const loud = {
      ...DEFAULT_SETTINGS,
      sound: { ...DEFAULT_SOUND, mode: 'single' as const, trackId: 'rain-window', layers: ['ocean-tide'] },
      brainwave: { ...DEFAULT_SETTINGS.brainwave, enabled: true, preset: 'delta' as const },
    }
    expect(isAudible(loud)).toBe(true)
    const quiet = silenced(loud)
    expect(isAudible(quiet)).toBe(false)
    expect(quiet.sound.trackId).toBe('rain-window')
    expect(quiet.brainwave.preset).toBe('delta')
  })

  it('counts a stacked layer as sound even with the main sound off', () => {
    expect(
      isAudible({ ...DEFAULT_SETTINGS, sound: { ...DEFAULT_SOUND, layers: ['ocean-tide'] } }),
    ).toBe(true)
  })

  it('opens a shared link with the sender’s sounds switched off', () => {
    const sent: SavedLoop = {
      ...DEFAULT_SETTINGS,
      sound: { ...DEFAULT_SOUND, mode: 'single', trackId: 'rain-window' },
      brainwave: { ...DEFAULT_SETTINGS.brainwave, enabled: true },
      id: 'loop-1',
      title: 'Evening',
      text: 'I am here.',
      createdAt: 1,
      updatedAt: 1,
      lastPlayedAt: null,
      origin: 'kept',
    }
    const received = decodeSharedLoop(encodeSharedLoop(sent))
    expect(isAudible(received)).toBe(false)
    expect(received.sound.trackId).toBe('rain-window')
  })
})
