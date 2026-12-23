/**
 * The voice's own channel: everything between a spoken clip and the speakers.
 *
 *     clip ─→ line gain ─→ rumble cut ─→ presence ─→ leveller ─→ ceiling ─→ out
 *                                                       └─→ meter (the stage)
 *
 * The clips arrive quiet and uneven. Measured across the shipped set they sit
 * near −22 LUFS and wander by five decibels from one line to the next, while
 * the music files are mastered near −11. Played as they come, the words are
 * the quietest thing the app owns. So each line is matched to one loudness,
 * and the channel gives it the small lift in the consonants that a phone
 * speaker takes away.
 *
 * The device's own voices never pass through here — a browser gives a page no
 * access to that audio — which is why the other half of putting the voice
 * first is everything else stepping back. See `voiceFocus.ts`.
 */

import { createSoftCeiling } from './audioParams'

/** The gated level every line is brought to, in dBFS RMS. */
export const VOICE_TARGET_DB = -18
/** A line is never lifted by more than this, so a near-silent clip is not hiss. */
const MAX_LIFT = 4
const MIN_LIFT = 0.5
/** Where the lifted peaks may reach before the leveller takes hold of them. */
const PEAK_LIMIT = 1.4

const WINDOW_SECONDS = 0.05
/** Windows this far under the loudest are pauses, and do not count. */
const GATE = 0.1

const lifts = new WeakMap<AudioBuffer, number>()

/** The gain that brings one stretch of speech to `VOICE_TARGET_DB`. */
export function liftFor(samples: Float32Array, sampleRate: number): number {
  const size = Math.max(1, Math.round(sampleRate * WINDOW_SECONDS))
  const powers: number[] = []
  let peak = 0
  let loudest = 0
  for (let from = 0; from < samples.length; from += size) {
    const to = Math.min(samples.length, from + size)
    let sum = 0
    for (let i = from; i < to; i += 1) {
      const value = samples[i]
      sum += value * value
      peak = Math.max(peak, Math.abs(value))
    }
    const power = sum / (to - from)
    powers.push(power)
    loudest = Math.max(loudest, power)
  }
  if (loudest < 1e-7) return 1

  const spoken = powers.filter((power) => power >= loudest * GATE * GATE)
  const mean = spoken.reduce((sum, power) => sum + power, 0) / spoken.length
  const wanted = 10 ** (VOICE_TARGET_DB / 20) / Math.sqrt(mean)
  return Math.min(MAX_LIFT, PEAK_LIMIT / peak, Math.max(MIN_LIFT, wanted))
}

/** `liftFor`, measured once per clip and remembered for as long as it lives. */
export function clipLift(buffer: AudioBuffer): number {
  const known = lifts.get(buffer)
  if (known != null) return known
  const lift = liftFor(buffer.getChannelData(0), buffer.sampleRate)
  lifts.set(buffer, lift)
  return lift
}

export interface VoiceChannel {
  /** Where a line's own gain connects. */
  input: AudioNode
  /** The finished voice, for drawing it. */
  meter: AnalyserNode
}

/** Build the chain. Split out so it can be rendered offline and measured. */
export function buildVoiceChannel(
  ctx: BaseAudioContext,
  destination: AudioNode,
): VoiceChannel {
  const rumble = ctx.createBiquadFilter()
  rumble.type = 'highpass'
  rumble.frequency.value = 75
  rumble.Q.value = 0.7

  const presence = ctx.createBiquadFilter()
  presence.type = 'peaking'
  presence.frequency.value = 3200
  presence.Q.value = 0.8
  presence.gain.value = 2.5

  /*
   * Gentle on purpose. It evens out a syllable that jumps, so a quiet word at
   * the end of a line is still heard across a room; it is not there to make
   * the voice sound processed.
   */
  const leveller = ctx.createDynamicsCompressor()
  leveller.threshold.value = -16
  leveller.knee.value = 12
  leveller.ratio.value = 2.5
  leveller.attack.value = 0.006
  leveller.release.value = 0.2

  const ceiling = createSoftCeiling(ctx)
  const meter = ctx.createAnalyser()
  meter.fftSize = 1024
  meter.smoothingTimeConstant = 0.6

  rumble.connect(presence)
  presence.connect(leveller)
  leveller.connect(ceiling)
  ceiling.connect(destination)
  ceiling.connect(meter)

  return { input: rumble, meter }
}

let current: { ctx: BaseAudioContext; channel: VoiceChannel } | null = null

/** The one voice channel on this context, built with the first line. */
export function voiceChannel(ctx: AudioContext): VoiceChannel {
  if (current?.ctx !== ctx) {
    current = { ctx, channel: buildVoiceChannel(ctx, ctx.destination) }
  }
  return current.channel
}

/** The live meter, or `null` before a line has ever gone through the channel. */
export function voiceMeter(): AnalyserNode | null {
  return current && current.ctx.state === 'running' ? current.channel.meter : null
}
