import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { onSessionEnded } from "../api/client";
import { aheadOf, StreamFeed } from "./streamFeed";

// Each chunk of the fake stream holds five seconds of video.
const chunkSeconds = 5;

function ranges(list: [number, number][]): TimeRanges {
  return {
    length: list.length,
    start: (index: number) => list[index][0],
    end: (index: number) => list[index][1],
  } as TimeRanges;
}

class FakeBuffer extends EventTarget {
  updating = false;
  end = 0;
  start = 0;
  // fail refuses what is appended.
  fail = false;
  // quota is how many seconds the browser holds at most.
  quota = Infinity;
  get buffered() {
    return ranges(this.end > this.start ? [[this.start, this.end]] : []);
  }
  appendBuffer() {
    if (this.fail) throw new Error("decode failed");
    if (this.end - this.start >= this.quota) throw new DOMException("full", "QuotaExceededError");
    this.updating = true;
    queueMicrotask(() => {
      this.end += chunkSeconds;
      this.updating = false;
      this.dispatchEvent(new Event("updateend"));
    });
  }
  remove(_: number, end: number) {
    this.updating = true;
    queueMicrotask(() => {
      this.start = end;
      this.updating = false;
      this.dispatchEvent(new Event("updateend"));
    });
  }
}

class FakeSource extends EventTarget {
  static last: FakeSource;
  static failAdd = false;
  readyState = "closed";
  duration = NaN;
  ended = false;
  buffer = new FakeBuffer();
  constructor() {
    super();
    FakeSource.last = this;
  }
  static isTypeSupported() {
    return true;
  }
  addSourceBuffer() {
    if (FakeSource.failAdd) throw new DOMException("unsupported", "NotSupportedError");
    return this.buffer;
  }
  endOfStream() {
    this.ended = true;
    this.readyState = "ended";
  }
  open() {
    this.readyState = "open";
    this.dispatchEvent(new Event("sourceopen"));
  }
}

function stream(total: number) {
  let pulled = 0;
  const canceled = vi.fn();
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array([pulled]));
        if (pulled === total) controller.close();
      },
      cancel: canceled,
    },
    { highWaterMark: 0 },
  );
  return { body, canceled, pulled: () => pulled };
}

beforeEach(() => {
  FakeSource.failAdd = false;
  vi.stubGlobal("MediaSource", FakeSource);
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:feed");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// open feeds an element what the device answers, reading 30 seconds ahead of
// the picture and again below 15.
function open(answer: () => Partial<Response>) {
  const fetched = async () => ({ ok: true, status: 200, ...answer() });
  vi.stubGlobal("fetch", vi.fn(fetched));
  const video = { currentTime: 0 } as HTMLVideoElement;
  const told = { onError: vi.fn(), onFallback: vi.fn() };
  const feed = new StreamFeed("/stream", "video/mp4", () => video, { ahead: 30, resume: 15, ...told });
  expect(feed.url).toBe("blob:feed");
  const { buffer } = FakeSource.last;
  return { video, buffer, ...told, start: () => FakeSource.last.open() };
}
const refused = (status: number, code: string) => () => ({
  ok: false,
  status,
  json: async () => ({ error: { code, message: "private server detail" } }),
});

describe("StreamFeed", () => {
  it("reads until enough is buffered ahead, then waits for playback", async () => {
    vi.useFakeTimers();
    const source = stream(100);
    const { video, buffer, start } = open(() => ({ body: source.body }));
    start();
    await vi.advanceTimersByTimeAsync(2000);
    // Six chunks make thirty seconds; the feed stops reading there.
    expect(buffer.end).toBe(30);
    const read = source.pulled();
    await vi.advanceTimersByTimeAsync(5000);
    expect(source.pulled()).toBe(read);
    // Playback uses some; below fifteen seconds ahead it reads again.
    video.currentTime = 16;
    await vi.advanceTimersByTimeAsync(2000);
    expect(buffer.end).toBe(50);
  });

  it("waits while the browser's buffer is full, however long playback is paused", async () => {
    vi.useFakeTimers();
    const { video, buffer, start, onError } = open(() => ({ body: stream(100).body }));
    buffer.quota = 20;
    start();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(buffer.end).toBe(20);
    // Playing on frees what is ten seconds behind, and the feed reads again.
    video.currentTime = 15;
    await vi.advanceTimersByTimeAsync(2000);
    expect(buffer.end).toBeGreaterThan(20);
    expect(onError).not.toHaveBeenCalled();
  });

  it("ends the stream when the device has sent all of it", async () => {
    const { buffer, start } = open(() => ({ body: stream(3).body }));
    start();
    await vi.waitFor(() => expect(FakeSource.last.ended).toBe(true));
    expect(buffer.end).toBe(15);
  });

  it("falls back when the browser does not take this kind of stream", async () => {
    FakeSource.failAdd = true;
    const { start, onFallback } = open(() => ({}));
    start();
    await vi.waitFor(() => expect(onFallback).toHaveBeenCalledOnce());
  });

  it.each([
    { sent: 0, told: "falls back" },
    { sent: 2, told: "says so" },
  ])("$told and frees the device when the decoder refuses the stream after $sent pieces", async ({ sent }) => {
    const { body, pulled, canceled } = stream(100);
    const { buffer, start, onError, onFallback } = open(() => ({ body }));
    buffer.addEventListener("updateend", () => (buffer.fail = pulled() >= sent));
    buffer.fail = sent === 0;
    start();
    await vi.waitFor(() => expect(canceled).toHaveBeenCalledOnce());
    expect(onFallback.mock.calls).toEqual(sent ? [] : [[]]);
    expect(onError.mock.calls).toEqual(sent ? [["播放中断，请重试"]] : []);
  });

  it.each([
    [503, "media_busy", "设备正在为其他人转码，请稍后再试。", 0],
    [401, "unknown", "登录已失效或账号不可用，请重新登录", 1],
  ])("says why the device refused with %i %s", async (status, code, says, ends) => {
    const ended = vi.fn();
    onTestFinished(onSessionEnded(ended));
    const { start, onError } = open(refused(status, code));
    start();
    await vi.waitFor(() => expect(onError.mock.calls).toEqual([[says]]));
    expect(ended).toHaveBeenCalledTimes(ends);
  });

  it("measures what plays on without a gap", () => {
    const held = ranges([
      [0, 20],
      [40, 60],
    ]);
    expect(aheadOf(held, 5)).toBe(15);
    expect(aheadOf(held, 30)).toBe(0);
    expect(aheadOf(held, 39.8)).toBeCloseTo(20.2);
  });
});
