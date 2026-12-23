import { useCallback, useEffect, useRef, useState } from 'react'
import { cx } from '../lib/cx'
import {
  BED_CROSSFADE_SECONDS,
  CUSTOM_DURATION_LIMITS,
  DURATION_PRESETS,
  EXPORT_BITRATE_KBPS,
  EXPORT_SAMPLE_RATE,
  decodeRecording,
  estimateMp3Bytes,
  estimateWavBytes,
  exportFileName,
  formatEstimate,
  masterGainFor,
  renderBackgroundBed,
  trimSilence,
} from '../lib/exportAudio'
import { liftFor } from '../lib/voiceChannel'
import type { EncodeRequest, EncodeResponse } from '../lib/exportTypes'
import { cue } from '../lib/feedback'
import { canShareFiles, shareFile } from '../lib/share'
import { brainwaveSummary } from '../lib/summaries'
import type { LoopSettings } from '../lib/types'
import { Button } from './Button'
import { Chip } from './SegmentedControl'
import { CheckIcon, DownloadIcon, ShareIcon } from './Icons'
import { TextField } from './TextArea'

interface ExportPanelProps {
  settings: LoopSettings
  title: string
  hasRecording: boolean
  /** Shown in the manifest, so the file's contents are stated before rendering. */
  soundLabel: string
  voiceLabel: string
}

type Stage =
  | { kind: 'idle' }
  | { kind: 'preparing' }
  | { kind: 'encoding'; percent: number }
  | {
      kind: 'done'
      url: string
      filename: string
      /** Kept as well as the URL: the share sheet needs a `File`, not a link. */
      file: File
      format: 'mp3' | 'wav'
    }
  | { kind: 'error'; message: string }

export function ExportPanel({
  settings,
  title,
  hasRecording,
  soundLabel,
  voiceLabel,
}: ExportPanelProps) {
  const [minutes, setMinutes] = useState<number>(10)
  const [custom, setCustom] = useState('')
  const [usingCustom, setUsingCustom] = useState(false)
  const [stage, setStage] = useState<Stage>({ kind: 'idle' })
  const [fallbackNote, setFallbackNote] = useState<string | null>(null)
  const [shareNote, setShareNote] = useState<string | null>(null)

  const workerRef = useRef<Worker | null>(null)
  const urlRef = useRef<string | null>(null)

  useEffect(
    () => () => {
      workerRef.current?.terminate()
      if (urlRef.current) URL.revokeObjectURL(urlRef.current)
    },
    [],
  )

  const hasBackground = settings.sound.mode !== 'off'
  const rhythm = settings.brainwave
  const canExport = hasRecording || hasBackground || rhythm.enabled
  const estimate = formatEstimate(estimateMp3Bytes(minutes))
  const wavEstimate = formatEstimate(estimateWavBytes(minutes))

  const reset = useCallback(() => {
    workerRef.current?.terminate()
    workerRef.current = null
    if (urlRef.current) {
      URL.revokeObjectURL(urlRef.current)
      urlRef.current = null
    }
    setFallbackNote(null)
    setShareNote(null)
    setStage({ kind: 'idle' })
  }, [])

  /** Hand the finished file to the device's share sheet. */
  const handOff = useCallback(async (file: File) => {
    setShareNote(null)
    const outcome = await shareFile(file, file.name)
    if (outcome === 'shared') cue('save')
    else if (outcome === 'failed') {
      setShareNote('This browser would not take the file. Save it instead.')
    }
  }, [])

  const cancel = useCallback(() => {
    workerRef.current?.postMessage({ type: 'cancel' })
    workerRef.current?.terminate()
    workerRef.current = null
    setStage({ kind: 'idle' })
  }, [])

  const start = useCallback(async () => {
    reset()
    setStage({ kind: 'preparing' })

    try {
      // Step 1, on this thread: render the bed and decode the recording.
      const [bed, rawVoice] = await Promise.all([
        renderBackgroundBed(settings),
        settings.recordingId ? decodeRecording(settings.recordingId) : null,
      ])

      const voice = rawVoice ? trimSilence(rawVoice) : new Float32Array(0)
      // A phone recording is usually quiet. Bring it to the level the app's own
      // voice is played at, so it leads the background the same way.
      const lift = liftFor(voice, EXPORT_SAMPLE_RATE)
      for (let i = 0; i < voice.length; i += 1) voice[i] *= lift

      if (bed.length === 0 && voice.length === 0) {
        setStage({
          kind: 'error',
          message:
            'There is nothing to export yet. Record your voice, or choose a background sound.',
        })
        cue('error')
        return
      }

      const worker = new Worker(
        new URL('../workers/encode.worker.ts', import.meta.url),
        { type: 'module' },
      )
      workerRef.current = worker

      const request: EncodeRequest = {
        bed,
        voice,
        sampleRate: EXPORT_SAMPLE_RATE,
        totalSamples: Math.floor(minutes * 60 * EXPORT_SAMPLE_RATE),
        delaySamples: Math.floor(
          settings.repeatPauseSeconds * EXPORT_SAMPLE_RATE,
        ),
        musicVolume: settings.musicVolume,
        voiceVolume: settings.voiceVolume,
        bitrateKbps: EXPORT_BITRATE_KBPS,
        crossfadeSamples: Math.floor(
          BED_CROSSFADE_SECONDS * EXPORT_SAMPLE_RATE,
        ),
        fadeSamples: Math.floor(2 * EXPORT_SAMPLE_RATE),
        masterGain: masterGainFor(
          bed,
          voice,
          settings.musicVolume,
          settings.voiceVolume,
        ),
      }

      worker.onmessage = (event: MessageEvent<EncodeResponse>) => {
        const message = event.data
        switch (message.type) {
          case 'progress':
            setStage({ kind: 'encoding', percent: message.percent })
            break
          case 'fallback':
            setFallbackNote(message.reason)
            break
          case 'cancelled':
            setStage({ kind: 'idle' })
            break
          case 'failed':
            setStage({ kind: 'error', message: message.message })
            cue('error')
            break
          case 'done': {
            const url = URL.createObjectURL(message.blob)
            urlRef.current = url
            const filename = exportFileName(title, minutes, message.format)
            setStage({
              kind: 'done',
              url,
              filename,
              file: new File([message.blob], filename, {
                type: message.blob.type,
              }),
              format: message.format,
            })
            cue('complete')
            break
          }
        }
      }

      worker.onerror = () => {
        setStage({
          kind: 'error',
          message: 'The export stopped unexpectedly. Try a shorter length.',
        })
      }

      // Hand the sample data over rather than copying it.
      worker.postMessage(request, [bed.buffer, voice.buffer])
      setStage({ kind: 'encoding', percent: 0 })
    } catch (error) {
      setStage({
        kind: 'error',
        message:
          error instanceof Error
            ? error.message
            : 'The audio could not be prepared on this device.',
      })
      cue('error')
    }
  }, [minutes, reset, settings, title])

  const busy = stage.kind === 'preparing' || stage.kind === 'encoding'

  return (
    <div className="space-y-5">
      <div>
        <div
          role="radiogroup"
          aria-label="Length of the exported file"
          className="flex flex-wrap gap-2"
        >
          {DURATION_PRESETS.map((preset) => (
            <Chip
              key={preset}
              selected={!usingCustom && minutes === preset}
              onClick={() => {
                setUsingCustom(false)
                setMinutes(preset)
                reset()
              }}
            >
              {preset} min
            </Chip>
          ))}
          <Chip
            selected={usingCustom}
            onClick={() => {
              setUsingCustom(true)
              if (!custom) setCustom('45')
              setMinutes(Number.parseInt(custom || '45', 10))
              reset()
            }}
          >
            Custom
          </Chip>
        </div>

        {usingCustom && (
          <div className="mt-3 flex items-center gap-3">
            <TextField
              inputMode="numeric"
              pattern="[0-9]*"
              aria-label="Custom export length in minutes"
              value={custom}
              onChange={(event) => {
                const raw = event.target.value.replace(/\D/g, '')
                setCustom(raw)
                const parsed = Number.parseInt(raw, 10)
                if (Number.isFinite(parsed)) {
                  setMinutes(
                    Math.min(
                      CUSTOM_DURATION_LIMITS.max,
                      Math.max(CUSTOM_DURATION_LIMITS.min, parsed),
                    ),
                  )
                }
                reset()
              }}
              className="max-w-24 text-center"
            />
            <span className="text-[0.9rem] text-ink-muted">
              minutes ({CUSTOM_DURATION_LIMITS.min}–{CUSTOM_DURATION_LIMITS.max})
            </span>
          </div>
        )}

        <p className="type-meta mt-3">
          About {estimate} as an MP3 ({EXPORT_BITRATE_KBPS} kbps mono), or{' '}
          {wavEstimate} if this browser can only make a WAV. Longer files take a
          few minutes to render, and you can keep using the app while they do.
        </p>
      </div>

      <div className="surface-control px-4 py-4">
        <p className="type-label mb-3">What goes in the file</p>
        <dl className="space-y-2.5 text-[0.875rem]">
          <ManifestRow
            included={hasRecording}
            label="Voice"
            value={
              hasRecording
                ? `Your recording at ${Math.round(settings.voiceVolume * 100)}%`
                : 'Not included — see the note below'
            }
          />
          <ManifestRow
            included={hasBackground}
            label="Sound"
            value={hasBackground ? soundLabel : 'No background sound'}
          />
          <ManifestRow
            included={rhythm.enabled}
            label="Rhythm"
            value={
              rhythm.enabled
                ? `${brainwaveSummary(rhythm)} — as modulation, since the file is mono`
                : 'No brainwave rhythm'
            }
          />
          <ManifestRow
            included
            label="Delay"
            value={
              settings.repeatPauseSeconds === 0
                ? 'No pause between passes'
                : `${settings.repeatPauseSeconds}s between passes`
            }
          />
          <ManifestRow
            included
            label="Format"
            value={`MP3, ${EXPORT_BITRATE_KBPS} kbps mono, ${EXPORT_SAMPLE_RATE / 1000} kHz`}
          />
        </dl>

        {!hasRecording && (
          <p className="type-meta mt-4 border-t border-[var(--quiet-border)] pt-3">
            The app's speaking voice ({voiceLabel}) cannot go in the file, and no
            web app can manage that — your device generates that speech outside
            the page, where a website has no way to listen to it. Record your own
            voice to put words in the download.
          </p>
        )}
      </div>

      {fallbackNote && (
        <p
          role="status"
          className="rounded-2xl border border-[var(--border-strong)] bg-[var(--gold-soft)] px-4 py-3 text-[0.87rem] leading-relaxed text-ink"
        >
          {fallbackNote}
        </p>
      )}

      {stage.kind === 'error' && (
        <p
          role="alert"
          className="rounded-2xl border border-[var(--border-strong)] bg-[var(--gold-soft)] px-4 py-3 text-[0.87rem] leading-relaxed text-ink"
        >
          {stage.message}
        </p>
      )}

      {/*
        Two different waits, and only the second one has a number in it.

        Preparing used to borrow the percentage bar and sit at a fixed 2%,
        which is the picture of a render that has stalled on its first frame.
        It runs the indeterminate band instead until there is a real figure to
        show, so "working" and "stuck" stop looking the same.
      */}
      {busy && (
        <div>
          {stage.kind === 'preparing' ? (
            <div
              className="busy-track h-2 w-full rounded-pill bg-[var(--surface-sunken)] text-[var(--rose)]"
              role="progressbar"
              aria-label="Export progress"
            />
          ) : (
            <div
              className="h-2 w-full overflow-hidden rounded-pill bg-[var(--surface-sunken)]"
              role="progressbar"
              aria-label="Export progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={stage.percent}
            >
              <div
                className="h-full rounded-pill bg-[var(--rose)] transition-[width] duration-200"
                style={{ width: `${Math.max(2, stage.percent)}%` }}
              />
            </div>
          )}
          <p className="mt-2 text-[0.85rem] text-ink-muted">
            {stage.kind === 'preparing'
              ? 'Preparing the sound…'
              : `Rendering ${stage.percent}% — you can keep using the app`}
          </p>
        </div>
      )}

      {stage.kind === 'done' ? (
        <div className="rounded-[1.25rem] border border-[var(--sage)] bg-[var(--sage-soft)] p-4" role="status">
          <p className="flex items-center gap-2 text-[0.98rem] font-medium text-ink">
            <CheckIcon className="text-[1rem] text-[var(--sage)]" />
            Your {minutes} minute {stage.format.toUpperCase()} is ready
          </p>
          <p className="mt-1 text-[0.85rem] text-ink-muted">
            {formatEstimate(stage.file.size)} · {stage.filename}
          </p>
          <div className="mt-4 flex flex-wrap gap-3">
            <a
              href={stage.url}
              download={stage.filename}
              onClick={() => cue('tap')}
              className="inline-flex min-h-14 items-center justify-center gap-2 rounded-[1.25rem] border border-transparent bg-[var(--rose-deep)] px-6 text-[1.05rem] font-medium text-[var(--bg-0)] shadow-[0_6px_20px_-8px_var(--glow)]"
            >
              <DownloadIcon className="text-[0.95rem]" />
              Save the file
            </a>
            {/*
              Only where the device will actually take an audio file. On iOS
              this is the useful button of the two: a web app has no downloads
              folder there, and the share sheet puts the MP3 straight into
              Files, Voice Memos or a message.
            */}
            {canShareFiles([stage.file]) && (
              <Button
                variant="secondary"
                size="lg"
                onClick={() => void handOff(stage.file)}
                leading={<ShareIcon className="text-[0.95rem]" />}
              >
                Share
              </Button>
            )}
            <Button variant="secondary" size="lg" onClick={reset}>
              Make another
            </Button>
          </div>
          {shareNote && (
            <p className="mt-3 text-[0.85rem] text-ink-muted">{shareNote}</p>
          )}
        </div>
      ) : busy ? (
        <Button variant="secondary" block size="lg" onClick={cancel}>
          Cancel
        </Button>
      ) : (
        <Button
          variant="primary"
          block
          size="lg"
          disabled={!canExport}
          onClick={() => void start()}
          leading={<DownloadIcon className="text-[0.95rem]" />}
        >
          Create the audio file
        </Button>
      )}

      {!canExport && (
        <p className="type-meta">
          Record your voice, choose a background sound, or turn on a brainwave
          rhythm first.
        </p>
      )}
    </div>
  )
}

/** One line of the export manifest: included, or honestly marked as not. */
function ManifestRow({
  included,
  label,
  value,
}: {
  included: boolean
  label: string
  value: string
}) {
  return (
    <div className="flex items-start gap-3">
      <span
        aria-hidden="true"
        className={cx(
          'mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[0.6rem]',
          included
            ? 'bg-[var(--sage-soft)] text-[var(--sage)]'
            : 'border border-[var(--control-border)] text-ink-faint',
        )}
      >
        {included ? '✓' : '—'}
      </span>
      <dt className="w-16 shrink-0 text-ink-muted">{label}</dt>
      <dd className={cx('min-w-0 grow', included ? 'text-ink' : 'text-ink-muted')}>
        {value}
      </dd>
    </div>
  )
}
