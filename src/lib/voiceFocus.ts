/**
 * Whether a voice is speaking, for everything that has to make room for it.
 *
 * One answer, held steady across the breath between two lines. The background
 * sound, the brainwave rhythm, an imported track and the breath's own sound
 * all step back on the same signal, so the words arrive into a room that has
 * already gone quiet, and nothing swells up in the gap between two sentences.
 *
 * Driven by the utterance, so it is true for a device voice as well, whose
 * audio the page can never touch or turn up.
 */

import { scheduleIn } from './heartbeat'

/** What everything under the voice is multiplied by while it speaks: −11 dB. */
export const UNDER_VOICE_GAIN = 0.28
/** Quick enough to be out of the way of the first word. */
export const FOCUS_ATTACK_SECONDS = 0.25
/** Slow enough that the room coming back is never an event. */
export const FOCUS_RELEASE_SECONDS = 2.2
/** Long enough to bridge the gap between lines, not the rest between passes. */
export const FOCUS_HOLD_MS = 1600

type Listener = (focused: boolean) => void

const listeners = new Set<Listener>()
let focused = false
let cancelRelease: (() => void) | null = null

export function setVoiceSpeaking(speaking: boolean): void {
  cancelRelease?.()
  cancelRelease = null

  if (speaking) {
    publish(true)
    return
  }
  if (!focused) return
  // Through the heartbeat: a hidden tab holds an ordinary timer for a minute.
  cancelRelease = scheduleIn(FOCUS_HOLD_MS, () => {
    cancelRelease = null
    publish(false)
  })
}

export function voiceHasFocus(): boolean {
  return focused
}

/** Told straight away, and again on every change. */
export function onVoiceFocus(listener: Listener): () => void {
  listeners.add(listener)
  listener(focused)
  return () => {
    listeners.delete(listener)
  }
}

function publish(next: boolean): void {
  if (next === focused) return
  focused = next
  listeners.forEach((listener) => listener(next))
}
