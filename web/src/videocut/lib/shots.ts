// Where a film is at a time: which shot plays, and where in its video. Pure
// functions of the timeline, for the player (model/player.ts) and for the
// pages that mark the shot under the playhead.
import type { Shot } from "../api/client";

// SLOWEST is the slowest a browser plays a video: playbackRate below about
// 1/16 throws NotSupportedError. A shot slowed more plays at 1/16 and then
// holds its last frame to the end of its slot; the exported film is slowed
// by FFmpeg and has no such limit.
export const SLOWEST = 1 / 16;

/** Times closer than this are the same time. */
export const SAME = 0.001;

// shotIndexAt is the index of the shot playing t seconds into the film; at
// the film's very end, the last one's, which holds its last frame.
export function shotIndexAt(shots: readonly Shot[], t: number): number {
  const index = shots.findIndex((shot) => t >= shot.start && t < shot.end);
  if (index >= 0) return index;
  const last = shots.length - 1;
  return last >= 0 && t >= shots[last].end - SAME ? last : -1;
}

/** The shot playing t seconds into the film, if any. */
export const shotAt = (shots: readonly Shot[] | undefined, t: number): Shot | undefined =>
  shots?.[shotIndexAt(shots, t)];

/** How fast the preview plays a shot's video: its speed, but no slower than SLOWEST. */
export const rateOf = (shot: Shot) => Math.max(shot.speed, SLOWEST);

/** Where in its video a shot is t seconds into the film, and whether its video has run out and holds. */
export function sourceAt(shot: Shot, t: number): { at: number; held: boolean } {
  const played = Math.max(0, t - shot.start) * rateOf(shot);
  return played >= shot.to - shot.from ? { at: shot.to, held: true } : { at: shot.from + played, held: false };
}
