import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { pool } from "../app/resources";
import { metadataOf, readFirstFrame, readMetadata, refusal, takenAt, UnreadableError } from "./localRead";
import { inLocalOffset } from "./time";

// In the browser the build gives the WebAssembly an address; under Node the
// library reads it from disk.
vi.mock("mediainfo.js/MediaInfoModule.wasm?url", () => ({
  default: fileURLToPath(import.meta.resolve("mediainfo.js/MediaInfoModule.wasm")),
}));

// The tests hold in any time zone the machine is in: a time without an
// offset is compared with inLocalOffset.
const modified = new Date("2026-10-07T02:00:00Z");

describe("reading a video in the browser", () => {
  it("takes MP4, MOV and M4V up to 4 GiB", () => {
    expect(refusal({ name: "IMG_0001.MOV", size: 1 })).toBeUndefined();
    expect(refusal({ name: "a.m4v", size: 4 * 1024 ** 3 })).toBeUndefined();
    expect(refusal({ name: "a.mkv", size: 1 })).toBe("format");
    // An empty file is no video: the server would refuse the whole list.
    expect(refusal({ name: "IMG_0002.MOV", size: 0 })).toBe("format");
    expect(refusal({ name: "a.mp4", size: 4 * 1024 ** 3 + 1 })).toBe("too_large");
  });

  it("keeps the offset a phone wrote where it was shot", () => {
    // As mediainfo.js reads an iPhone's com.apple.quicktime.creationdate.
    expect(takenAt({ Recorded_Date: "2026-09-27 13:19:05+13:00" }, modified)).toBe("2026-09-27T13:19:05+13:00");
    expect(takenAt({ Recorded_Date: "2026-09-27T13:19:05+1300" }, modified)).toBe("2026-09-27T13:19:05+13:00");
  });

  it("puts a time in UTC in the browser's offset, and uses the change time without one", () => {
    const local = inLocalOffset(new Date("2026-09-29T07:06:23Z"));
    expect(takenAt({ Encoded_Date: "2026-09-29 07:06:23 UTC" }, modified)).toBe(local);
    expect(takenAt({ Recorded_Date: "2026-09-29 07:06:23 UTC" }, modified)).toBe(local);
    // A camera's empty date is no date.
    expect(takenAt({ Encoded_Date: "1904-01-01 00:00:00 UTC" }, modified)).toBe(inLocalOffset(modified));
    expect(takenAt(undefined, modified)).toBe(inLocalOffset(modified));
  });

  it("gives the size as shown, after a quarter turn", () => {
    const tracks = (rotation: string) => ({
      general: { Duration: "6.252", Recorded_Date: "2026-09-27 13:19:05+13:00" },
      video: { Width: 1920, Height: 1080, Rotation: rotation },
    });
    expect(metadataOf(tracks("90.000"), modified)).toEqual({
      duration: 6.252,
      width: 1080,
      height: 1920,
      takenAt: "2026-09-27T13:19:05+13:00",
    });
    expect(metadataOf(tracks("180.000"), modified)).toMatchObject({ width: 1920, height: 1080 });
    expect(metadataOf({ general: { Duration: 3 } }, modified)).toBeUndefined();
  });
});

// Two-second grey clips ffmpeg made, 1–2 KB each (testdata/README.md):
// what the library itself says of them, read as the browser reads a File.
describe("reading a video with mediainfo.js", () => {
  const clip = (name: string) =>
    new File([readFileSync(`src/videocut/lib/testdata/${name}`)], name, {
      lastModified: modified.getTime(),
    });

  it("reads a phone's clip: its offset, and its size after a quarter turn", async () => {
    expect(await readMetadata(clip("quarter-turn.mov"))).toEqual({
      duration: 2,
      width: 16,
      height: 32,
      takenAt: "2026-09-27T13:19:05+13:00",
    });
  });

  it("reads a camera's clip that has only UTC", async () => {
    expect(await readMetadata(clip("utc-only.mp4"))).toEqual({
      duration: 2,
      width: 32,
      height: 16,
      takenAt: inLocalOffset(new Date("2026-09-29T07:06:23Z")),
    });
  });

  it("rejects a file that is no video", async () => {
    await expect(readMetadata(new File([new Uint8Array(64)], "zeros.mp4"))).rejects.toThrow("not a video");
  });

  // #952 P2-13: a file the browser fails to read is read again, the others
  // going on meanwhile, one analysis at a time.
  it("reads 200 files one after another, four at a time, the ones after a failed read too", async () => {
    const run = pool(4);
    const files = Array.from({ length: 200 }, (_, i) =>
      i % 10 === 3 ? new File([new Uint8Array(64)], `zeros-${i}.mp4`) : clip("quarter-turn.mov"),
    );
    const read = await Promise.all(files.map((file) => run(() => readMetadata(file)).then(() => "read", String)));
    expect(read.filter((said) => said === "read")).toHaveLength(180);
    expect(read.filter((said) => said.includes("not a video"))).toHaveLength(20);
  });

  describe("a file the browser cannot read", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    // flaky is a file the browser refuses to read the first times it is
    // read, as Chrome does with NotReadableError.
    const flaky = (file: File, refusals: number) => {
      const slice = file.slice.bind(file);
      let left = refusals;
      const reads = { count: 0 };
      Object.assign(file, {
        slice: (start?: number, end?: number) => {
          reads.count += 1;
          if (left <= 0) return slice(start, end);
          left -= 1;
          const refused = new DOMException("The requested file could not be read", "NotReadableError");
          return { arrayBuffer: () => Promise.reject(refused) };
        },
      });
      return { file, reads };
    };
    const settle = async (reading: Promise<unknown>) => {
      const outcome: { value?: unknown; error?: unknown; done: boolean } = { done: false };
      reading.then(
        (value) => Object.assign(outcome, { value, done: true }),
        (error: unknown) => Object.assign(outcome, { error, done: true }),
      );
      // The waits are faked: the reading itself runs between them. Ten
      // seconds of them at most, more than all the waits together.
      for (let step = 0; step < 100 && !outcome.done; step += 1) {
        await vi.advanceTimersByTimeAsync(100);
        await new Promise((resolve) => setImmediate(resolve));
      }
      return outcome;
    };

    it("reads it again a moment later", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      const { file, reads } = flaky(clip("quarter-turn.mov"), 2);
      const outcome = await settle(readMetadata(file));
      expect(outcome.value).toMatchObject({ width: 16, height: 32 });
      expect(reads.count).toBeGreaterThan(2);
    });

    it("says what the browser said once it gives up, not mediainfo.js's Unknown error", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      const { file, reads } = flaky(clip("quarter-turn.mov"), Number.POSITIVE_INFINITY);
      const { error } = await settle(readMetadata(file));
      expect(error).toBeInstanceOf(UnreadableError);
      expect(String(error)).toContain("NotReadableError");
      expect((error as Error).cause).toBeInstanceOf(DOMException);
      // Read once, then once after each of the two waits.
      expect(reads.count).toBe(3);
    });
  });
});

it("shrinks a decoded portrait frame if quality alone cannot bring it below 128 KiB", async () => {
  vi.stubGlobal(
    "URL",
    Object.assign(class extends URL {}, { createObjectURL: () => "blob:video", revokeObjectURL: vi.fn() }),
  );
  vi.spyOn(HTMLVideoElement.prototype, "videoWidth", "get").mockReturnValue(2160);
  vi.spyOn(HTMLVideoElement.prototype, "videoHeight", "get").mockReturnValue(3840);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  const draw = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: draw,
  } as unknown as CanvasRenderingContext2D);
  const attempts: Array<{ width: number; height: number; quality?: number }> = [];
  const fitting = new Blob([new Uint8Array(100 << 10)], { type: "image/jpeg" });
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (
    this: HTMLCanvasElement,
    callback,
    type,
    quality,
  ) {
    attempts.push({ width: this.width, height: this.height, quality });
    callback(this.height > 240 ? new Blob([new Uint8Array(129 << 10)], { type }) : fitting);
  });
  try {
    const result = readFirstFrame(new File(["video"], "portrait.mp4"));
    const video = document.querySelector("video");
    expect(video).not.toBeNull();
    video?.dispatchEvent(new Event("loadeddata"));
    await expect(result).resolves.toBe(fitting);
    expect(attempts).toEqual([
      { width: 270, height: 480, quality: 0.8 },
      { width: 270, height: 480, quality: 0.6 },
      { width: 203, height: 360, quality: 0.6 },
      { width: 135, height: 240, quality: 0.6 },
    ]);
    expect(draw.mock.calls).toEqual([
      [video, 0, 0, 270, 480],
      [video, 0, 0, 203, 360],
      [video, 0, 0, 135, 240],
    ]);
    expect(document.querySelector("video")).toBeNull();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
