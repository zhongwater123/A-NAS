// Reading a video in the browser (docs/architecture/venus-start-prepare.md,
// 本机导入): its length, size, rotation and when it was shot, with
// mediainfo.js, which reads only the parts of the file it needs
// (docs/research/venus-local-import.md, 读拍摄时间的库); and its first
// frame, drawn from a <video>. Nothing here is sent anywhere.
import type { MediaInfo } from "mediainfo.js";

import { inLocalOffset } from "./time";

// The formats Venus takes (docs/specs/venus-start-prepare.md, 素材): the
// photo library takes more, but the browser cannot draw their frames.
const EXTENSIONS = ["mp4", "mov", "m4v"];
const FORMATS = new RegExp(`\\.(${EXTENSIONS.join("|")})$`, "i");
export const MAX_FILE_BYTES = 4 * 1024 ** 3;

/** What a file picker offers for Venus: the formats it takes. */
export const ACCEPT = ["video/mp4", "video/quicktime", ...EXTENSIONS.map((ext) => `.${ext}`)].join(",");

export type Refusal = "format" | "too_large";

/**
 * Why a file is not one Venus takes, or undefined when it is. An empty file
 * is no video, and the server refuses a list that tells one (size at least 1).
 */
export function refusal(file: Pick<File, "name" | "size">): Refusal | undefined {
  if (!FORMATS.test(file.name) || file.size < 1) return "format";
  if (file.size > MAX_FILE_BYTES) return "too_large";
  return undefined;
}

export interface Metadata {
  duration: number;
  width: number;
  height: number;
  // When it was shot, with the offset where it was: the day is that
  // place's. Absent when the file says neither when it was shot nor when it
  // was changed.
  takenAt?: string;
}

// What mediainfo.js says of a file, as much as is read here.
export interface Tracks {
  general?: { Duration?: number | string; Recorded_Date?: string; Encoded_Date?: string; Tagged_Date?: string };
  video?: { Width?: number | string; Height?: number | string; Rotation?: number | string; Duration?: number | string };
}

// A time with its offset, as iPhone writes it (com.apple.quicktime.creationdate).
const WITH_OFFSET = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(?:\.\d+)?([+-]\d\d):?(\d\d)$/;
// A time in UTC, as most cameras write it.
const IN_UTC = /^(?:UTC )?(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(?:\.\d+)?(?: UTC|Z)?$/;

/**
 * When the file was shot: in the offset it was shot at where the file says
 * it, else its UTC time in the browser's offset, else when it was changed.
 * A camera's empty date (1904 or 1970) is no date.
 */
export function takenAt(general: Tracks["general"], modified: Date): string {
  const recorded = general?.Recorded_Date?.trim().match(WITH_OFFSET);
  if (recorded) return `${recorded[1]}T${recorded[2]}${recorded[3]}:${recorded[4]}`;
  for (const text of [general?.Recorded_Date, general?.Encoded_Date, general?.Tagged_Date]) {
    const utc = text?.trim().match(IN_UTC);
    if (!utc) continue;
    const at = new Date(`${utc[1]}T${utc[2]}Z`);
    if (!Number.isNaN(at.getTime()) && at.getUTCFullYear() > 1970) return inLocalOffset(at);
  }
  return inLocalOffset(modified);
}

const number = (value: number | string | undefined) => (value === undefined ? Number.NaN : Number(value));

/** The file's metadata from what mediainfo.js read, or undefined when it is no video. */
export function metadataOf(tracks: Tracks, modified: Date): Metadata | undefined {
  const width = number(tracks.video?.Width);
  const height = number(tracks.video?.Height);
  const duration = number(tracks.general?.Duration ?? tracks.video?.Duration);
  if (!(width > 0 && height > 0 && duration >= 0)) return undefined;
  // As shown: a quarter turn swaps the sides.
  const turned = Math.abs(number(tracks.video?.Rotation) || 0) % 180 === 90;
  return {
    duration,
    width: turned ? height : width,
    height: turned ? width : height,
    takenAt: takenAt(tracks.general, modified),
  };
}

let mediaInfo: Promise<MediaInfo<"object">> | undefined;

// The library and its 2.6 MB of WebAssembly load on the first file read;
// a load that failed is tried again by the next.
function loadMediaInfo(): Promise<MediaInfo<"object">> {
  if (mediaInfo) return mediaInfo;
  const loading = Promise.all([import("mediainfo.js"), import("mediainfo.js/MediaInfoModule.wasm?url")]).then(
    ([{ default: factory }, { default: wasm }]) => factory({ format: "object", locateFile: () => wasm }),
  );
  mediaInfo = loading;
  loading.catch(() => {
    if (mediaInfo === loading) mediaInfo = undefined;
  });
  return loading;
}

/**
 * The browser could not read the file this time (NotReadableError and the
 * like), as opposed to a file read whole that is no video. Its cause is what
 * the browser said: mediainfo.js turns an error whose message is not its own
 * property, as a DOMException's is not, into "Unknown error"
 * (unknownToError), so the read wraps it before the library sees it.
 */
export class UnreadableError extends Error {
  override name = "UnreadableError";
}

// A file the browser could not read for a moment, as one being copied,
// moved, held by another program or on a network drive, is read again after
// these waits before it counts as 读取失败 (#952 P2-13).
const READ_AGAIN_AFTER = [500, 2_000];

/** The file's metadata; it rejects when the file is not a video the library can read. */
export async function readMetadata(file: File): Promise<Metadata> {
  const reader = await loadMediaInfo();
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await analyze(reader, file);
    } catch (error) {
      const wait = READ_AGAIN_AFTER[attempt];
      if (!(error instanceof UnreadableError) || wait === undefined) throw error;
      // Waiting out of mediainfo's queue, so the other files' reads go on;
      // the wait still holds this file's place among the reads of the
      // import (localImport reads 4 at once), so 4 files unreadable at once
      // hold the others up to 2.5 s (#980 review).
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

async function analyze(reader: MediaInfo<"object">, file: File): Promise<Metadata> {
  const readChunk = async (size: number, offset: number) => {
    try {
      return new Uint8Array(await file.slice(offset, offset + size).arrayBuffer());
    } catch (cause) {
      const said = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
      throw new UnreadableError(`${file.name} could not be read: ${said}`, { cause });
    }
  };
  // One file at a time per instance: the queue's four readers take turns
  // on it, each read being only the parts the library asks for. Keep it so:
  // mediainfo.js 0.3.9's analyzeData, refused while another analysis runs,
  // clears isAnalyzing all the same, and two analyses then share one parser
  // (#952 P2-13).
  const result = await queued(() => reader.analyzeData(file.size, readChunk));
  const tracks = result.media?.track ?? [];
  const general = tracks.find((track) => track["@type"] === "General") as Tracks["general"] | undefined;
  const video = tracks.find((track) => track["@type"] === "Video") as Tracks["video"] | undefined;
  const metadata = metadataOf({ general, video }, new Date(file.lastModified));
  if (!metadata) throw new Error(`${file.name} is not a video`);
  return metadata;
}

let turn: Promise<unknown> = Promise.resolve();
function queued<T>(run: () => Promise<T>): Promise<T> {
  const next = turn.then(run, run);
  turn = next.catch(() => undefined);
  return next;
}

// FRAME_SIDE is the longer side of a first frame: the prepare page's
// thumbnails are about 200 wide, at twice the pixels on a sharp screen.
const FRAME_SIDE = 480;
const MAX_FRAME_BYTES = 128 << 10;
const FRAME_TIMEOUT = 15_000;
// FRAME_SETTLE is how long a frame is waited for where the browser does not
// say when one is shown.
const FRAME_SETTLE = 400;

// Try the normal preview size first. Detailed first frames can still exceed
// the upload limit at lower quality, so shrink the same paused frame as needed.
const FRAME_ENCODINGS = [
  [FRAME_SIDE, 0.8],
  [FRAME_SIDE, 0.6],
  [360, 0.6],
  [240, 0.6],
  [120, 0.6],
] as const;

async function encodeFirstFrame(video: HTMLVideoElement): Promise<Blob | undefined> {
  const { videoWidth, videoHeight } = video;
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context || videoWidth < 2 || videoHeight < 1) return undefined;
  const sourceSide = Math.max(videoWidth, videoHeight);
  let drawnSide = 0;
  let triedQuality = 0;
  for (const [limit, quality] of FRAME_ENCODINGS) {
    const side = Math.min(sourceSide, limit);
    // A small source reaches its own size early: the same encoding again cannot fit.
    if (side === drawnSide && quality === triedQuality) continue;
    triedQuality = quality;
    if (side !== drawnSide) {
      const scale = side / sourceSide;
      canvas.width = Math.max(1, Math.round(videoWidth * scale));
      canvas.height = Math.max(1, Math.round(videoHeight * scale));
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      drawnSide = side;
    }
    const jpeg = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
    if (jpeg?.type !== "image/jpeg") return undefined;
    if (jpeg.size <= MAX_FRAME_BYTES) return jpeg;
  }
  return undefined;
}

/**
 * The file's first frame as a JPEG; it rejects when the browser cannot decode it.
 *
 * The video plays muted, off screen, until its first frame is shown, and that
 * frame is drawn. Drawn when a seek ends instead, Safari gives a black frame of
 * a 10-bit HEVC video (the DJI cameras'): measured on Safari 27, the seek's
 * frame was all black and the played one right, while Chromium had both right.
 * Where the browser will not play it, it seeks 0.1 second in and draws the
 * frame once shown, or FRAME_SETTLE after the seek.
 */
export function readFirstFrame(file: File): Promise<Blob> {
  const video = document.createElement("video");
  video.preload = "auto";
  video.muted = true;
  video.playsInline = true;
  // On the page, out of sight: a video that is not decodes no frame to draw in some browsers.
  video.style.cssText = "position:fixed;left:-10000px;top:0;width:2px;height:2px;opacity:0;pointer-events:none";
  document.body.append(video);
  const url = URL.createObjectURL(file);
  const done = () => {
    video.pause();
    video.removeAttribute("src");
    video.load();
    video.remove();
    URL.revokeObjectURL(url);
  };
  const frame = new Promise<Blob>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${file.name}: no frame in time`)), FRAME_TIMEOUT);
    const fail = () => {
      clearTimeout(timer);
      reject(new Error(`${file.name}: the browser cannot decode it`));
    };
    let drawn = false;
    const draw = () => {
      if (drawn) return;
      drawn = true;
      clearTimeout(timer);
      video.pause();
      void encodeFirstFrame(video).then((jpeg) => (jpeg ? resolve(jpeg) : fail()), fail);
    };
    // Once a frame is shown, or FRAME_SETTLE later where the browser does not say.
    const whenShown = () => {
      if ("requestVideoFrameCallback" in video) video.requestVideoFrameCallback(() => draw());
      setTimeout(draw, FRAME_SETTLE);
    };
    video.onerror = fail;
    video.onloadeddata = () => {
      video.play().then(whenShown, () => {
        video.onseeked = whenShown;
        video.currentTime = Math.min(0.1, (video.duration || 0) / 2);
      });
    };
  });
  video.src = url;
  return frame.finally(done);
}
