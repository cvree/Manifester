/**
 * The playback session: what is being spoken, over what, and for how long.
 *
 * This provider owns the engines (voice, music, timer), the draft the Create
 * tab edits, and the live state the Player tab renders.
 */

import { setSessionBusy } from '../lib/appUpdate'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { findAmbientPreset } from '../lib/ambient'
import { MusicEngine, type TrackSource } from '../lib/audio'
import { AudioBus } from '../lib/audioBus'
import { configureBreath, setBreathActive } from '../lib/breathEngine'
import { liveBreathVoice } from '../lib/breathAudio'
import { sleepLevel } from '../lib/sleep'
import { setVoiceSpeaking } from '../lib/voiceFocus'
import { setCueDucking } from '../lib/feedback'
import { beat } from '../lib/heartbeat'
import {
  bindMediaControls,
  clearMediaSession,
  publishNowPlaying,
  setMediaPlaybackState,
  setMediaPosition,
} from '../lib/mediaSession'
import { useLibrary } from './LibraryProvider'
import { usePreferences } from './PreferencesProvider'
import {
  BrainwaveVoice,
  normaliseBrainwave,
  type BrainwaveSettings,
} from '../lib/brainwaveAudio'
import {
  autoTitle,
  loopToDraft,
  normaliseSettings,
  pickLaunchLoop,
  type Draft,
} from '../lib/loops'
import { loadStoredDraft, saveStoredDraft } from '../lib/draftStore'
import { ActiveTimeClock } from '../lib/sessionClock'
import { ClockStore, type ClockReading } from '../lib/clockStore'
import { soundPlaybackChanged } from '../lib/soundChoice'
import { soundtrack } from '../lib/soundtrack'
import {
  effectiveLevel,
  layersChanged,
  primarySourceId,
  withLayer,
  withLevel,
  withMuted,
  withoutLayer,
} from '../lib/soundMixer'
import {
  chunkText as splitIntoLines,
  clampVoiceVolume,
  isSpeechSupported,
  loadVoices,
} from '../lib/speech'
import { tts } from '../lib/tts'
import { voiceForStyle } from '../lib/tts/voices'
import { VOICE_SAMPLE } from '../lib/tts/knownPhrases'
import { VoiceLooper } from '../lib/voiceLoop'
import * as storage from '../lib/storage'
import { SessionTimer } from '../lib/timer'
import {
  DEFAULT_SETTINGS,
  type LoopSettings,
  type PreviewState,
  type SavedLoop,
  type SessionStatus,
  type SoundConfig,
} from '../lib/types'
import {
  rankVoices,
  resolveVoiceChoice,
  type RankedVoice,
} from '../lib/voiceRanking'

interface SessionSnapshot {
  status: SessionStatus
  title: string
  /*
   * The elapsed time, the countdown and the rest between passes are not here.
   * They change every second and almost nothing reads them, so they live in a
   * `ClockStore` of their own — see `useSessionClock`. Keeping them in this
   * object re-rendered every screen in the app once a second.
   */
  cycles: number
  chunkIndex: number
  chunkTotal: number
  /**
   * The exact words being spoken right now, straight from the voice engine.
   *
   * The player shows this rather than looking a line up by index. An index has
   * to be interpreted, and interpreting it wrongly is how the screen ended up
   * showing one thing while the voice said another.
   */
  chunkText: string
  trackName: string | null
  notice: string | null
  /**
   * How long this session was set to run, or `null` for an open-ended one.
   *
   * Held rather than derived from the clock's remaining seconds, because the
   * only other way to know it is elapsed + remaining, and those two are
   * counted by different clocks — a total assembled from them wobbles by a
   * second every tick, which is invisible in the app and very visible on a
   * lock-screen progress bar drawn against it.
   */
  timerSeconds: number | null
  /**
   * True while a line is being waited on — for long enough to be a wait.
   *
   * Not the raw "the voice is busy" flag, which is true for the millisecond a
   * cached line takes and would flicker a label on and off at the top of every
   * pass. This is that flag held for most of a second before it is believed,
   * and it is dropped the instant the line arrives. What survives it is the one
   * case worth a word on screen: the first time somebody plays words nobody has
   * ever played, on a device making them itself. See
   * `VOICE_WAIT_VISIBLE_AFTER_MS`, and `useWarmVoice` for the work that makes
   * even that rare.
   */
  voicePreparing: boolean
  /**
   * True for a session with nothing to say.
   *
   * Manifester with no words in it is a breathwork app, and this is what says
   * so: the breath, the room, the ambience, the rhythm, the timer and the
   * clock all run exactly as they always do, and the voice loop is simply
   * never started. It is a fact about the *session* rather than about the
   * draft, because the player has to keep telling the truth after somebody
   * types their first word mid-practice — the session they are in is still the
   * one they started, and it still has no voice in it.
   */
  breathOnly: boolean
  /**
   * Sleep mode, while it is on: how long the sleep timer was set for. The time
   * left is on the clock, as `remainingSeconds`, like any other timer.
   */
  sleep: { totalMs: number } | null
}

interface SessionContextValue {
  ready: boolean
  draft: Draft
  updateDraft: (patch: Partial<Omit<Draft, 'settings'>>) => void
  updateSettings: (patch: Partial<LoopSettings>) => void
  loadIntoDraft: (loop: SavedLoop) => void
  resetDraft: () => void

  /** Every device voice, best first. */
  voices: RankedVoice[]
  voicesReady: boolean
  speechSupported: boolean
  /** The voice that the current style setting resolves to. */
  resolvedDeviceVoice: RankedVoice | null

  /** Speak a short sample with whatever voice the settings resolve to. */
  previewVoice: (style?: 'feminine' | 'masculine', text?: string) => void
  stopPreview: () => void
  previewState: PreviewState

  session: SessionSnapshot
  /**
   * The per-second numbers, as a store rather than as state. Stable for the
   * life of the app; read it with `useSessionClock`.
   */
  clock: ClockStore
  /**
   * Opens the audio hardware from inside a user gesture. The Start button
   * animates for a beat before it navigates, and by then the tap is over as
   * far as Safari is concerned — so the unlock has to happen first.
   */
  /**
   * Open the audio from inside a press. Pass `'session'` when the press is
   * about to start a session: the music then stays silent from the very first
   * moment unless the person asked for music during sessions.
   */
  prime: (intent?: 'session') => void
  start: (source?: SavedLoop) => void
  pause: () => void
  resume: () => void
  stop: () => void
  dismissNotice: () => void

  /** Live volume/rate changes that apply without restarting the session. */
  setLiveVoiceVolume: (value: number) => void
  setLiveMusicVolume: (value: number) => void
  setLiveRate: (value: number) => void
  setLivePitch: (value: number) => void
  /**
   * Change who is reading, mid-session, without restarting it.
   *
   * `voiceURI` of `null` means "the best voice of this style on this device",
   * which is the same question `start` asks — so it is resolved here rather
   * than handed to the speech loop unanswered.
   */
  setLiveVoice: (patch: {
    voiceURI: string | null
    voiceName: string | null
    voiceStyle?: LoopSettings['voiceStyle']
    voiceSource?: LoopSettings['voiceSource']
  }) => void
  /** Change the brainwave rhythm, taking effect at once during a session. */
  setBrainwave: (patch: Partial<BrainwaveSettings>) => void
  /**
   * Change the background sound mid-session.
   *
   * The whole point of this one is that it does not restart anything: a
   * different soundscape crossfades in under the words, and the voice, the
   * clock, the breath and the pass counter carry straight on. Off is a fade
   * out, not a stop.
   */
  setLiveSound: (patch: Partial<SoundConfig>) => void

  /* ── The mixer ── */

  /**
   * One background source's own level, applied to the running graph now.
   *
   * Separate from `setLiveSound` on purpose. That one asks "has the *audio*
   * changed?" and rebuilds a queue when the answer is yes; a level is a ramp on
   * a gain node that already exists, and putting it through the same path would
   * mean a fader that restarts the rain it is adjusting.
   */
  setLayerLevel: (id: string, level: number) => void
  setLayerMuted: (id: string, muted: boolean) => void
  /** Stack a generated ambience under the main sound, or take it back out. */
  setLayerEnabled: (id: string, enabled: boolean) => void

  /* ── Sleep ── */

  /**
   * Fall asleep to this: everything plays for a while, then fades so slowly
   * nobody notices, then the session ends itself. Starts a session if none is
   * running. See `lib/sleep`.
   */
  startSleep: (minutes: number, source?: SavedLoop) => void
  /** Add time to the sleep timer. Anything already faded comes back gently. */
  extendSleep: (minutes: number) => void
  /** Stay awake: the session carries on, open-ended, at full level. */
  cancelSleep: () => void
}

const SessionContext = createContext<SessionContextValue | null>(null)

/**
 * How long the voice may be busy before the screen mentions it.
 *
 * Not a debounce for its own sake: it is the line between a pause and a wait.
 * A line that is already in memory is answered in under a millisecond, and a
 * line being fetched over a warm connection in a few tens of them — announcing
 * either is a label that appears and disappears before it can be read, which is
 * the flicker this exists to remove. Anything still unanswered after this has
 * become something somebody is actually waiting on, and is worth saying.
 *
 * Set past the 420 ms of settling silence the loop holds before its first word,
 * so an opening that is merely settling never says anything about itself — and
 * well inside the seconds a genuinely cold on-device synthesis takes, so a real
 * wait is still named while somebody is still waiting on it.
 */
const VOICE_WAIT_VISIBLE_AFTER_MS = 900

/**
 * How long something switched off or on by a tap takes to leave or arrive.
 *
 * The long fades in the audio engines are for a session beginning and ending,
 * where a sound arriving as weather is the point. A person pressing a switch
 * is asking a question, and an answer that takes two seconds to be audible
 * reads as the switch not working. A third of a second is still a fade — no
 * click, no cut — but it is heard as the press.
 */
const QUICK_FADE_SECONDS = 0.35

/** How fast a faded sleep level comes back up, in full-scale per second. */
const SLEEP_RISE_PER_SECOND = 0.15

const EMPTY_SESSION: SessionSnapshot = {
  status: 'idle',
  title: '',
  cycles: 0,
  chunkIndex: 0,
  chunkTotal: 0,
  chunkText: '',
  trackName: null,
  notice: null,
  timerSeconds: null,
  voicePreparing: false,
  breathOnly: false,
  sleep: null,
}

/**
 * A blank loop.
 *
 * Silent to begin with, which is a deliberate reversal. A bed of ambience
 * under the first thing somebody ever hears sounds generous and is not: it
 * covers the voice they are still deciding whether they trust, it makes the
 * one control that answers back — pressing a sound and hearing it — look like
 * a thing that was already decided for them, and it is the setting most likely
 * to be wrong for somebody putting an earbud in on a train. Silence is the
 * honest default and every sound is one tap away from it, in the welcome flow
 * and in Sounds.
 *
 * `trackId` is kept rather than cleared, so the moment somebody turns sound
 * on they land on Moon Garden instead of on an empty player.
 */
function newDraft(): Draft {
  return {
    id: null,
    title: '',
    text: '',
    settings: {
      ...DEFAULT_SETTINGS,
      // A blank page is read once unless somebody asks for more. See `repeat`.
      repeat: false,
      sound: { ...DEFAULT_SETTINGS.sound, mode: 'off' },
      brainwave: { ...DEFAULT_SETTINGS.brainwave },
    },
  }
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const { preferences, update: updatePreferences } = usePreferences()
  const {
    loops,
    ready: libraryReady,
    recordPlay,
    recordListening,
  } = useLibrary()
  const [draft, setDraft] = useState<Draft>(newDraft)

  /*
   * The draft as it stands *now*, for `start()`.
   *
   * Several screens do the same two things in one gesture: write something
   * into the draft, then start a session on it a tick later — the daily
   * reading's "Loop this now", the care plan's breath, the welcome flow's
   * final press. Reading `draft` from the closure makes that a race the
   * caller cannot win: the callback they are holding was created before their
   * own `updateDraft`, so it starts a session on the draft as it was *before*
   * the line they just wrote into it, and a horoscope's line quietly becomes
   * a wordless breathing session.
   *
   * A ref assigned during render is the whole fix. It is the current value by
   * the time any callback runs, `start` no longer changes identity every time
   * a character is typed, and the screens that queue-then-start work by
   * construction rather than by timing.
   */
  const draftRef = useRef(draft)
  draftRef.current = draft
  const preferencesRef = useRef(preferences)
  preferencesRef.current = preferences
  const [ready, setReady] = useState(false)
  const [voices, setVoices] = useState<RankedVoice[]>([])
  const [voicesReady, setVoicesReady] = useState(false)
  const [session, setSession] = useState<SessionSnapshot>(EMPTY_SESSION)
  const [clock] = useState(() => new ClockStore())
  const [previewState, setPreviewState] =
    useState<SessionContextValue['previewState']>('idle')

  const busRef = useRef<AudioBus | null>(null)
  const speechRef = useRef<VoiceLooper | null>(null)
  const musicRef = useRef<MusicEngine | null>(null)
  const brainwaveRef = useRef<BrainwaveVoice | null>(null)
  const timerRef = useRef<SessionTimer | null>(null)
  const sleepTimerRef = useRef<SessionTimer | null>(null)
  /**
   * The sleep fade, as the level everything is multiplied by.
   *
   * `target` is where the curve says it should be; `applied` is where it is.
   * Going down they are the same thing — the curve is already slower than
   * anybody can hear. Coming back up, after "+15 min" or "stay awake", the
   * applied level climbs at a fixed gentle rate rather than jumping, so the
   * room returns over several seconds rather than all at once.
   */
  const sleepScaleRef = useRef({ target: 1, applied: 1, driver: null as number | null })
  const elapsedRef = useRef<{ clock: ActiveTimeClock; interval: number | null }>({
    clock: new ActiveTimeClock(),
    interval: null,
  })
  const listeningRef = useRef({
    recordedSeconds: 0,
    counted: false,
    startedAt: 0,
  })
  const statusRef = useRef<SessionStatus>('idle')
  const draftTouchedRef = useRef(false)
  /**
   * True between `start()` and `finish()`. Generated sound is only ever touched
   * while this holds, which is what guarantees nothing reaches for the audio
   * hardware outside a real tap — including on first load.
   */
  const liveRef = useRef(false)
  /**
   * Bumped on every live sound change, so a slow one cannot land after a
   * later, faster one. An imported track is fetched from IndexedDB; a
   * generated ambience is not.
   */
  const soundGenerationRef = useRef(0)
  /**
   * A sound chosen while the session was paused, waiting for the resume that
   * is allowed to make a noise.
   */
  const pendingSoundRef = useRef(false)
  const wakeLockRef = useRef<WakeLockSentinel | null>(null)
  /**
   * Whether the screen is currently *saying* the voice is busy.
   *
   * Held beside the session snapshot rather than read out of it, because the
   * subscription that keeps it is created once and would otherwise close over
   * the first value it ever saw. See `VOICE_WAIT_VISIBLE_AFTER_MS`.
   */
  const preparingRef = useRef(false)

  const speechSupported = useMemo(isSpeechSupported, [])

  if (!busRef.current) busRef.current = new AudioBus()
  if (!speechRef.current) speechRef.current = new VoiceLooper()
  /*
   * The voice plays through the app's own audio graph now, so it needs the
   * app's own `AudioContext` — the same one the ambience and the breath cues
   * use. One context per page is not a tidiness preference: on iOS a second
   * one is a second thing that can be interrupted, suspended, and left quietly
   * not running, and `AudioBus` already carries every workaround for keeping
   * one alive. Attaching is idempotent.
   */
  tts.attach(busRef.current)
  // And so does the soundtrack, for the same reason and on the same terms: one
  // context, one set of interruption workarounds, one thing to keep alive.
  soundtrack.attach(busRef.current)
  if (!musicRef.current) musicRef.current = new MusicEngine(busRef.current)
  if (!brainwaveRef.current) brainwaveRef.current = new BrainwaveVoice(busRef.current)
  if (!timerRef.current) timerRef.current = new SessionTimer()
  if (!sleepTimerRef.current) sleepTimerRef.current = new SessionTimer()

  /* ── Voices ── */

  /*
   * Bring the on-device studio voice back, if this device has one.
   *
   * Nothing is downloaded here — see `watchStudioVoice`, which only re-opens
   * files that are already on disk. Doing it from the provider rather than
   * from the voice module means exactly one worker exists no matter how many
   * screens ask about it, and none exists at all in a test that never mounts
   * the app.
   */
  useEffect(() => tts.watchStudioVoice(), [])

  useEffect(() => {
    let cancelled = false

    async function pull() {
      const list = await loadVoices()
      if (cancelled) return
      const ranked = rankVoices(list)
      // The device voices are now the emergency fallback rather than the main
      // event, so they are handed to the voice layer rather than to a speech
      // loop — but they are still loaded exactly as eagerly, because the one
      // moment they are needed is the moment something else has failed.
      tts.setDeviceVoices(list, ranked)
      setVoices(ranked)
      setVoicesReady(true)
    }

    void pull()

    // Some platforms populate the list well after first paint.
    const synth = typeof window !== 'undefined' ? window.speechSynthesis : undefined
    const onChange = () => void pull()
    synth?.addEventListener?.('voiceschanged', onChange)

    return () => {
      cancelled = true
      synth?.removeEventListener?.('voiceschanged', onChange)
    }
  }, [])

  /**
   * The device voice this style setting actually lands on.
   *
   * `resolveVoiceChoice` rather than a hand-rolled lookup, because the two
   * halves of the answer are easy to get subtly wrong in different places: an
   * exact choice that is still installed always wins, and everything else —
   * including a saved voice that has since been uninstalled — falls to the
   * best voice *in the language of the words*, never to whatever ranks first
   * on a phone whose interface is in another language.
   */
  const resolvedDeviceVoice = useMemo(
    () =>
      resolveVoiceChoice(
        voices,
        draft.settings.voiceURI,
        draft.settings.voiceStyle,
      ),
    [voices, draft.settings.voiceURI, draft.settings.voiceStyle],
  )

  /* ── Restore the returning user's last loop ── */

  useEffect(() => {
    if (!libraryReady || ready) return
    let cancelled = false
    void storage.loadLastSettings().then((saved) => {
      if (cancelled) return
      const last = pickLaunchLoop(loops)
      // Words that were on the page when it last closed come first: they are
      // the one thing here that exists nowhere else. See `draftStore`.
      const kept = loadStoredDraft()
      setDraft((current) => {
        if (draftTouchedRef.current) return current
        if (kept) return kept
        if (last) return loopToDraft(last)
        return saved
          ? {
              ...current,
              settings: normaliseSettings({ ...current.settings, ...saved }),
            }
          : current
      })
      setReady(true)
    })
    return () => {
      cancelled = true
    }
  }, [libraryReady, loops, ready])

  /* ── Draft editing ── */

  /*
   * Keep the page through a refresh.
   *
   * A moment after each change rather than on every keystroke, and once more —
   * synchronously — as the page is hidden, which is the write that survives a
   * phone reclaiming the tab. Nothing is written until the stored draft has
   * been read back, or the blank page of a fresh load would overwrite it.
   */
  useEffect(() => {
    if (!ready) return
    const flush = () => saveStoredDraft(draftRef.current)
    const timeout = window.setTimeout(flush, 400)
    return () => window.clearTimeout(timeout)
  }, [draft, ready])

  useEffect(() => {
    if (!ready) return
    const flush = () => saveStoredDraft(draftRef.current)
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush()
    }
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('pagehide', flush)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [ready])

  const updateDraft = useCallback<SessionContextValue['updateDraft']>((patch) => {
    draftTouchedRef.current = true
    setDraft((current) => ({ ...current, ...patch }))
  }, [])

  const updateSettings = useCallback<SessionContextValue['updateSettings']>(
    (patch) => {
      draftTouchedRef.current = true
      setDraft((current) => {
        const settings: LoopSettings = {
          ...current.settings,
          ...patch,
          sound: patch.sound
            ? { ...current.settings.sound, ...patch.sound }
            : current.settings.sound,
        }
        void storage.saveLastSettings(settings)
        return { ...current, settings }
      })
    },
    [],
  )

  const loadIntoDraft = useCallback((loop: SavedLoop) => {
    draftTouchedRef.current = true
    setDraft(loopToDraft(loop))
  }, [])

  const resetDraft = useCallback(() => {
    draftTouchedRef.current = true
    setDraft(newDraft())
  }, [])

  /* ── Voice preview ── */

  /**
   * Put the audio route down again once a preview has finished with it.
   *
   * Opening the hardware for one auditioned line claims the same media route a
   * session does — see `AudioBus.standDown` — and on iOS a claimed route is a
   * lock-screen widget, so previewing one line and putting the phone down used
   * to leave a widget sitting there over nothing. A session is the one thing
   * allowed to keep the route: this asks first, so a preview played *over* a
   * paused session cannot take it away from the session it is playing over.
   */
  const settleRoute = useCallback(() => {
    if (statusRef.current === 'playing' || statusRef.current === 'paused') return
    busRef.current?.standDown()
  }, [])

  /**
   * Hear the voice, now.
   *
   * The one place in the app where somebody is waiting on a single line rather
   * than listening to a session, which is why it is also the one place with a
   * visible loading state: a studio line that has to be synthesised takes a
   * moment the first time, and a button that says nothing for a second reads
   * as a button that did not work.
   *
   * Reached from a tap, so the hardware is opened here rather than assumed.
   */
  const previewVoice = useCallback(
    (style?: 'feminine' | 'masculine', text?: string) => {
      const settings = draft.settings
      const wantedStyle = style ?? settings.voiceStyle
      const sample = text?.trim() || VOICE_SAMPLE

      busRef.current?.ensure()
      tts.unlock()

      setPreviewState('loading')
      void tts
        .speak(sample.length > 180 ? `${sample.slice(0, 180)}…` : sample, {
          voice: voiceForStyle(wantedStyle),
          speed: settings.rate,
          pitch: settings.pitch,
          volume: settings.voiceVolume,
          prefer: settings.voiceSource === 'device' ? 'device' : 'studio',
          // An explicitly chosen device voice is only honoured when the person
          // is auditioning that voice, not when they are comparing the two
          // studio ones from the style cards.
          deviceVoiceURI: style ? null : settings.voiceURI,
          onStart: () => setPreviewState('playing'),
        })
        .then(() => {
          setPreviewState('idle')
          settleRoute()
        })
        .catch(() => {
          setPreviewState('idle')
          settleRoute()
        })
    },
    [draft.settings, settleRoute],
  )

  const stopPreview = useCallback(() => {
    tts.stop()
    setPreviewState('idle')
    settleRoute()
  }, [settleRoute])

  /* ── What the voice is doing, for the player's status line ── */

  useEffect(() => {
    let announce: number | null = null
    const clearAnnounce = () => {
      if (announce != null) {
        window.clearTimeout(announce)
        announce = null
      }
    }

    const unsubscribe = tts.subscribe((status) => {
      /*
       * A wait is only worth saying out loud once it has become a wait.
       *
       * The flag underneath is true from the instant a line is asked for, and
       * most lines are answered from memory in less than a millisecond — so
       * repeating it straight to the screen meant "Preparing the voice…"
       * flickering on at the top of every pass and off again before it could
       * be read. A label nobody can finish reading is not information; it is
       * the interface looking busy while doing something instant.
       *
       * So the claim is held for a moment before it is believed. Shorter than
       * the settling silence before the first word, so a real wait is still
       * named while somebody is waiting on it, and comfortably longer than any
       * cached line takes — which, now that the whole loop is warmed before
       * play, is very nearly all of them. Going quiet is never delayed: the
       * moment a line is ready the label is gone.
       */
      if (status.loading) {
        if (announce == null && !preparingRef.current) {
          announce = window.setTimeout(() => {
            announce = null
            preparingRef.current = true
            setSession((current) =>
              current.voicePreparing
                ? current
                : { ...current, voicePreparing: true },
            )
          }, VOICE_WAIT_VISIBLE_AFTER_MS) as unknown as number
        }
      } else {
        clearAnnounce()
        if (preparingRef.current) {
          preparingRef.current = false
          setSession((current) =>
            current.voicePreparing
              ? { ...current, voicePreparing: false }
              : current,
          )
        }
      }

      /*
       * And the music steps back under the words.
       *
       * Driven by the utterance rather than by the session — unlike the
       * interface cues two blocks down — because this one is loud enough for
       * the difference to matter: a bed of music at a steady level under a
       * spoken affirmation is exactly the thing that makes the affirmation
       * harder to hear. The soundtrack holds the duck through the gaps
       * between phrases so it cannot flutter; see `DUCK_HOLD_MS`.
       */
      soundtrack.setDucked(status.speaking)
      // And so does everything else: background, rhythm, imports, breath.
      setVoiceSpeaking(status.speaking)
    })

    return () => {
      clearAnnounce()
      unsubscribe()
    }
  }, [])

  /*
   * Step the interface cues back while a session is running.
   *
   * A cue is punctuation around the words, never over them. It is already an
   * order of magnitude below a spoken line — see `cueSounds.ts` — and while
   * somebody is actually listening it goes further down still, so adjusting a
   * fader mid-session is felt rather than heard. The signal is the session
   * rather than the utterance on purpose: it is stable across the gaps between
   * lines, and a cue that ducked and un-ducked every four seconds would be
   * more noticeable than one that simply stayed quiet.
   */
  useEffect(() => {
    setCueDucking(session.status === 'playing')
    return () => setCueDucking(false)
  }, [session.status])

  /*
   * A locked phone under a running session is somebody listening with their
   * eyes shut, and a hidden tab with nothing running is a tab they left. The
   * soundtrack treats the two completely differently, and this is how it knows
   * which one it is looking at.
   */
  useEffect(() => {
    soundtrack.setListening(session.status === 'playing')
    // And the app's updater, which must not reload a page someone is using.
    setSessionBusy(session.status === 'playing' || session.status === 'paused')
  }, [session.status])

  /* ── Screen wake lock: speech stops when a phone sleeps ── */

  const requestWakeLock = useCallback(async () => {
    // Gamer mode: the game is what is keeping the screen on, not this tab.
    if (preferencesRef.current.gamerMode) return
    try {
      if ('wakeLock' in navigator) {
        wakeLockRef.current = await navigator.wakeLock.request('screen')
      }
    } catch {
      /* Denied or unsupported — the session still runs, the screen may dim. */
    }
  }, [])

  const releaseWakeLock = useCallback(() => {
    void wakeLockRef.current?.release().catch(() => undefined)
    wakeLockRef.current = null
  }, [])

  /* ── Active listening clock and persistent total ── */

  const flushListening = useCallback(
    (now = Date.now()) => {
      const total = Math.floor(elapsedRef.current.clock.elapsedSeconds(now))
      const state = listeningRef.current
      const delta = Math.max(0, total - state.recordedSeconds)
      if (delta <= 0) return
      const countSession = !state.counted && total >= 1
      recordListening(delta, countSession, state.startedAt || now)
      state.recordedSeconds = total
      if (countSession) state.counted = true
    },
    [recordListening],
  )

  const clearElapsedInterval = useCallback(() => {
    const state = elapsedRef.current
    if (state.interval != null) {
      clearInterval(state.interval)
      state.interval = null
    }
  }, [])

  const startElapsed = useCallback(
    (reset = false) => {
      const now = Date.now()
      const state = elapsedRef.current
      if (reset) state.clock.start(now)
      else state.clock.resume(now)
      clearElapsedInterval()
      state.interval = window.setInterval(() => {
        const tickAt = Date.now()
        const elapsedSeconds = Math.floor(state.clock.elapsedSeconds(tickAt))
        const remaining = speechRef.current?.delayRemainingSeconds ?? null
        const delayRemaining = remaining == null ? null : Math.ceil(remaining)
        /*
         * Four ticks a second, and three of them change nothing a person can
         * see. The store only tells its subscribers when a whole second moves,
         * and its subscribers are the clock readouts alone — React state, and
         * with it the rest of the app, never hears about the tick at all.
         */
        if (statusRef.current === 'playing') {
          clock.set({ elapsedSeconds, delayRemaining })
        }
        if (elapsedSeconds - listeningRef.current.recordedSeconds >= 5) {
          flushListening(tickAt)
        }
      }, 250)
    },
    [clearElapsedInterval, clock, flushListening],
  )

  const pauseElapsed = useCallback(() => {
    const now = Date.now()
    const state = elapsedRef.current
    state.clock.pause(now)
    clearElapsedInterval()
    clock.set({ elapsedSeconds: state.clock.elapsedSeconds(now) })
    flushListening(now)
  }, [clearElapsedInterval, clock, flushListening])

  const stopElapsed = useCallback(() => {
    pauseElapsed()
    elapsedRef.current.clock.reset()
  }, [pauseElapsed])

  /* ── The background sound, while a session is running ── */

  /**
   * Put a sound configuration through the engine without disturbing anything
   * else.
   *
   * `play` fades the outgoing ambience out as the incoming one rises, so this
   * is heard as a change of weather rather than as a restart: the voice, the
   * clock, the breath and the timer never learn that it happened.
   */
  const applyLiveSound = useCallback((settings: LoopSettings) => {
    const music = musicRef.current
    if (!music) return

    // Synchronously, while the tap that got us here is still a tap: iOS will
    // not open a media element outside one.
    music.unlock()

    // The stacked layers are independent of the main choice, so they are
    // brought into line whether or not the main choice is silence — turning
    // the primary sound off leaves rain under the words if that is what
    // somebody built.
    music.setLayers(settings.sound.layers, (id) =>
      effectiveLevel(settings.sound, id),
    )

    if (settings.sound.mode === 'off') {
      // Only the main sound. Anything stacked underneath keeps playing —
      // "no background sound" is a choice about one row of the mixer, not a
      // switch that silently empties the others.
      music.stopPrimary(QUICK_FADE_SECONDS * 1000)
      return
    }

    const generation = soundGenerationRef.current + 1
    soundGenerationRef.current = generation

    void resolveTrackSources(settings).then((sources) => {
      // A third choice made while the second was still being read out of
      // IndexedDB must not arrive after it.
      if (!liveRef.current || generation !== soundGenerationRef.current) return
      if (sources.length > 0) {
        void music.play(sources, settings.sound.repeat)
        // The queue was just rebuilt, so the primary gain is new: put the
        // stored level back on it before the ambience finishes fading in.
        music.setPrimaryLevel(primaryLevelFor(settings.sound))
      } else music.stopPrimary(QUICK_FADE_SECONDS * 1000)
    })
  }, [])

  /**
   * Put every level in the mix onto the engine, without touching what plays.
   *
   * Called after each fader move. Every one of them is a short ramp on a gain
   * that already exists, so this is safe to call as fast as a finger can
   * generate events — which is exactly the property a draggable mixer needs.
   */
  const applyMixLevels = useCallback((sound: SoundConfig) => {
    const music = musicRef.current
    if (!music) return
    music.setPrimaryLevel(primaryLevelFor(sound))
    for (const id of sound.layers) {
      music.setLayerLevel(id, effectiveLevel(sound, id))
    }
  }, [])

  /* ── Sleep: the level everything is multiplied by ── */

  /** Whether a sleep timer is set, as a ref for the callbacks that ask. */
  const sleepTotalRef = useRef(0)
  /** True only inside the sleep timer's own ending. See `finish`. */
  const sleepEndingRef = useRef(false)

  /**
   * Put one sleep level onto every sound this app makes.
   *
   * Through the same setters the faders use, so nothing is rebuilt: the voice
   * is re-optioned, the generated mix and the soundtrack are ramped, the
   * breath sound is re-levelled. The stored settings are never touched — this
   * multiplies what the engines are told, and putting it back to 1 restores
   * exactly the balance somebody chose.
   */
  const pushSleepScale = useCallback((scale: number) => {
    const settings = draftRef.current.settings
    const prefs = preferencesRef.current
    speechRef.current?.updateOptions({
      volume: clampVoiceVolume(settings.voiceVolume) * scale,
    })
    musicRef.current?.setVolume(settings.musicVolume * scale)
    soundtrack.setLevel(prefs.musicVolume * scale)
    liveBreathVoice()?.setVolume(prefs.breathSoundVolume * scale)
  }, [])

  /**
   * Move the sleep level towards `target`.
   *
   * Down: at once, because the curve asking for it is already slower than
   * hearing. Up: never at once. A level coming back after "+15 min" or "stay
   * awake" climbs at `SLEEP_RISE_PER_SECOND`, so a person who has half woken
   * to add time is not then woken the rest of the way by the room jumping.
   */
  const stepSleepScale = useCallback(
    (target: number) => {
      const state = sleepScaleRef.current
      state.target = target
      if (target <= state.applied) {
        if (state.applied - target > 0.0005 || (target === 0 && state.applied !== 0)) {
          state.applied = target
          pushSleepScale(target)
        }
        return
      }
      if (state.driver != null) return
      let last = performance.now()
      state.driver = window.setInterval(() => {
        const now = performance.now()
        const seconds = Math.max(0, (now - last) / 1000)
        last = now
        const next = Math.min(
          state.target,
          state.applied + SLEEP_RISE_PER_SECOND * seconds,
        )
        state.applied = next
        pushSleepScale(next)
        if (next >= state.target && state.driver != null) {
          window.clearInterval(state.driver)
          state.driver = null
        }
      }, 100)
    },
    [pushSleepScale],
  )

  /** Straight back to full, for a session that has ended or is starting. */
  const resetSleepScale = useCallback(() => {
    const state = sleepScaleRef.current
    if (state.driver != null) window.clearInterval(state.driver)
    state.driver = null
    const wasDimmed = state.applied !== 1
    state.target = 1
    state.applied = 1
    if (wasDimmed) pushSleepScale(1)
  }, [pushSleepScale])

  /* ── Stop ── */

  const finish = useCallback(
    (status: SessionStatus, notice: string | null) => {
      statusRef.current = status
      speechRef.current?.stop()
      musicRef.current?.stop()
      brainwaveRef.current?.stop()
      timerRef.current?.stop()
      sleepTimerRef.current?.stop()
      sleepTotalRef.current = 0
      /*
       * A session ended any way but by falling asleep goes back to full. One
       * that ended *by* falling asleep keeps the soundtrack at the silence it
       * faded to — the music outlives sessions, and the one thing it must not
       * do is come back up in a dark room the moment the words stop. The next
       * session, or the music's own controls, put it back.
       */
      if (!sleepEndingRef.current) resetSleepScale()
      /*
       * And let the audio route go with the session that was using it.
       *
       * Pausing did this and stopping did not, which is how a finished
       * practice left an iPhone holding a lock-screen media widget for the
       * rest of the afternoon: the silent track that keeps this app's mix off
       * the ringer channel goes on playing until something says otherwise, and
       * nothing did. `suspend()` is the right verb rather than a bare release
       * because it already knows the one case where the route has to stay —
       * the soundtrack playing on over a session that has ended — and holds it
       * open for exactly that. Anything that wants the bus back calls
       * `ensure()` first, which every entry point here already does.
       */
      busRef.current?.suspend()
      liveRef.current = false
      pendingSoundRef.current = false
      stopElapsed()
      listeningRef.current = {
        recordedSeconds: 0,
        counted: false,
        startedAt: 0,
      }
      releaseWakeLock()
      clock.set({
        remainingSeconds: status === 'complete' ? 0 : null,
        delayRemaining: null,
      })
      setSession((current) => ({
        ...current,
        status,
        trackName: null,
        notice,
        sleep: null,
        timerSeconds: current.sleep ? null : current.timerSeconds,
      }))
    },
    [clock, releaseWakeLock, resetSleepScale, stopElapsed],
  )

  const stop = useCallback(() => finish('idle', null), [finish])

  /* ── Start ── */

  const prime = useCallback((intent?: 'session') => {
    busRef.current?.ensure()
    musicRef.current?.unlock()
    // Opens the audio path for the voice and asks the speech service whether
    // it is there, so the first line does not spend a round trip finding out.
    tts.unlock()
    /*
     * And this is the press the soundtrack has been waiting for.
     *
     * Every route reaches `prime()` from a real gesture — Begin, play, a
     * previewed line — which is exactly the permission a browser requires and
     * exactly the moment somebody has asked the app to do something. Until one
     * of them happens the music does not exist, which is the whole of the "no
     * audio on page load" promise.
     *
     * A press that starts a session says so first, so the music never gets
     * as far as fetching the piece for the screen being left: during a session
     * nothing plays under the voice unless somebody turned it on. See
     * `sessionMusic` in `PreferencesProvider`.
     */
    if (intent === 'session' && !preferencesRef.current.sessionMusic) {
      soundtrack.setScene('silent')
    }
    soundtrack.begin()
  }, [])

  const start = useCallback(
    (source?: SavedLoop) => {
      const bus = busRef.current
      const music = musicRef.current
      const speech = speechRef.current
      const timer = timerRef.current
      if (!bus || !music || !speech || !timer) return

      if (liveRef.current) finish('idle', null)

      const current = draftRef.current
      const settings: LoopSettings = source
        ? normaliseSettings(source)
        : current.settings
      const text = source ? source.text : current.text
      /*
       * Nothing to say.
       *
       * The same question the voice loop asks itself — it is `chunkText` that
       * decides what counts as a line, so asking anything else here would let
       * the two disagree about a draft made entirely of whitespace and
       * punctuation. Everything below is then written so that a wordless
       * session is a real one: the breath, the room, the ambience, the rhythm,
       * the timer, the wake lock and the listening clock all run, and only the
       * voice is left out. That is Manifester as a breathwork practice, and it
       * is one branch rather than a second player.
       */
      const breathOnly = splitIntoLines(text).length === 0
      /*
       * The same name the library will file it under, rather than "Untitled
       * loop" on the player and something better on the card.
       */
      const title =
        (source ? source.title : current.title).trim() ||
        (breathOnly ? 'Breathwork' : autoTitle(text))

      /*
       * Read once, or loop. Without words there is nothing to reach the end
       * of, so a breath-only session is always the timed kind.
       */
      const repeat = settings.repeat || breathOnly
      const timerMinutes = repeat ? settings.timerMinutes : null

      resetSleepScale()

      // Reach for audio permission while we are still inside the tap.
      bus.ensure()
      bus.beginGentleStart()
      music.unlock()
      tts.unlock()

      // A breath-only session has no voice to start and nothing for it to say;
      // `speech.start` would decline it and post "Add some words first", which
      // is exactly the wrong thing to tell somebody who came here to breathe.
      const started =
        breathOnly ||
        speech.start(
          {
            text,
            voice: voiceForStyle(settings.voiceStyle),
            preferDevice: settings.voiceSource === 'device',
            deviceVoiceURI:
              resolveVoiceChoice(voices, settings.voiceURI, settings.voiceStyle)
                ?.voiceURI ?? null,
            rate: settings.rate,
            pitch: settings.pitch,
            volume: settings.voiceVolume,
            repeatPauseMs: settings.repeatPauseSeconds * 1000,
            initialDelayMs: 420,
            loop: repeat,
          },
          {
            onChunk: (chunkIndex, chunkTotal, chunkText) =>
              setSession((current) => ({
                ...current,
                chunkIndex,
                chunkTotal,
                chunkText,
              })),
            onCycle: (cycles) => setSession((current) => ({ ...current, cycles })),
            onError: (message) =>
              setSession((current) => ({ ...current, notice: message })),
            // A single read-through ends as a finished session, not a stop.
            onFinish: () => finish(repeat ? 'idle' : 'complete', null),
          },
        )

      if (!started) return

      liveRef.current = true
      statusRef.current = 'playing'
      const startedAt = Date.now()
      listeningRef.current = {
        recordedSeconds: 0,
        counted: false,
        startedAt,
      }
      /*
       * The library keeps whatever is played, whether or not anybody saved it.
       * A loop started from the Create tab is captured here on its way out, so
       * words somebody actually listened to are in Your library by the time
       * they get back to it — under Recent plays, behind everything they chose
       * to keep. The draft adopts the record it landed in, so tweaking and
       * playing again refreshes that one entry instead of laying down another,
       * and pressing Save later promotes it rather than copying it.
       *
       * A breath-only session is the one thing that is never captured. There
       * is nothing to file: a card in Your library with no words on it could
       * not be told from the one beside it, could not be given a name, and
       * would push the loops somebody actually wrote down the page. The
       * listening time is still counted — that happened.
       */
      if (!breathOnly) {
        void recordPlay({
          id: source?.id ?? current.id,
          title: source ? source.title : current.title,
          text,
          settings,
        }).then((loop) => {
          if (!loop) return
          draftTouchedRef.current = true
          setDraft((current) => {
            if (current.text !== text || current.id === loop.id) return current
            /*
             * The id, and only the id. A capture names itself from its own
             * opening words, but writing that name into the Title box would
             * leave it there — still attached when the words underneath it
             * have been replaced by something else entirely.
             */
            if (current.id == null) return { ...current, id: loop.id }
            /*
             * The draft has been rewritten past the capture it came from, so
             * it follows the capture its words are actually in. A loop
             * somebody kept is never re-pointed: editing it and pressing Save
             * has to keep meaning "update the loop I saved".
             */
            const bound = loops.find((item) => item.id === current.id)
            return bound?.origin === 'played'
              ? { ...current, id: loop.id }
              : current
          })
        })
      }
      setSession({
        ...EMPTY_SESSION,
        status: 'playing',
        title,
        breathOnly,
        chunkTotal: breathOnly ? 0 : speech.chunkCount,
        timerSeconds:
          timerMinutes != null ? timerMinutes * 60 : null,
      })
      clock.reset()
      clock.set({
        remainingSeconds:
          timerMinutes != null ? timerMinutes * 60 : null,
      })
      startElapsed(true)
      void requestWakeLock()

      music.setHandlers({
        onTrackChange: (track) => {
          setSession((current) => ({ ...current, trackName: track?.name ?? null }))
          // A playlist moving on lands on a track with its own stored level,
          // and the engine has one primary gain — so the level travels with
          // the track rather than staying on the one that has just left.
          if (track) music.setPrimaryLevel(primaryLevelFor(settings.sound, track.id))
        },
        onError: (message) =>
          setSession((current) => ({ ...current, notice: message })),
      })
      music.setVolume(settings.musicVolume)
      music.setAmbienceOptions({ rainCharacter: settings.sound.rainCharacter })
      // The stacked layers first: they are independent of the main choice and
      // of the file lookup below, so they can start fading up immediately.
      music.setLayers(settings.sound.layers, (id) =>
        effectiveLevel(settings.sound, id),
      )
      void resolveTrackSources(settings).then((sources) => {
        if (sources.length === 0) return
        void music.play(sources, settings.sound.repeat)
        music.setPrimaryLevel(primaryLevelFor(settings.sound))
      })

      // The rhythm is a sibling of the ambience, not part of it: it plays on
      // its own whether or not a soundscape was chosen.
      brainwaveRef.current?.apply(settings.brainwave)

      if (timerMinutes != null) {
        timer.start(timerMinutes * 60_000, {
          onTick: (remainingSeconds) => {
            if (statusRef.current === 'playing') clock.set({ remainingSeconds })
          },
          onComplete: () => finish('complete', null),
        })
      }
    },
    [
      clock,
      finish,
      loops,
      recordPlay,
      requestWakeLock,
      resetSleepScale,
      startElapsed,
      voices,
    ],
  )

  const pause = useCallback(() => {
    if (statusRef.current !== 'playing') return
    statusRef.current = 'paused'
    speechRef.current?.pause()
    musicRef.current?.suspend()
    busRef.current?.suspend()
    timerRef.current?.pause()
    sleepTimerRef.current?.pause()
    pauseElapsed()
    releaseWakeLock()
    const remaining = speechRef.current?.delayRemainingSeconds ?? null
    clock.set({ delayRemaining: remaining })
    setSession((current) => ({ ...current, status: 'paused' }))
  }, [clock, pauseElapsed, releaseWakeLock])

  const resume = useCallback(() => {
    if (statusRef.current !== 'paused') return
    statusRef.current = 'playing'
    busRef.current?.ensure()
    musicRef.current?.unlock()

    if (pendingSoundRef.current) {
      pendingSoundRef.current = false
      applyLiveSound(draft.settings)
    } else {
      musicRef.current?.resumePlayback()
    }

    speechRef.current?.resume()
    timerRef.current?.resume()
    sleepTimerRef.current?.resume()
    setSession((current) => ({ ...current, status: 'playing' }))
    startElapsed(false)
    // Asleep, the screen is allowed to go dark on its own. See `startSleep`.
    if (!sleepTotalRef.current) void requestWakeLock()
  }, [applyLiveSound, draft.settings, requestWakeLock, startElapsed])

  const dismissNotice = useCallback(
    () => setSession((current) => ({ ...current, notice: null })),
    [],
  )

  /* ── Sleep ── */

  const endSleep = useCallback(() => {
    sleepEndingRef.current = true
    const state = sleepScaleRef.current
    if (state.driver != null) window.clearInterval(state.driver)
    state.driver = null
    state.target = 0
    state.applied = 0
    pushSleepScale(0)
    finish('idle', null)
    sleepEndingRef.current = false
  }, [finish, pushSleepScale])

  /** (Re)arm the sleep timer with `remainingMs` left of `sleepTotalRef`. */
  const armSleep = useCallback(
    (remainingMs: number) => {
      const timer = sleepTimerRef.current
      if (!timer) return
      timer.start(remainingMs, {
        onTick: (remainingSeconds) => {
          if (statusRef.current === 'playing') clock.set({ remainingSeconds })
          stepSleepScale(sleepLevel(remainingSeconds * 1000, sleepTotalRef.current))
        },
        onComplete: endSleep,
      })
      if (statusRef.current === 'paused') timer.pause()
      const totalMs = sleepTotalRef.current
      setSession((current) => ({
        ...current,
        sleep: { totalMs },
        timerSeconds: Math.round(totalMs / 1000),
      }))
    },
    [clock, endSleep, stepSleepScale],
  )

  const startSleep = useCallback<SessionContextValue['startSleep']>(
    (minutes, source) => {
      const totalMs = Math.max(1, minutes) * 60_000
      if (source) start(source)
      else if (!liveRef.current) start()
      if (!liveRef.current) return
      if (statusRef.current === 'paused') resume()
      // The sleep timer is the session's end now; two clocks racing to end
      // one session is how it would stop half way through its own fade.
      timerRef.current?.stop()
      sleepTotalRef.current = totalMs
      armSleep(totalMs)
      /*
       * And let the screen go. A session normally holds the screen on, which
       * is right for somebody watching the breath and wrong for somebody
       * trying to sleep next to a lit phone. The veil dims it in the meantime.
       */
      releaseWakeLock()
    },
    [armSleep, releaseWakeLock, resume, start],
  )

  const extendSleep = useCallback<SessionContextValue['extendSleep']>(
    (minutes) => {
      const timer = sleepTimerRef.current
      if (!timer || !sleepTotalRef.current) return
      const addMs = Math.max(1, minutes) * 60_000
      const remainingMs = timer.remainingSeconds * 1000
      sleepTotalRef.current += addMs
      armSleep(remainingMs + addMs)
    },
    [armSleep],
  )

  const cancelSleep = useCallback(() => {
    if (!sleepTotalRef.current) return
    sleepTimerRef.current?.stop()
    sleepTotalRef.current = 0
    stepSleepScale(1)
    clock.set({ remainingSeconds: null })
    setSession((current) => ({ ...current, sleep: null, timerSeconds: null }))
    if (statusRef.current === 'playing') void requestWakeLock()
  }, [clock, requestWakeLock, stepSleepScale])

  /* ── Live adjustments ── */

  const setLiveVoiceVolume = useCallback(
    (value: number) => {
      const level = clampVoiceVolume(value)
      updateSettings({ voiceVolume: level })
      speechRef.current?.updateOptions({
        volume: level * sleepScaleRef.current.applied,
      })
    },
    [updateSettings],
  )

  const setLiveMusicVolume = useCallback(
    (value: number) => {
      updateSettings({ musicVolume: value })
      musicRef.current?.setVolume(value * sleepScaleRef.current.applied)
    },
    [updateSettings],
  )

  const setLiveRate = useCallback(
    (value: number) => {
      updateSettings({ rate: value })
      speechRef.current?.updateOptions({ rate: value })
    },
    [updateSettings],
  )

  const setLivePitch = useCallback(
    (value: number) => {
      updateSettings({ pitch: value })
      speechRef.current?.updateOptions({ pitch: value })
    },
    [updateSettings],
  )

  const setLiveVoice = useCallback<SessionContextValue['setLiveVoice']>(
    ({ voiceURI, voiceName, voiceStyle, voiceSource }) => {
      const style = voiceStyle ?? draft.settings.voiceStyle
      const source = voiceSource ?? draft.settings.voiceSource
      updateSettings({
        voiceURI,
        voiceName,
        ...(voiceStyle ? { voiceStyle } : {}),
        ...(voiceSource ? { voiceSource } : {}),
      })
      /*
       * Changing who is reading takes the current line back to its first word
       * and reads it again in the new voice — but not until that reading has
       * been fetched, so the outgoing voice covers the wait rather than a
       * silence. See `VoiceLooper.swapCurrentLine`.
       */
      speechRef.current?.updateOptions({
        voice: voiceForStyle(style),
        preferDevice: source === 'device',
        deviceVoiceURI:
          resolveVoiceChoice(voices, voiceURI, style)?.voiceURI ?? null,
      })
    },
    [updateSettings, voices, draft.settings.voiceStyle, draft.settings.voiceSource],
  )

  const setBrainwave = useCallback<SessionContextValue['setBrainwave']>(
    (patch) => {
      /*
       * The audio first, in the same tick as the tap, and from the latest
       * draft this provider knows about rather than from inside the state
       * updater. An updater runs whenever React gets round to rendering —
       * which on a busy screen is a visible beat after the finger — so a
       * switch that only reached the engine from in there felt slow even
       * though the engine itself is instant. A tap is answered with a short
       * fade; the long arrival fade is for the start of a session.
       */
      const latest = draftRef.current
      const next = normaliseBrainwave({ ...latest.settings.brainwave, ...patch })
      draftRef.current = {
        ...latest,
        settings: { ...latest.settings, brainwave: next },
      }
      // Only a running session touches the audio graph; editing while idle is
      // just editing.
      if (liveRef.current) {
        brainwaveRef.current?.apply(next, { fadeSeconds: QUICK_FADE_SECONDS })
      }

      setDraft((current) => {
        const brainwave = normaliseBrainwave({
          ...current.settings.brainwave,
          ...patch,
        })
        const settings = { ...current.settings, brainwave }
        void storage.saveLastSettings(settings)
        return { ...current, settings }
      })
    },
    [],
  )

  /**
   * Change the background sound while the words keep going.
   *
   * Choosing a sound used to mean leaving the player, and coming back to a
   * session that had been stopped to get there. Nothing is torn down here: the
   * engine's own `play` fades the outgoing ambience out as the incoming one
   * rises, so a swap is heard as a change of weather rather than as a restart.
   *
   * Two things are deliberately *not* done. A change the engine is already
   * following — rain's character, or repeat while a single sound plays — is
   * left to it, because rebuilding the queue would restart an ambience that
   * only needed adjusting. And nothing touches the audio graph unless a
   * session is actually live, so editing a draft stays editing.
   */
  const setLiveSound = useCallback<SessionContextValue['setLiveSound']>(
    (patch) => {
      const previous = draft.settings.sound
      const sound: SoundConfig = { ...previous, ...patch }
      updateSettings({ sound })

      if (!liveRef.current) return
      if (!soundPlaybackChanged(previous, sound)) return

      /*
       * Paused is not a quiet kind of playing. A generated ambience would be
       * silent either way — the whole context is suspended — but an imported
       * file plays through a media element that the suspension never reaches,
       * so starting one here would be sound coming out of a paused session.
       * It waits for the resume instead, which is the moment sound is wanted
       * and the moment a browser will allow it.
       */
      if (session.status === 'paused') {
        pendingSoundRef.current = true
        return
      }

      applyLiveSound({ ...draft.settings, sound })
    },
    [applyLiveSound, draft.settings, session.status, updateSettings],
  )

  /**
   * Apply an edit to the newest sound configuration this provider knows of,
   * and remember the result until React catches up.
   *
   * The mixer's handlers tell the engine first and React second. Reading
   * `draft` from the closure would be a render behind; reading it inside the
   * updater would be whenever React next renders. This is neither: it is the
   * draft as of the last edit, so two moves inside one frame compound rather
   * than the second forgetting the first.
   */
  const predictSound = useCallback((edit: (sound: SoundConfig) => SoundConfig) => {
    const latest = draftRef.current
    const sound = edit(latest.settings.sound)
    draftRef.current = { ...latest, settings: { ...latest.settings, sound } }
    return sound
  }, [])

  /**
   * Move one fader.
   *
   * The engine is told first and the settings second. That order is the reason
   * dragging feels attached to the sound: the ramp is scheduled on the audio
   * thread in the same tick as the input event, rather than a React render
   * later. The stored value follows for the next session to read.
   */
  const setLayerLevel = useCallback<SessionContextValue['setLayerLevel']>(
    (id, level) => {
      // The ramp is scheduled here, in the input event, not in the updater.
      // See `setBrainwave` for why that distinction is the whole difference.
      if (liveRef.current) applyMixLevels(predictSound((sound) => withLevel(sound, id, level)))
      setDraft((current) => {
        const sound = withLevel(current.settings.sound, id, level)
        const settings = { ...current.settings, sound }
        void storage.saveLastSettings(settings)
        return { ...current, settings }
      })
      draftTouchedRef.current = true
    },
    [applyMixLevels, predictSound],
  )

  const setLayerMuted = useCallback<SessionContextValue['setLayerMuted']>(
    (id, muted) => {
      // The level itself is untouched, so unmuting returns to the balance
      // somebody had rather than to full. See `soundMixer.effectiveLevel`.
      if (liveRef.current) applyMixLevels(predictSound((sound) => withMuted(sound, id, muted)))
      setDraft((current) => {
        const sound = withMuted(current.settings.sound, id, muted)
        const settings = { ...current.settings, sound }
        void storage.saveLastSettings(settings)
        return { ...current, settings }
      })
      draftTouchedRef.current = true
    },
    [applyMixLevels, predictSound],
  )

  /**
   * Add or remove a stacked ambience.
   *
   * The only mixer control that builds or releases audio rather than ramping
   * it, which is why it goes through the engine's `setLayers` — that leaves
   * every layer already playing exactly as it was, so adding a third sound
   * cannot disturb the two underneath it.
   */
  const setLayerEnabled = useCallback<SessionContextValue['setLayerEnabled']>(
    (id, enabled) => {
      const edit = (previous: SoundConfig) =>
        enabled ? withLayer(previous, id) : withoutLayer(previous, id)

      const before = draftRef.current.settings.sound
      const predicted = predictSound(edit)
      if (liveRef.current && layersChanged(before, predicted)) {
        // Synchronously, inside the tap: iOS will not open audio outside one.
        musicRef.current?.unlock()
        musicRef.current?.setLayers(predicted.layers, (layerId) =>
          effectiveLevel(predicted, layerId),
        )
      }

      setDraft((current) => {
        const previous = current.settings.sound
        const sound = edit(previous)
        if (!layersChanged(previous, sound)) return current
        const settings = { ...current.settings, sound }
        void storage.saveLastSettings(settings)
        return { ...current, settings }
      })
      draftTouchedRef.current = true
    },
    [predictSound],
  )

  /**
   * Rain's character can change mid-session. The engine ignores this unless an
   * ambience is already playing, so it can never start one.
   */
  useEffect(() => {
    musicRef.current?.setAmbienceOptions({
      rainCharacter: draft.settings.sound.rainCharacter,
    })
  }, [draft.settings.sound.rainCharacter])

  /* ── The breathing guide ── */

  /*
   * The guide is driven from here, and that is the whole point of it being
   * here.
   *
   * It used to be driven from inside the player's own animation loop, which
   * meant it stopped when the player was not on screen and stopped again when
   * the tab was not on screen — so leaving the player for the library silenced
   * the breath cues under a session that was otherwise still running, and
   * switching tabs silenced them and then made them lurch on the way back. The
   * session provider is the one thing in this app that is mounted for as long
   * as there is a session, so this is where the guide belongs; the player draws
   * a picture of it and nothing more. See `breathEngine`.
   */
  useEffect(() => {
    configureBreath({
      pattern: preferences.breathPattern,
      sound: preferences.breathSound,
      volume: preferences.breathSoundVolume,
      haptics: preferences.breathHapticCues,
    })
  }, [
    preferences.breathPattern,
    preferences.breathSound,
    preferences.breathSoundVolume,
    preferences.breathHapticCues,
  ])

  useEffect(() => {
    setBreathActive(preferences.breathingEnabled && session.status === 'playing')
  }, [preferences.breathingEnabled, session.status])

  /* ── The lock screen ── */

  /*
   * On iOS this app is *always* holding a media widget open while it makes a
   * sound — `audioSession.ts` keeps a silent track playing to get the mix off
   * the ringer channel, and a playing media element is what a lock screen
   * draws. That widget existed long before anything filled it in, which made
   * it the one part of the app nobody had designed: no title, no artwork, and
   * a pause button the platform had helpfully wired to the silent track, so
   * pressing it on a locked phone paused forty milliseconds of nothing while
   * the voice carried on speaking over the top of it.
   *
   * Everything below is that widget told the truth. See `mediaSession.ts`.
   */

  /**
   * Turn the music under the app on or off, exactly as its own switch does.
   *
   * The lock screen needs this because the widget outlives the session: the
   * soundtrack holds the audio route open after a practice ends — see
   * `AudioBus.hold` — so the widget is still there with the music playing
   * under it, and a pause button that could not stop the one thing still
   * making a sound would be the original bug wearing a different hat.
   *
   * Said to the audio layer and stored, in that order and for the reason
   * `MusicSettings` says it in that order: a browser will not open audio a
   * beat after the press, and a preference is a beat later.
   */
  const setMusicPlaying = useCallback(
    (on: boolean) => {
      soundtrack.setEnabled(on, true)
      if (on) soundtrack.begin()
      updatePreferences({ music: on })
      // Nothing else is sounding, so the route can go with it.
      if (!on) settleRoute()
    },
    [settleRoute, updatePreferences],
  )

  /*
   * The verbs, read through a ref rather than closed over.
   *
   * `start` changes identity whenever the library does, and re-registering
   * handlers on a running session is not free on iOS — it can redraw the
   * widget, and a widget that flickers on a locked screen is exactly the kind
   * of thing this app should never do. So the handlers are installed once and
   * always call whatever the current verbs are.
   */
  const verbsRef = useRef({ prime, start, pause, resume, stop, setMusicPlaying })
  useEffect(() => {
    verbsRef.current = { prime, start, pause, resume, stop, setMusicPlaying }
  })

  useEffect(() => {
    bindMediaControls({
      /*
       * Play means whatever the button on the player would have meant from
       * where the session actually is.
       *
       * `complete` is the case worth naming: a widget the phone has not
       * redrawn since the timer ran out is the most likely one to be pressed,
       * and "listen again" — the same words on the finished screen — is a far
       * better answer than nothing happening. With no session at all, the only
       * thing the widget can be describing is the music under the app, so play
       * is what turns it back on.
       */
      play: () => {
        const verbs = verbsRef.current
        const status = statusRef.current
        if (status === 'playing') return
        if (status === 'paused') {
          verbs.resume()
          return
        }
        if (status === 'complete') {
          verbs.prime('session')
          verbs.start()
          return
        }
        verbs.setMusicPlaying(true)
      },
      pause: () => {
        const verbs = verbsRef.current
        if (statusRef.current === 'playing') {
          verbs.pause()
          return
        }
        // No session, so the music is the only thing left that can be stopped.
        verbs.setMusicPlaying(false)
      },
      /*
       * Stop is the end of everything the widget is describing: the session if
       * there is one, and otherwise the music that is holding the widget open.
       * Read before the verb runs, because ending a session changes the answer.
       */
      stop: () => {
        const verbs = verbsRef.current
        const live =
          statusRef.current === 'playing' || statusRef.current === 'paused'
        verbs.stop()
        if (!live) verbs.setMusicPlaying(false)
      },
    })
    return () => clearMediaSession()
  }, [])

  /*
   * What the glass says, and what its play/pause symbol shows.
   *
   * Three states, in the order they are worth answering: a session, the music
   * on its own, and nothing at all.
   */
  useEffect(() => {
    /*
     * A finished session still owns the glass, and deliberately.
     *
     * The route does not go away when a practice ends if the music is still
     * playing under the app, so the widget is still there — and the most
     * useful thing it can say at that moment is the name of the loop that has
     * just finished, over a play button that starts it again.
     */
    if (session.status !== 'idle') {
      publishNowPlaying({
        title:
          session.title.trim() || (session.breathOnly ? 'Breathwork' : 'Your loop'),
        // What this is, in the two or three words a lock screen has room for.
        artist: session.breathOnly ? 'Breathing practice' : 'Looping affirmation',
      })
      setMediaPlaybackState(session.status === 'playing' ? 'playing' : 'paused')
      return
    }

    /*
     * And with no session at all, the widget is not describing nothing — the
     * soundtrack holds the audio route open on its own, which on iOS means the
     * widget is still on the lock screen with music playing under it. Naming
     * it is the difference between a media control and a mystery.
     */
    if (preferences.music) {
      publishNowPlaying({ title: 'Manifester', artist: 'Ambient music' })
      setMediaPlaybackState('playing')
      setMediaPosition(0, null)
      return
    }

    publishNowPlaying(null)
    setMediaPlaybackState('none')
    setMediaPosition(0, null)
  }, [session.status, session.title, session.breathOnly, preferences.music])

  /*
   * The progress bar, for a session that has an end to move towards. An
   * open-ended loop passes `null` and is drawn the way live radio is: no
   * timeline, because there is nothing honest to put on one.
   */
  useEffect(() => {
    if (session.status !== 'playing' && session.status !== 'paused') return
    const publish = () =>
      setMediaPosition(clock.get().elapsedSeconds, session.timerSeconds)
    publish()
    return clock.subscribe(publish)
  }, [clock, session.status, session.timerSeconds])

  /* ── Lifecycle ── */

  useEffect(() => {
    const recover = () => {
      if (document.visibilityState !== 'visible') return
      /*
       * The media element was the only thing being recovered here, which
       * left the whole generated mix behind: every ambience and the
       * brainwave rhythm live on the bus's `AudioContext`, and a phone that
       * has been locked, taken a call, or simply let another app have the
       * audio route hands that context back suspended — or, on iOS,
       * interrupted. The session would come back with a running clock, a
       * moving orb and a spoken voice, and no sound underneath any of it.
       */
      if (session.status === 'playing') busRef.current?.resume()
      musicRef.current?.resumeIfSuspended()
      /*
       * The browser releases a wake lock by itself whenever the page is
       * hidden, and the sentinel it hands back stays in the ref, marked
       * `released`. Checking for `null` alone therefore never re-asked after
       * a person switched apps and came back, and the screen dimmed in the
       * middle of the session.
       */
      if (
        (wakeLockRef.current === null || wakeLockRef.current.released) &&
        session.status === 'playing' &&
        !sleepTotalRef.current
      ) {
        void requestWakeLock()
      }
      /*
       * And a catch-up on everything that schedules ahead — the breath, the
       * ambience's transients, the gap between repetitions — so anything a
       * throttled timer left undone is done on this turn rather than up to
       * half a second later, which is long enough to hear.
       */
      beat()
      if (session.status === 'playing') speechRef.current?.recover()
    }
    const persist = () => flushListening()
    document.addEventListener('visibilitychange', recover)
    window.addEventListener('pageshow', recover)
    window.addEventListener('pagehide', persist)
    return () => {
      document.removeEventListener('visibilitychange', recover)
      window.removeEventListener('pageshow', recover)
      window.removeEventListener('pagehide', persist)
    }
  }, [flushListening, requestWakeLock, session.status])

  useEffect(() => {
    const speech = speechRef.current
    const music = musicRef.current
    const brainwave = brainwaveRef.current
    const timer = timerRef.current
    const bus = busRef.current
    return () => {
      speech?.stop()
      // Everything in flight is abandoned rather than merely stopped: the app
      // is going away, so a synthesis that has not landed has nowhere to land.
      tts.cancelAll()
      music?.dispose()
      soundtrack.dispose()
      brainwave?.dispose()
      timer?.stop()
      bus?.close()
      setBreathActive(false)
      stopElapsed()
    }
  }, [stopElapsed])

  const value = useMemo<SessionContextValue>(
    () => ({
      ready,
      draft,
      updateDraft,
      updateSettings,
      loadIntoDraft,
      resetDraft,
      voices,
      voicesReady,
      speechSupported,
      resolvedDeviceVoice,
      previewVoice,
      stopPreview,
      previewState,
      session,
      clock,
      prime,
      start,
      pause,
      resume,
      stop,
      dismissNotice,
      setLiveVoiceVolume,
      setLiveMusicVolume,
      setLiveRate,
      setLivePitch,
      setLiveVoice,
      setBrainwave,
      setLiveSound,
      setLayerLevel,
      setLayerMuted,
      setLayerEnabled,
      startSleep,
      extendSleep,
      cancelSleep,
    }),
    [
      ready,
      draft,
      updateDraft,
      updateSettings,
      loadIntoDraft,
      resetDraft,
      voices,
      voicesReady,
      speechSupported,
      resolvedDeviceVoice,
      previewVoice,
      stopPreview,
      previewState,
      session,
      clock,
      prime,
      start,
      pause,
      resume,
      stop,
      dismissNotice,
      setLiveVoiceVolume,
      setLiveMusicVolume,
      setLiveRate,
      setLivePitch,
      setLiveVoice,
      setBrainwave,
      setLiveSound,
      setLayerLevel,
      setLayerMuted,
      setLayerEnabled,
      startSleep,
      extendSleep,
      cancelSleep,
    ],
  )

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
}

/**
 * One number off the session clock, re-rendering only the caller, and only
 * when that number changes.
 *
 *     const elapsed = useSessionClock((clock) => clock.elapsedSeconds)
 *
 * Select a primitive. A selector that builds a new object each call would
 * look like a change every time it is asked.
 */
export function useSessionClock<T>(select: (reading: ClockReading) => T): T {
  const { clock } = useSession()
  return useSyncExternalStore(clock.subscribe, () => select(clock.get()))
}

export function useSession(): SessionContextValue {
  const context = useContext(SessionContext)
  if (!context) throw new Error('useSession must be used inside <SessionProvider>')
  return context
}

/**
 * The level for whichever source is in the main slot.
 *
 * A playlist's tracks each have their own stored level and the engine has one
 * primary gain, so the level that applies is the one belonging to the track
 * actually playing. `primarySourceId` names the first of a queue, which is
 * what a queue starts on; `onTrackChange` re-applies it as the queue advances.
 */
function primaryLevelFor(sound: SoundConfig, currentTrackId?: string | null): number {
  const id = currentTrackId ?? primarySourceId(sound)
  return id ? effectiveLevel(sound, id) : 1
}

/** Turn a saved sound configuration into playable sources. */
async function resolveTrackSources(settings: LoopSettings): Promise<TrackSource[]> {
  const { sound } = settings
  if (sound.mode === 'off') return []

  const ids =
    sound.mode === 'playlist'
      ? sound.playlist
      : sound.trackId
        ? [sound.trackId]
        : []

  const sources: TrackSource[] = []

  for (const id of ids) {
    const preset = findAmbientPreset(id)
    if (preset) {
      sources.push({
        id,
        name: preset.name,
        kind: 'builtin',
        presetId: preset.id,
      })
      continue
    }

    try {
      const stored = await storage.getCustomTrack(id)
      if (stored) {
        sources.push({
          id: stored.id,
          name: stored.name,
          kind: 'custom',
          blob: stored.blob,
        })
      }
    } catch {
      /* A missing track is skipped rather than breaking the session. */
    }
  }

  return sources
}
