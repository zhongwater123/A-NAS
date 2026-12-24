import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A file on its own goes through the transfer center's queue over tus; each
// waits there until the test sends it, and the library then reports the
// import the test chose.
const tus = vi.hoisted(() => {
  const imports = new Map<string, unknown>();
  const asked = vi.fn((uploadId: string) => Promise.resolve(imports.get(uploadId)));
  const album = vi.fn((_albumId: string, _assetId: string) => Promise.resolve());
  class FakeTus {
    static sending = new Map<string, FakeTus>();
    static count = 0;
    static started = 0;
    url: string | null = null;
    constructor(
      readonly file: File,
      readonly options: Record<string, any>,
    ) {}
    start() {
      FakeTus.started += 1;
      FakeTus.sending.set(this.file.name, this);
    }
    send(imported: unknown) {
      const id = `up-${++FakeTus.count}`;
      imports.set(id, imported);
      this.url = `${this.options.endpoint}/${id}`;
      this.options.onUploadUrlAvailable?.();
      this.options.onProgress?.(this.file.size, this.file.size);
      this.options.onSuccess?.();
    }
    abort() {
      return Promise.resolve();
    }
  }
  return { FakeTus, imports, asked, album };
});
vi.mock("tus-js-client", () => ({ Upload: tus.FakeTus }));

import { APIError, setSession } from "../api/client";
import { session } from "../test/fixtures";
import { transfersHandlers } from "../test/handlers/transfers";
import { server } from "../test/server";
import { claimOf } from "../transfers/announcedElsewhere";
import { clearFinished } from "../transfers/records";
import { transferStore } from "../transfers/store";
import { previewOf } from "./previews";
import { useUploads } from "./uploads";

vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  waitForPhotoUpload: tus.asked,
  addToAlbum: tus.album,
}));
vi.mock("./previews", () => ({ previewOf: vi.fn(() => Promise.resolve({})) }));

const target = { libraryId: "library:mine", albumId: "album:trip", label: "相册“旅行”" };
const photos = (...names: string[]) => names.map((name) => new File(["x"], name, { type: "image/jpeg" }));
const tick = () => new Promise((settle) => setTimeout(settle, 0));
// send sends the file named, or the first one under way, and lets the
// library answer with what it became.
const send = async (name: string | undefined, imported: (id: string) => unknown) => {
  await act(async () => {
    await tick();
    const key = name ?? [...tus.FakeTus.sending.keys()][0];
    const upload = tus.FakeTus.sending.get(key);
    tus.FakeTus.sending.delete(key);
    upload?.send(imported(key));
    // Imported, added to the album, then marked done.
    for (let i = 0; i < 5; i++) await tick();
  });
};
const finish = (name?: string) =>
  send(name, (key) => ({ state: "done", offset: 1, size: 1, reused: false, assetId: `photo:${key}` }));
// fail has the library fail to import the file named; sending it again may
// help.
const fail = (name: string) =>
  send(name, () => ({
    state: "failed",
    offset: 1,
    size: 1,
    reused: false,
    error: { code: "internal_error", message: "the upload could not be imported" },
  }));
// retry sends a failed file again from the photo window.
const retry = async (result: { current: ReturnType<typeof useUploads> }, key: string) => {
  await act(async () => {
    result.current.retry(key);
    await tick();
  });
};

beforeEach(() => {
  setSession(session({ id: "user:alice", username: "alice", role: "member" }, { csrfToken: "csrf-photo" }));
  server.use(...transfersHandlers().handlers);
  transferStore.attach("user:alice");
});

afterEach(() => {
  tus.FakeTus.sending.clear();
  tus.FakeTus.started = 0;
  tus.asked.mockClear();
  tus.album.mockReset();
  tus.album.mockImplementation(() => Promise.resolve());
  tus.imports.clear();
  transferStore.reset();
  setSession();
  vi.mocked(previewOf).mockClear();
});

describe("the upload queue's count", () => {
  it("keeps counting files a view dropped once finished, and starts again after the queue was idle", async () => {
    const { result } = renderHook(() => useUploads(() => undefined));
    act(() => result.current.add(photos("a.jpg", "b.jpg", "c.jpg"), target));
    expect(result.current.run).toEqual({ total: 3, done: 0, video: false });

    await finish();
    // An album view drops finished previews at once (usePlaceUploads).
    act(() => result.current.prune());
    expect(result.current.items).toHaveLength(2);
    expect(result.current.run).toEqual({ total: 3, done: 1, video: false });

    // More chosen while these upload join the same count.
    act(() => result.current.add(photos("d.jpg"), target));
    expect(result.current.run).toEqual({ total: 4, done: 1, video: false });

    for (let left = 3; left > 0; left--) await finish();
    expect(result.current.run).toEqual({ total: 4, done: 4, video: false });

    act(() => result.current.add(photos("e.jpg"), target));
    expect(result.current.run).toEqual({ total: 1, done: 0, video: false });
  });

  it("tells each album about its own batch even while another is paused", async () => {
    const settled = vi.fn();
    const { result, unmount } = renderHook(() => useUploads(settled, { announces: true }));
    const home = { libraryId: "library:mine", albumId: "album:home", label: "相册“家”" };
    // a goes to one album; b, chosen in another, is still on its way when a is in.
    act(() => result.current.add(photos("a.jpg"), target));
    act(() => result.current.add(photos("b.jpg"), home));
    const [first, second] = transferStore.getSnapshot().batches;
    const other = transferStore.getSnapshot().uploads.find((upload) => upload.batch === second.id)!;
    act(() => transferStore.pause(other.key));
    expect(transferStore.getSnapshot().uploads.find((upload) => upload.key === other.key)?.phase).toBe("paused");
    await finish("a.jpg");
    expect(settled).toHaveBeenCalledOnce();
    expect(settled.mock.calls[0][0]).toMatchObject({ targets: [target], photos: 1 });
    expect([claimOf(first.id), claimOf(second.id)]).toEqual(["told", "waiting"]);
    act(() => result.current.prune());
    act(() => transferStore.resume(other.key));
    await finish("b.jpg");
    expect(settled).toHaveBeenCalledTimes(2);
    expect(settled.mock.calls[1][0]).toMatchObject({ targets: [home], photos: 1 });
    expect([claimOf(first.id), claimOf(second.id)]).toEqual(["told", "told"]);
    // Closing the window afterwards hands nothing back to the desktop.
    unmount();
    expect(claimOf(first.id)).toBe("told");
    await clearFinished(transferStore);
    expect(claimOf(first.id)).toBeUndefined();
    expect(claimOf(second.id)).toBeUndefined();
  });

  it("hands a completed batch back to the desktop while a second stays paused and clears claims at logout", async () => {
    const settled = vi.fn(() => false);
    const { result, unmount } = renderHook(() => useUploads(settled, { announces: true }));
    act(() => result.current.add(photos("first.jpg", "next.jpg"), target));
    act(() => result.current.add(photos("paused.jpg"), target));
    const { batches, uploads } = transferStore.getSnapshot();
    act(() => transferStore.pause(uploads[2].key));
    await finish("first.jpg");
    act(() => result.current.prune());
    expect(settled).not.toHaveBeenCalled();
    await finish("next.jpg");
    expect(settled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ photos: 2 }));
    expect(claimOf(batches[0].id)).toBeUndefined();
    expect(claimOf(batches[1].id)).toBe("waiting");
    act(() => transferStore.reset());
    expect(claimOf(batches[1].id)).toBeUndefined();
    unmount();
  });

  it("tells of a dropped file though the run's last file failed", async () => {
    const settled = vi.fn();
    const { result } = renderHook(() => useUploads(settled, { announces: true }));
    act(() => result.current.add(photos("a.jpg"), target));
    act(() => result.current.add(photos("b.jpg"), target));
    const [first, second] = transferStore.getSnapshot().batches;
    await finish("a.jpg");
    act(() => result.current.prune());
    await fail("b.jpg");
    expect(settled).toHaveBeenCalledOnce();
    expect(settled.mock.calls[0][0]).toMatchObject({ targets: [target], photos: 1 });
    expect(claimOf(first.id)).toBe("told");
    // A failure is the desktop's to tell.
    expect(claimOf(second.id)).toBe("waiting");
  });

  it.each([
    ["last, with the other file in", true, "told"],
    ["first", false, "told"],
    ["last, where what the window says cannot be seen", true, undefined],
  ] as const)("ends a batch with a file canceled %s", async (_when, canceledLast, claim) => {
    const settled = vi.fn(() => claim === "told");
    const { result, unmount } = renderHook(() => useUploads(settled, { announces: true }));
    act(() => result.current.add(photos("a.jpg", "b.jpg"), target));
    const { batches, uploads } = transferStore.getSnapshot();
    const cancel = () =>
      act(async () => {
        transferStore.cancel(uploads[1].key);
        await tick();
      });
    if (!canceledLast) await cancel();
    await finish("a.jpg");
    if (canceledLast) {
      expect(claimOf(batches[0].id)).toBe("waiting");
      await cancel();
    }
    expect(settled).toHaveBeenCalledOnce();
    expect(claimOf(batches[0].id)).toBe(claim);
    // Closing the window later brings nothing up again.
    unmount();
    expect(claimOf(batches[0].id)).toBe(claim);
  });

  it("leaves the batches of a window that shows no notice, as 剪辑中心, to the desktop", async () => {
    const settled = vi.fn();
    const { result } = renderHook(() => useUploads(settled));
    act(() => result.current.add(photos("a.jpg"), target));
    const [batch] = transferStore.getSnapshot().batches;
    expect(claimOf(batch.id)).toBeUndefined();
    await finish("a.jpg");
    expect(settled).toHaveBeenCalledOnce();
    expect(claimOf(batch.id)).toBeUndefined();
  });

  it("leaves refused files out and counts a retried one once", async () => {
    const { result } = renderHook(() => useUploads(() => undefined));
    act(() => result.current.add([...photos("a.jpg"), new File(["x"], "notes.txt", { type: "text/plain" })], target));
    expect(result.current.run).toEqual({ total: 1, done: 0, video: false });

    await fail("a.jpg");
    const failed = result.current.items.find((item) => item.name === "a.jpg");
    expect(failed?.state).toBe("failed");
    await retry(result, failed?.key ?? "");
    expect(result.current.run).toEqual({ total: 1, done: 0, video: false });
    await finish("a.jpg");
    expect(result.current.run).toEqual({ total: 1, done: 1, video: false });
  });

  it("adds a file retried after the run ended to the run it starts", async () => {
    const { result } = renderHook(() => useUploads(() => undefined));
    act(() => result.current.add(photos("a.jpg", "b.jpg"), target));
    await fail("a.jpg");
    await fail("b.jpg");
    const key = (name: string) => result.current.items.find((item) => item.name === name)?.key ?? "";

    await retry(result, key("a.jpg"));
    expect(result.current.run).toEqual({ total: 1, done: 0, video: false });
    // b is retried while a is still on its way.
    await retry(result, key("b.jpg"));
    expect(result.current.run).toEqual({ total: 2, done: 0, video: false });
    // a done while b is still on its way: 1 of 2, not 1 of 1 at 100%.
    await finish("a.jpg");
    expect(result.current.run).toEqual({ total: 2, done: 1, video: false });
    await finish("b.jpg");
    expect(result.current.run).toEqual({ total: 2, done: 2, video: false });
  });

  it("adds a file left over from an earlier run to the run under way", async () => {
    const { result } = renderHook(() => useUploads(() => undefined));
    act(() => result.current.add(photos("a.jpg"), target));
    await fail("a.jpg");
    act(() => result.current.add(photos("c.jpg", "d.jpg"), target));
    expect(result.current.run).toEqual({ total: 2, done: 0, video: false });

    await retry(result, result.current.items.find((item) => item.name === "a.jpg")?.key ?? "");
    expect(result.current.run).toEqual({ total: 3, done: 0, video: false });
  });
});

describe("a file the library took whose adding to its album failed", () => {
  it.each([
    ["the photo window", (result: { current: ReturnType<typeof useUploads> }, key: string) => retry(result, key)],
    [
      "the transfer center",
      async (result: { current: ReturnType<typeof useUploads> }, key: string) => {
        const uploadKey = result.current.items.find((item) => item.key === key)?.uploadKey ?? "";
        await act(async () => {
          transferStore.retry(uploadKey);
          await tick();
        });
      },
    ],
  ])("is only added to the album again when retried from %s", async (_from, retryFrom) => {
    tus.album.mockRejectedValueOnce(new APIError(503, "photos_unavailable", "相册服务暂时不可用"));
    const { result } = renderHook(() => useUploads(() => undefined));
    act(() => result.current.add(photos("a.jpg"), target));
    await finish("a.jpg");

    // Failed in both views, keeping the photo the library made.
    const item = () => result.current.items[0];
    const queued = () => transferStore.getSnapshot().uploads[0];
    expect(item()).toMatchObject({ state: "failed", assetId: "photo:a.jpg" });
    expect(queued()).toMatchObject({ phase: "failed", refused: { lasting: false } });
    expect(transferStore.unfinished()).toBe(0);

    await retryFrom(result, item().key);
    await act(async () => {
      for (let i = 0; i < 5; i++) await tick();
    });

    // Added this time, in both views, from the one upload sent.
    expect(item()).toMatchObject({ state: "done", assetId: "photo:a.jpg" });
    expect(queued().phase).toBe("completed");
    expect(queued().refused).toBeUndefined();
    expect(transferStore.getSnapshot().uploads).toHaveLength(1);
    expect(tus.FakeTus.started).toBe(1);
    expect(tus.asked).toHaveBeenCalledTimes(1);
    expect(tus.album.mock.calls).toEqual([
      ["album:trip", "photo:a.jpg"],
      ["album:trip", "photo:a.jpg"],
    ]);
    expect(result.current.run).toEqual({ total: 1, done: 1, video: false });
    expect(transferStore.unfinished()).toBe(0);
  });
});

describe("the upload queue's unit", () => {
  it("remembers a video in the run after a view drops it once done", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:clip");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const { result } = renderHook(() => useUploads(() => undefined));
    act(() => result.current.add([new File(["x"], "clip.mp4", { type: "video/mp4" }), ...photos("a.jpg")], target));
    expect(result.current.run).toEqual({ total: 2, done: 0, video: true });
    await finish("clip.mp4");
    act(() => result.current.prune());
    expect(result.current.items.some((item) => item.video)).toBe(false);
    expect(result.current.run).toEqual({ total: 2, done: 1, video: true });
    vi.restoreAllMocks();
  });
});

describe("refused photos", () => {
  it("still get a small copy, unless too big to decode", () => {
    const huge = new File(["x"], "panorama.jpg", { type: "image/jpeg" });
    Object.defineProperty(huge, "size", { value: 300 * 1024 ** 2 });
    const odd = new File(["x"], "scan.tiff", { type: "image/tiff" });
    const { result } = renderHook(() => useUploads(() => undefined));
    act(() => result.current.add([huge, odd], target));
    expect(result.current.items.every((item) => item.rejected)).toBe(true);
    expect(vi.mocked(previewOf).mock.calls.map(([file]) => file.name)).toEqual(["scan.tiff"]);
  });
});
