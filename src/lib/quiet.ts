import { loadStoredDraft, saveStoredDraft } from './draftStore'
import { normaliseSettings } from './loops'
import * as storage from './storage'
import { DEFAULT_SETTINGS, type LoopSettings, type SavedLoop, type SoundConfig } from './types'

/**
 * Nothing under the voice unless somebody put it there.
 *
 * A session is the person's words and nothing else until they choose
 * otherwise: no background soundscape, no layers, no brainwave rhythm, and no
 * app music (see `sessionMusic` in `PreferencesProvider`). Every default, every
 * ready-made session and every shared link starts there, and each layer is one
 * deliberate tap away.
 *
 * Silencing keeps *what* was chosen — the track id, the rhythm's preset and
 * level — and only switches it off, so turning a sound back on lands on the
 * one that was there rather than on an empty picker.
 */
export function silentSound(sound: SoundConfig): SoundConfig {
  return { ...sound, mode: 'off', layers: [] }
}

export function silenced<T extends Pick<LoopSettings, 'sound' | 'brainwave'>>(settings: T): T {
  return {
    ...settings,
    sound: silentSound(settings.sound),
    brainwave: { ...settings.brainwave, enabled: false },
  }
}

/** True when anything besides the voice would sound. */
export function isAudible(settings: Partial<Pick<LoopSettings, 'sound' | 'brainwave'>>): boolean {
  const sound = settings.sound
  const background =
    sound != null &&
    ((sound.mode != null && sound.mode !== 'off') ||
      (Array.isArray(sound.layers) && sound.layers.length > 0))
  return background || settings.brainwave?.enabled === true
}

/*
 * The one-time reset.
 *
 * Before this version, background sound was switched on by the app itself — a
 * default soundscape, the ready-made sessions' rain and tide and brainwaves —
 * and those choices were written into the library, the remembered settings and
 * the page in progress. There is no telling which of them a person picked and
 * which the app picked for them, so all of them are switched off once, and
 * from then on only the person turns anything on.
 */
const RESET_KEY = 'quiet-v1'

export async function quietSavedStateOnce(loops: SavedLoop[]): Promise<SavedLoop[]> {
  if (storage.readLocal(RESET_KEY)) return loops

  const quieted = loops.map((loop) => (isAudible(loop) ? silenced(loop) : loop))
  await Promise.all(
    quieted
      .filter((loop, index) => loop !== loops[index])
      .map((loop) => storage.putLoop(loop).catch(() => undefined)),
  )

  const last = await storage.loadLastSettings()
  if (last && isAudible(last)) {
    await storage.saveLastSettings(silenced(normaliseSettings(last)))
  }

  const draft = loadStoredDraft()
  if (draft && isAudible(draft.settings)) {
    saveStoredDraft({ ...draft, settings: silenced(draft.settings) })
  }

  storage.writeLocal(RESET_KEY, '1')
  return quieted
}

/*
 * The voice, brought to the top once.
 *
 * It used to start at 82%, and that number was written into every loop anybody
 * saved without touching the fader. Exactly 0.82 is therefore the app's old
 * default rather than a choice in all but the rarest case, so
 * it becomes the new one. Any other level is somebody's own and is left alone.
 */
const VOICE_KEY = 'voice-first-v1'
const OLD_DEFAULT_VOICE = 0.82

export function voiceRaised<T extends Pick<LoopSettings, 'voiceVolume'>>(settings: T): T {
  return settings.voiceVolume === OLD_DEFAULT_VOICE
    ? { ...settings, voiceVolume: DEFAULT_SETTINGS.voiceVolume }
    : settings
}

export async function raiseSavedVoiceOnce(loops: SavedLoop[]): Promise<SavedLoop[]> {
  if (storage.readLocal(VOICE_KEY)) return loops

  const raised = loops.map(voiceRaised)
  await Promise.all(
    raised
      .filter((loop, index) => loop !== loops[index])
      .map((loop) => storage.putLoop(loop).catch(() => undefined)),
  )

  const last = await storage.loadLastSettings()
  if (last) await storage.saveLastSettings(voiceRaised(normaliseSettings(last)))

  const draft = loadStoredDraft()
  if (draft) saveStoredDraft({ ...draft, settings: voiceRaised(draft.settings) })

  storage.writeLocal(VOICE_KEY, '1')
  return raised
}
