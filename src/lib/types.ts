/** Shared domain types for Manifester. */

import type { RainCharacter } from './ambient'
import { DEFAULT_BRAINWAVE, type BrainwaveSettings } from './brainwaveAudio'

/** How the background sound layer is configured for a loop. */
export type SoundMode = 'off' | 'single' | 'playlist'

/** What happens when a playlist track finishes. */
export type RepeatMode = 'one' | 'all'

export interface SoundConfig {
  mode: SoundMode
  /** Track id used when `mode === 'single'`. */
  trackId: string | null
  /** Ordered track ids used when `mode === 'playlist'`. */
  playlist: string[]
  repeat: RepeatMode
  /** Density and brightness of Rain on Window, when that sound is chosen. */
  rainCharacter: RainCharacter
  /**
   * Generated ambiences playing *underneath* the main choice, all at once.
   *
   * The background used to be one sound at a time, and that is still what
   * `mode`, `trackId` and `playlist` describe. These are extra: rain under a
   * fire, a tide under a pad — the combinations nobody could reach before
   * because the whole layer shared a single level and a single slot.
   *
   * Built-in soundscape ids only. An imported file plays through the one
   * `HTMLAudioElement` this app owns, so files cannot be stacked; generated
   * ambiences are just audio nodes and can be.
   */
  layers: string[]
  /**
   * Each source's own level, by track id, 0–1.
   *
   * A trim under the master ambience volume rather than a replacement for it,
   * which is what makes the master a convenience and not a competitor: turning
   * everything down still turns everything down, and the balance between the
   * layers is preserved while it happens. Missing means 1 — a sound nobody has
   * touched plays at full level, so adding a layer is never silently silent.
   */
  levels: Record<string, number>
  /**
   * Sources currently muted, by track id.
   *
   * Separate from a level of zero on purpose: mute has to be reversible
   * without asking somebody to find the level they had before. See
   * `soundMixer.ts`.
   */
  muted: string[]
}

/** A background sound the user can pick. */
export interface TrackMeta {
  id: string
  name: string
  /** `builtin` tracks are generated live in the browser; `custom` are user files. */
  kind: 'builtin' | 'custom'
  /** Short line shown under the name in the Sounds tab. */
  description?: string
  mimeType?: string
  sizeBytes?: number
  durationSeconds?: number | null
  createdAt: number
}

/** Everything needed to recreate a listening session. */
export interface LoopSettings {
  /**
   * The headline choice.
   *
   * With the studio voice it names one specific person — `female_1` or
   * `male_1`, the same on every device. With a device voice it resolves to the
   * best-ranked voice of that style the device happens to have, which is what
   * it has always meant and why the two are worth telling apart.
   */
  voiceStyle: 'feminine' | 'masculine'
  /**
   * Who is reading: the app's own voice, or the platform's.
   *
   * `studio` is the default and is the same voice everywhere — it is
   * synthesised by this project's own service and cached as audio. `device`
   * is the browser's built-in speech, which differs on every phone and is also
   * what `studio` quietly falls back to when the service cannot be reached.
   */
  voiceSource: 'studio' | 'device'
  /**
   * Manual override for a device voice. When null, the ranked pick for
   * `voiceStyle` wins. Ignored entirely while `voiceSource` is `studio`.
   */
  voiceURI: string | null
  voiceName: string | null
  /**
   * A recording of the user's own voice, held in IndexedDB. Speech synthesis
   * cannot be captured by a browser, so this is what makes a real exported
   * audio file possible.
   */
  recordingId: string | null
  /** 0.5 – 1.6 */
  rate: number
  /** 0.5 – 1.5 */
  pitch: number
  /**
   * 0 – `MAX_VOICE_VOLUME` (see `speech.ts`), which is 1: the browser's own
   * ceiling on a spoken utterance, and so the app's. Some platforms ignore the
   * level entirely — see the README. A loop saved when this ran to 2 is brought
   * back into range by `normaliseSettings`.
   */
  voiceVolume: number
  /** 0 – `MAX_MUSIC_VOLUME` (see `audioBus.ts`). */
  musicVolume: number
  /** Silence between repetitions, in seconds. */
  repeatPauseSeconds: number
  /**
   * Whether the words begin again when they reach the end.
   *
   * Off means "read this to me": one pass, then the session completes by
   * itself, and `timerMinutes` is not consulted. On is the loop Manifester has
   * always been. A blank page in the editor starts with it off, because
   * reading something once is what a Read aloud button promises; everything
   * saved before this field existed was a loop and stays one — see
   * `normaliseSettings`, which reads a missing value as `true`.
   */
  repeat: boolean
  /** `null` means "keep going until I stop it". Only used when `repeat`. */
  timerMinutes: number | null
  sound: SoundConfig
  /**
   * The generated brainwave rhythm. Off by default, and independent of `sound`
   * so either layer can play without the other.
   */
  brainwave: BrainwaveSettings
}

/**
 * How a loop reached the library.
 *
 * `kept` means somebody pressed Save. `played` means the app captured it on
 * its way to the player, so words you actually listened to are never lost
 * just because you did not think to save them first. The two are told apart
 * everywhere they are shown: kept loops come first, and a played one is only
 * ever held for a while.
 */
export type LoopOrigin = 'kept' | 'played'

export interface SavedLoop extends LoopSettings {
  id: string
  title: string
  text: string
  createdAt: number
  updatedAt: number
  lastPlayedAt: number | null
  /**
   * See `LoopOrigin`. Loops written before plays were captured are `kept`,
   * because pressing Save was the only way they could have got there.
   */
  origin: LoopOrigin
}

/** The player's lifecycle. */
export type SessionStatus = 'idle' | 'playing' | 'paused' | 'complete'

/**
 * What a "hear it" button is doing.
 *
 * `loading` is the gap nobody sees coming: a studio line that is not already
 * on the device has to be synthesised, and that is a second or two of silence
 * between the press and the voice. Every control that offers a preview takes
 * this whole value rather than a `playing` boolean, so none of them can
 * quietly render that second as "idle".
 */
export type PreviewState = 'idle' | 'loading' | 'playing'

/**
 * Silent. Nothing plays under the voice until somebody chooses it; the track
 * id is kept so that turning sound on lands on Moon Garden rather than on an
 * empty picker. See `lib/quiet.ts`.
 */
export const DEFAULT_SOUND: SoundConfig = {
  mode: 'off',
  trackId: 'moon-garden',
  playlist: [],
  repeat: 'all',
  rainCharacter: 'steady',
  layers: [],
  levels: {},
  muted: [],
}

export const DEFAULT_SETTINGS: LoopSettings = {
  voiceStyle: 'feminine',
  voiceSource: 'studio',
  voiceURI: null,
  voiceName: null,
  recordingId: null,
  rate: 0.9,
  pitch: 1,
  // The voice is the point of the app, so it starts at the top.
  voiceVolume: 1,
  // Under the words from the first moment somebody turns it on.
  musicVolume: 0.3,
  repeatPauseSeconds: 3,
  repeat: true,
  timerMinutes: 10,
  sound: DEFAULT_SOUND,
  brainwave: DEFAULT_BRAINWAVE,
}

/** Roughly the largest file worth holding in browser storage. */
export const MAX_TRACK_BYTES = 40 * 1024 * 1024

export const TIMER_PRESETS: Array<{ label: string; minutes: number | null }> = [
  { label: '5 min', minutes: 5 },
  { label: '10 min', minutes: 10 },
  { label: '20 min', minutes: 20 },
  { label: '30 min', minutes: 30 },
  { label: 'Until I stop', minutes: null },
]
