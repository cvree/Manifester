import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { OfflineAudioContext } from 'node-web-audio-api'
import { describe, expect, it, vi } from 'vitest'
import { AMBIENT_PRESETS } from './ambient'
import { buildBusGraph } from './audioBus'
import { beat } from './heartbeat'
import { DEFAULT_SETTINGS } from './types'
import { UNDER_VOICE_GAIN, onVoiceFocus, setVoiceSpeaking, voiceHasFocus } from './voiceFocus'
import { VOICE_TARGET_DB, buildVoiceChannel, clipLift, liftFor } from './voiceChannel'
import { voiceRaised } from './quiet'

const RATE = 24_000
const db = (value: number) => 20 * Math.log10(value)

/** The level of the parts that are actually sounding. */
function gatedRms(samples: Float32Array): number {
  const size = Math.round(RATE * 0.05)
  const powers: number[] = []
  for (let from = 0; from + size <= samples.length; from += size) {
    let sum = 0
    for (let i = from; i < from + size; i += 1) sum += samples[i] ** 2
    powers.push(sum / size)
  }
  const loudest = Math.max(...powers)
  const heard = powers.filter((power) => power > loudest * 0.01)
  return Math.sqrt(heard.reduce((a, b) => a + b, 0) / heard.length)
}

async function speak(file: string) {
  const bytes = readFileSync(file)
  const probe = new OfflineAudioContext(1, 1, RATE)
  const clip = await probe.decodeAudioData(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  )
  const ctx = new OfflineAudioContext(1, clip.length, RATE)
  const channel = buildVoiceChannel(
    ctx as unknown as BaseAudioContext,
    ctx.destination as unknown as AudioNode,
  )
  const lift = ctx.createGain()
  lift.gain.value = clipLift(clip as unknown as AudioBuffer)
  lift.connect(channel.input as never)
  const source = ctx.createBufferSource()
  source.buffer = clip
  source.connect(lift)
  source.start()
  const out = await ctx.startRendering()
  return { before: gatedRms(clip.getChannelData(0)), after: out.getChannelData(0) }
}

/** An even spread of the clips that ship with the app. */
function shippedClips(count: number): string[] {
  const root = join(process.cwd(), 'public/speech')
  const all = readdirSync(root, { recursive: true })
    .map(String)
    .filter((name) => name.endsWith('.mp3'))
    .sort()
  const step = Math.floor(all.length / count)
  return Array.from({ length: count }, (_, i) => join(root, all[i * step]))
}

describe('the voice comes first', () => {
  it('brings every shipped line to one clear level without clipping', async () => {
    const lines = await Promise.all(shippedClips(16).map(speak))
    const levels = lines.map((line) => db(gatedRms(line.after)))
    const before = lines.map((line) => db(line.before))

    expect(Math.max(...levels) - Math.min(...levels)).toBeLessThan(2.5)
    expect(Math.max(...levels) - Math.min(...levels)).toBeLessThan(
      Math.max(...before) - Math.min(...before),
    )
    for (const [index, line] of lines.entries()) {
      expect(levels[index]).toBeGreaterThan(before[index])
      expect(line.after.every((sample) => Math.abs(sample) <= 1)).toBe(true)
    }
  })

  it('stands well clear of every background, even with its fader at the top', async () => {
    const lines = await Promise.all(shippedClips(6).map(speak))
    const quietest = Math.min(...lines.map((line) => db(gatedRms(line.after))))

    for (const [volume, clear] of [
      [DEFAULT_SETTINGS.musicVolume, 24],
      [1, 14],
    ]) {
      for (const preset of AMBIENT_PRESETS) {
        const ctx = new OfflineAudioContext(1, RATE * 5, RATE)
        const graph = buildBusGraph(
          ctx as unknown as BaseAudioContext,
          ctx.destination as unknown as AudioNode,
          volume,
        )
        graph.focus.gain.value = UNDER_VOICE_GAIN
        preset.build(ctx as unknown as BaseAudioContext, graph.music, {
          offlineSeconds: 5,
          seed: 12,
        })
        const bed = (await ctx.startRendering()).getChannelData(0).subarray(RATE * 2)
        expect(quietest - db(gatedRms(bed)), `${preset.id} at ${volume}`).toBeGreaterThan(clear)
      }
    }
  })

  it('does not turn silence into hiss or a loud clip into a louder one', () => {
    expect(liftFor(new Float32Array(RATE), RATE)).toBe(1)
    const tone = (level: number) =>
      Float32Array.from({ length: RATE }, (_, i) => level * Math.sin(i / 8))
    expect(liftFor(tone(0.002), RATE)).toBe(4)
    expect(liftFor(tone(0.9), RATE)).toBeLessThan(1)
    const lifted = db((0.1 / Math.SQRT2) * liftFor(tone(0.1), RATE))
    expect(lifted).toBeCloseTo(VOICE_TARGET_DB, 0)
  })

  it('holds the room quiet between two lines, then lets it back', () => {
    vi.useFakeTimers()
    try {
      const heard: boolean[] = []
      const stop = onVoiceFocus((focused) => heard.push(focused))
      setVoiceSpeaking(true)
      setVoiceSpeaking(false)
      vi.advanceTimersByTime(600)
      beat()
      setVoiceSpeaking(true)
      expect(heard).toEqual([false, true])
      setVoiceSpeaking(false)
      vi.advanceTimersByTime(5_000)
      beat()
      expect(voiceHasFocus()).toBe(false)
      expect(heard).toEqual([false, true, false])
      stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('raises only the level the app chose, never one somebody set', () => {
    expect(voiceRaised({ voiceVolume: 0.82 }).voiceVolume).toBe(1)
    expect(voiceRaised({ voiceVolume: 0.6 }).voiceVolume).toBe(0.6)
    expect(voiceRaised({ voiceVolume: 0 }).voiceVolume).toBe(0)
  })
})
