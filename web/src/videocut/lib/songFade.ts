// How loud the preview plays the song, as the export fades it
// (internal/ffmpegworker/edit.go, filmFadeIn and filmFadeOut: FFmpeg's
// afade, whose default curve is a straight line). Change both together.
const FADE_IN = 0.3; // seconds
const FADE_OUT = 2.5;

/**
 * The song's gain, 0 to 1, t seconds into a film of duration seconds. The two
 * fades multiply. A film shorter than FADE_OUT starts fading at once and, as
 * in the export, ends before it is silent.
 */
export function songGain(t: number, duration: number): number {
  const fadeIn = Math.min(1, Math.max(0, t / FADE_IN));
  const fadeOut = Math.min(1, Math.max(0, 1 - (t - Math.max(0, duration - FADE_OUT)) / FADE_OUT));
  return fadeIn * fadeOut;
}
