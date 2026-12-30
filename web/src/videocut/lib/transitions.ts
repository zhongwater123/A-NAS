// How the preview draws a transition between two shots and the film's fade
// to black at its end, as the export renders them (internal/ffmpegworker,
// Transition: FFmpeg's fade, smoothleft and fadewhite; FadeFrames). Pure
// functions, for the player (model/player.ts).
import type { Shot } from "../api/client";

type Kind = NonNullable<Shot["transition"]>["kind"];

/** What a transition sets on a picture; all of them are "" outside one. */
export type BlendStyle = Record<
  "visibility" | "zIndex" | "opacity" | "maskImage" | "filter" | "backgroundColor",
  string
>;

export const NO_BLEND: BlendStyle = {
  visibility: "",
  zIndex: "",
  opacity: "",
  maskImage: "",
  filter: "",
  backgroundColor: "",
};

// Each picture covers the whole frame, as the export pads it: a video of
// another shape leaves bars, through which the picture under it would show.
const BLENDING: BlendStyle = { ...NO_BLEND, visibility: "visible", backgroundColor: "#000" };

/**
 * Where in its video a shot is t seconds into the film, before its start and
 * past its end as within it: undefined past the end of the video, where its
 * last frame stays, and the video's start before it.
 */
export function runAt(shot: Shot, t: number): number | undefined {
  const at = Math.max(0, shot.from + (t - shot.start) * shot.speed);
  return at < shot.sourceDuration ? at : undefined;
}

const smoothstep = (from: number, to: number, x: number) => {
  const k = Math.min(1, Math.max(0, (x - from) / (to - from)));
  return k * k * (3 - 2 * k);
};

// A picture faded k of the way to white, near enough: CSS has no filter that mixes in a colour.
const whitened = (k: number) => `contrast(${(1 - k).toFixed(3)}) brightness(${(1 + k).toFixed(3)})`;

/** The two pictures of a transition once done (0 to 1) of it is over: the new one lies on the old. */
export function blendStyles(kind: Kind, done: number): { out: BlendStyle; into: BlendStyle } {
  const out = { ...BLENDING, zIndex: "-1" };
  const into = { ...BLENDING };
  switch (kind) {
    case "dissolve":
      into.opacity = done.toFixed(3);
      break;
    case "wipe": {
      // A soft edge as wide as the picture, coming in from the right.
      const edge = 100 - done * 200;
      into.maskImage = `linear-gradient(to right, transparent ${edge.toFixed(1)}%, #000 ${(edge + 100).toFixed(1)}%)`;
      break;
    }
    case "flash": {
      // White at once, then slowly the new picture: never the two together.
      const old = smoothstep(0.8, 1, 1 - done) * (1 - done);
      const fresh = (1 - smoothstep(0.2, 1, 1 - done)) * done;
      into.opacity = fresh > old ? "1" : "0";
      out.filter = whitened(1 - old);
      into.filter = whitened(1 - fresh);
      break;
    }
  }
  return { out, into };
}

// How long the film's last shot fades to black, in seconds: endingFade in
// internal/videocut/app/render.go.
const ENDING = 1;

/**
 * How much of the film's last shot is left of its fade to black t seconds
 * into the film: 1 until the fade starts, 0 at the end. A shot too short
 * fades over half of it, counted as the export does, from where its
 * transition has it come in.
 */
export function litAt(shot: Shot, t: number): number {
  const length = shot.end - shot.start + (shot.transition?.duration ?? 0) / 2;
  return Math.min(1, Math.max(0, (shot.end - t) / Math.min(ENDING, length / 2)));
}

/**
 * The filter of a picture faded to lit of itself. FFmpeg scales the video's
 * luma with its black, 16 of 16 to 235, so a picture is black a little before
 * the end; brightness() alone would leave it up to 7% lighter.
 */
export function dimmed(lit: number): string {
  if (lit >= 1) return "";
  const contrast = 1 + (2 * 16 * (1 - lit)) / 219;
  return `brightness(${(lit / contrast).toFixed(3)}) contrast(${contrast.toFixed(3)})`;
}
