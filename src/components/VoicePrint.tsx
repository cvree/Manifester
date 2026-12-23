import { useEffect, useRef, type RefObject } from 'react'
import { useReducedMotion } from '../lib/motion'
import { tts } from '../lib/tts'
import { voiceMeter } from '../lib/voiceChannel'

/** Bars either side of the centre. */
const REACH = 26
const BAR = 2.5
const GAP = 3.5
/** How often the line takes a new reading, whatever the display's rate. */
const SAMPLE_MS = 34

/**
 * The voice, drawn.
 *
 * One line under the words that is still when nobody is speaking and moves
 * with the actual sound when somebody is: the newest reading lands in the
 * middle and travels outwards. It is the only thing on the stage that answers
 * to the voice, which is the point of it — the eye goes where the sound is.
 *
 * A device voice is spoken outside the page and cannot be measured, so there
 * the line only says *that* somebody is speaking, with a slow swell, and does
 * not pretend to follow the syllables.
 *
 * Decorative and `aria-hidden`; still under reduced motion, where it is a rule.
 */
export function VoicePrint({
  active,
  glowRef,
}: {
  active: boolean
  /** Given the level as `--voice`, 0 to 1, so the orb can light with it. */
  glowRef?: RefObject<HTMLElement | null>
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const reducedMotion = useReducedMotion()

  useEffect(() => {
    const canvas = canvasRef.current
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) return
    const glow = glowRef?.current ?? null

    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const width = canvas.clientWidth
    const height = canvas.clientHeight
    canvas.width = Math.round(width * dpr)
    canvas.height = Math.round(height * dpr)
    ctx.scale(dpr, dpr)

    const history = new Float32Array(REACH + 1)
    const samples = new Float32Array(1024)

    const draw = () => {
      ctx.clearRect(0, 0, width, height)
      ctx.fillStyle = getComputedStyle(canvas).color
      for (let side = -REACH; side <= REACH; side += 1) {
        const away = Math.abs(side) / REACH
        const tall = BAR + history[Math.abs(side)] * (height - BAR) * (1 - away * 0.55)
        ctx.globalAlpha = (1 - away) ** 0.8 * 0.9 + 0.04
        ctx.beginPath()
        ctx.roundRect(
          width / 2 + side * (BAR + GAP) - BAR / 2,
          (height - tall) / 2,
          BAR,
          tall,
          BAR / 2,
        )
        ctx.fill()
      }
      ctx.globalAlpha = 1
    }

    if (!active || reducedMotion) {
      draw()
      return
    }

    let frame = 0
    let last = 0
    let level = 0
    /** When the meter last heard anything, to tell a device voice from a gap. */
    let heardAt = -Infinity

    const read = (now: number): number => {
      const meter = voiceMeter()
      if (meter) {
        meter.getFloatTimeDomainData(samples)
        let sum = 0
        for (const sample of samples) sum += sample * sample
        const rms = Math.sqrt(sum / samples.length)
        if (rms > 0.002) heardAt = now
        if (now - heardAt < 1200) return Math.min(1, rms * 4.2)
      }
      return tts.getStatus().speaking
        ? 0.24 + 0.1 * Math.sin(now / 260) + 0.07 * Math.sin(now / 97)
        : 0
    }

    const tick = (now: number) => {
      frame = requestAnimationFrame(tick)
      if (now - last < SAMPLE_MS) return
      last = now
      const next = read(now)
      level += (next - level) * (next > level ? 0.65 : 0.3)
      if (level < 0.004) level = 0
      history.copyWithin(1, 0)
      history[0] = level
      draw()
      glow?.style.setProperty('--voice', level.toFixed(3))
    }
    frame = requestAnimationFrame(tick)

    return () => {
      cancelAnimationFrame(frame)
      glow?.style.removeProperty('--voice')
    }
  }, [active, glowRef, reducedMotion])

  return <canvas ref={canvasRef} aria-hidden="true" className="voiceprint" />
}
