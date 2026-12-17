// The one definition of an EQ profile, shared by the main process, the
// renderer and the config file. Keep every band table and flat profile here.

/** Centre frequencies of the ten bands, matching the curve drawn in the UI. */
export const BANDS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000] as const;

/** Gain limit per band, in dB. Beyond this it stops being useful. */
export const MAX_BAND_DB = 12;

/** Stereo width: 100 is the untouched signal. */
export const NEUTRAL_WIDTH = 100;

/** Per-device equalizer and effect settings. */
export interface EqProfile {
  enabled: boolean;
  /** Gain in dB per band, indexed against BANDS. */
  bands: number[];
  /** Low shelf, dB. */
  bassBoost: number;
  /** High shelf, dB. */
  clarity: number;
  /** Stereo width as a percentage; 100 leaves the signal untouched. */
  width: number;
  /** Digital gain in dB, applied as a Preamp. 0 leaves the level alone. */
  volumeBoost: number;
  /** Reverb mix, 0 to 1. 0 leaves the signal dry. */
  reverb: number;
}

/** A profile with everything at rest, for a device that has never been tuned. */
export function flatProfile(): EqProfile {
  return {
    enabled: true,
    bands: BANDS.map(() => 0),
    bassBoost: 0,
    clarity: 0,
    width: NEUTRAL_WIDTH,
    volumeBoost: 0,
    reverb: 0,
  };
}
