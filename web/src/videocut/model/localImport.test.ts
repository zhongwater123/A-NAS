import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { APIError } from "../../api/client";
import { http, server } from "../../test/server";
import {
  addFiles,
  createProject,
  deleteProject,
  generate,
  getProject,
  removeFile,
  report,
  resumeUpload,
  updateSelection,
} from "../api/client";
import type { Metadata } from "../lib/localRead";
import { SAMPLE_ID, VenusFake } from "../mocks/fake";
import { videocutHandlers } from "../mocks/handlers";
import { createImportTracking } from "../model/importTracking";
import { pool } from "../model/pool";
import { createLocalImport, type ImportAPI, ListEmptied, type LocalImport, missingFiles } from "./localImport";

const modified = Date.parse("2026-11-20T08:00:00Z");
const video = (name: string, bytes = 10) => new File([new Uint8Array(bytes)], name, { lastModified: modified });

// reader stands in for mediainfo.js and <video>: a file whose name has
// "bad" cannot be read until fixed, and held files wait until let go.
function fakeReader() {
  const waiting = new Map<string, () => void>();
  const reader = {
    held: new Set<string>(),
    broken: true,
    async metadata(file: File): Promise<Metadata> {
      if (reader.held.has(file.name)) await new Promise<void>((go) => waiting.set(file.name, go));
      if (reader.broken && file.name.includes("bad")) throw new Error("not a video");
      return { duration: 8, width: 1920, height: 1080, takenAt: "2026-11-02T20:00:00+08:00" };
    },
    frame: async () => new Blob(["jpeg"], { type: "image/jpeg" }),
    release(name: string) {
      reader.held.delete(name);
      waiting.get(name)?.();
      waiting.delete(name);
    },
    letGo() {
      reader.held.clear();
      for (const go of waiting.values()) go();
      waiting.clear();
    },
  };
  return reader;
}

let fake: VenusFake;
let requests: string[];
const stores: LocalImport[] = [];
const tab = (reader = fakeReader()) => {
  const store = createLocalImport({ reader, run: (task) => task() });
  stores.push(store);
  return { store, reader };
};
const thumbnailTab = (thumbnail: ImportAPI["thumbnail"]) => {
  const store = createLocalImport({
    reader: fakeReader(),
    run: (task) => task(),
    api: {
      create: async (files) => fake.create("thumbnail-test", files).project,
      add: addFiles,
      thumbnail,
      remove: removeFile,
      report,
      delete: deleteProject,
      select: updateSelection,
    },
  });
  stores.push(store);
  return store;
};
const settled = (store: LocalImport) =>
  vi.waitFor(() =>
    expect(store.getSnapshot().entries.every((e) => e.state === "read" || e.state === "failed")).toBe(true),
  );
const record = ({ request }: { request: Request }) => {
  requests.push(`${request.method} ${new URL(request.url).pathname}`);
};

beforeEach(() => {
  fake = new VenusFake({ advanceOnRead: false, uploadsArrive: false });
  server.use(...videocutHandlers(fake, http));
  requests = [];
  server.events.on("request:start", record);
});

afterEach(() => {
  server.events.removeListener("request:start", record);
  // Stops their 报到 timers.
  for (const store of stores.splice(0)) store.clear();
  vi.useRealTimers();
});

describe("reading files in the browser", () => {
  it("reads the files dropped and sends nothing until 下一步, and no video at all (导入时不上传)", async () => {
    const { store } = tab();
    const files = Array.from({ length: 24 }, (_, i) => video(`${i}.mov`));
    expect(await store.addToPanel(files)).toMatchObject({
      keys: expect.objectContaining({ length: 24 }),
      format: 0,
      tooLarge: 0,
      overLimit: 0,
    });
    await settled(store);
    expect(store.getSnapshot().entries.every((e) => e.metadata?.duration === 8 && e.frame)).toBe(true);
    expect(requests).toEqual([]);
    const project = await store.create();
    expect(project).toMatchObject({ state: "pending", fileCount: 24, filesRead: 24 });
    expect(project.files.every((file) => file.read && file.duration === 8)).toBe(true);
    await store.tick();
    expect(requests[0]).toBe("POST /api/v1/videocut/projects");
    expect(requests.slice(1).sort()).toEqual(
      project.files
        .map(
          (file) =>
            `PUT /api/v1/videocut/projects/${encodeURIComponent(project.id)}/files/${encodeURIComponent(file.id)}/thumbnail`,
        )
        .sort(),
    );
    expect(fake.assetsOf(project.id)).toEqual([]);
  });

  it("keeps in the console why a file was not read, or has no first frame (#952)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const reader = fakeReader();
    const unframed = new Error("no frame in time");
    reader.frame = () => Promise.reject(unframed);
    const { store } = tab(reader);
    await store.addToPanel([video("bad.mov"), video("good.mov")]);
    await settled(store);
    expect(store.getSnapshot().entries.map((e) => e.state)).toEqual(["failed", "read"]);
    expect(warn).toHaveBeenCalledWith("Venus could not read bad.mov", new Error("not a video"));
    expect(warn).toHaveBeenCalledWith("Venus has no first frame of good.mov", unframed);
    warn.mockRestore();
  });

  it("makes one project when 下一步 is asked again before the first answers", async () => {
    const { store } = tab();
    await store.addToPanel([video("a.mov")]);
    await settled(store);
    const [first, second] = await Promise.all([store.create(), store.create()]);
    expect(second.id).toBe(first.id);
    await store.tick();
    expect(requests).toEqual([
      "POST /api/v1/videocut/projects",
      `PUT /api/v1/videocut/projects/${encodeURIComponent(first.id)}/files/${encodeURIComponent(first.files[0].id)}/thumbnail`,
    ]);
    expect(store.getSnapshot().panel).toBe(first.id);
  });

  it("treats a different import draft as a different request in the fake", () => {
    const files = [{ name: "a.mov", size: 10, modifiedAt: new Date(modified).toISOString(), read: false }];
    const draft = "import:a";
    const first = fake.create("same", files, draft);
    expect(fake.create("same", files, draft).project.id).toBe(first.project.id);
    expect(() => fake.create("same", files, "import:b")).toThrow("conflict");
  });

  it("retries a lost create response with the original draft request even after local metadata arrives", async () => {
    const reader = fakeReader();
    reader.held.add("a.mov");
    const tracking = createImportTracking(() => undefined);
    const store = createLocalImport({ reader, telemetry: tracking, run: (task) => task() });
    stores.push(store);
    const bodies: unknown[] = [];
    server.use(
      http.post("/api/v1/videocut/projects", async ({ request, response }) => {
        const body = await request.json();
        bodies.push(body);
        const { project, created } = fake.create(body.requestKey, body.files, body.importDraftId);
        return created ? HttpResponse.error() : response(200).json(project);
      }),
    );
    await store.addToPanel([video("a.mov")]);
    await expect(store.create()).rejects.toMatchObject({ status: 0 });
    reader.letGo();
    await settled(store);
    const work = await store.create();
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toEqual(bodies[0]);
    await vi.waitFor(async () => expect((await getProject(work.id)).filesRead).toBe(1));
  });

  it("a discarded draft's late response does not replace a newer draft's retry key", async () => {
    const store = createLocalImport({
      reader: fakeReader(),
      telemetry: createImportTracking(() => undefined),
      run: (task) => task(),
    });
    stores.push(store);
    let finishOld = () => {};
    const oldResponse = new Promise<void>((resolve) => {
      finishOld = resolve;
    });
    const bodies: { requestKey: string; importDraftId?: string }[] = [];
    server.use(
      http.post("/api/v1/videocut/projects", async ({ request, response }) => {
        const body = await request.json();
        bodies.push(body);
        const { project, created } = fake.create(body.requestKey, body.files, body.importDraftId);
        if (bodies.length === 1) {
          await oldResponse;
        } else if (created) return HttpResponse.error();
        return response(200).json(project);
      }),
    );
    const discarded = await store.addToPanel([video("discarded.mov")]);
    await settled(store);
    const old = store.create();
    try {
      await vi.waitFor(() => expect(bodies).toHaveLength(1));
      store.forget(discarded.keys[0]);
      await store.addToPanel([video("new.mov")]);
      await settled(store);
      await expect(store.create()).rejects.toMatchObject({ status: 0 });
      finishOld();
      await expect(old).rejects.toBeInstanceOf(ListEmptied);
      expect((await store.create()).files[0].name).toBe("new.mov");
      expect(bodies).toHaveLength(3);
      expect(bodies[0].importDraftId).toMatch(/^import:/);
      expect(bodies[1].importDraftId).toMatch(/^import:/);
      expect(bodies[0].importDraftId).not.toBe(bodies[1].importDraftId);
      expect(bodies[2]).toEqual(bodies[1]);
    } finally {
      finishOld();
    }
  });

  it("retries a conflicting import once with a new draft and request key", async () => {
    const store = createLocalImport({
      reader: fakeReader(),
      telemetry: createImportTracking(() => undefined),
      run: (task) => task(),
    });
    stores.push(store);
    const bodies: { requestKey: string; importDraftId?: string; files: unknown }[] = [];
    server.use(
      http.post("/api/v1/videocut/projects", async ({ request, response }) => {
        const body = await request.json();
        bodies.push(body);
        if (bodies.length === 1)
          return response(409).json({ error: { code: "conflict", message: "draft already linked" } });
        return response(201).json(fake.create(body.requestKey, body.files, body.importDraftId).project);
      }),
    );
    await store.addToPanel([video("content.mov")]);
    await settled(store);
    expect((await store.create()).files[0].name).toBe("content.mov");
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toMatchObject({ files: bodies[0].files });
    expect(bodies[0].importDraftId).toMatch(/^import:/);
    expect(bodies[1].importDraftId).toMatch(/^import:/);
    expect(bodies[1].importDraftId).not.toBe(bodies[0].importDraftId);
    expect(bodies[1].requestKey).not.toBe(bodies[0].requestKey);
  });

  it("allows the prepare page to open while thumbnail transfers and the unload guard remain active", async () => {
    let finish = () => {};
    const response = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.useFakeTimers();
    const received: AbortSignal[] = [];
    const store = thumbnailTab(async (_projectId, _fileId, _jpeg, signal) => {
      received.push(signal);
      await response;
    });
    const leaving = () => new Event("beforeunload", { cancelable: true });
    try {
      await store.addToPanel(Array.from({ length: 5 }, (_, index) => video(`slow-${index}.mov`)));
      await settled(store);
      const created = vi.fn();
      const making = store.create().then(created);
      await vi.advanceTimersByTimeAsync(0);
      expect(created).toHaveBeenCalledWith(expect.objectContaining({ state: "pending" }));
      await making;
      expect(received).toHaveLength(4);
      expect(received.every((signal) => !signal.aborted)).toBe(true);
      expect(window.dispatchEvent(leaving())).toBe(false);
      const snapshot = store.getSnapshot();
      finish();
      await vi.waitFor(() => expect(received).toHaveLength(5));
      await vi.waitFor(() => expect(window.dispatchEvent(leaving())).toBe(true));
      expect(store.getSnapshot()).toBe(snapshot);
    } finally {
      finish();
    }
  });

  it.each([400, 404, 413, 403, 409, 503, "network", "timeout"])(
    "stops retrying thumbnail uploads after %s and releases the unload guard",
    async (failure) => {
      vi.useFakeTimers();
      const error =
        typeof failure === "number"
          ? new APIError(failure, "thumbnail_failed")
          : failure === "timeout"
            ? new DOMException("timed out", "TimeoutError")
            : new TypeError("network error");
      const thumbnail = vi.fn().mockRejectedValue(error);
      const store = thumbnailTab(thumbnail);
      const canLeave = () => window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
      const immediate = failure === 400 || failure === 404 || failure === 413;
      await store.addToPanel([video("clip.mov")]);
      await settled(store);
      await store.create();
      await vi.advanceTimersByTimeAsync(0);
      expect(thumbnail).toHaveBeenCalledTimes(1);
      expect(canLeave()).toBe(immediate);
      if (!immediate) {
        await vi.advanceTimersByTimeAsync(30_000);
        expect(thumbnail).toHaveBeenCalledTimes(2);
        expect(canLeave()).toBe(false);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(thumbnail).toHaveBeenCalledTimes(3);
      }
      expect(canLeave()).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(90_000);
      expect(thumbnail).toHaveBeenCalledTimes(immediate ? 1 : 3);
    },
  );

  it("takes a file off the project before waiting for any thumbnail when × is clicked during 下一步", async () => {
    const { store, reader } = tab();
    reader.held.add("b.mov");
    await store.addToPanel([video("a.mov"), video("b.mov")]);
    await vi.waitFor(() => expect(store.getSnapshot().entries[0].state).toBe("read"));
    const making = store.create();
    store.forget(store.getSnapshot().entries[1].key);
    const project = await making;
    await store.tick();
    expect(requests[1]).toMatch(/^DELETE .*\/files\//);
    expect(project.files.map((file) => file.name)).toEqual(["a.mov"]);
    expect(await getProject(project.id)).toMatchObject({ state: "pending", fileCount: 1 });
    // Nothing is left to report: the project is not dropped two minutes later.
    requests = [];
    await store.tick();
    expect(requests).toEqual([]);
  });

  it("reads the new import list before queued files of the closed list", async () => {
    const reader = fakeReader();
    const store = createLocalImport({ reader, run: pool(4) });
    stores.push(store);
    const old = Array.from({ length: 5 }, (_, i) => `old-${i}.mov`);
    for (const name of old) reader.held.add(name);
    try {
      await store.addToPanel([video("seed.mov"), ...old.map((name) => video(name))]);
      await vi.waitFor(() => expect(store.getSnapshot().entries[0].state).toBe("read"));
      const first = await store.create();
      store.leavePanel(first.id);
      await store.addToPanel([video("new.mov")]);

      reader.release(old[0]);
      await vi.waitFor(() =>
        expect(store.getSnapshot().entries.find((entry) => entry.file.name === "new.mov")?.state).toBe("read"),
      );
      const second = await store.create();
      expect(second.id).not.toBe(first.id);
      expect(second.files.map((file) => file.name)).toEqual(["new.mov"]);
      expect(store.getSnapshot().entries.find((entry) => entry.file.name === old[4])?.projectId).toBe(first.id);
    } finally {
      reader.letGo();
      await settled(store);
    }
  });

  it("leaves files of other formats, past 4 GiB and past 200, and says how many", async () => {
    const { store } = tab();
    const huge = video("huge.mp4");
    Object.defineProperty(huge, "size", { value: 4 * 1024 ** 3 + 1 });
    const many = Array.from({ length: 201 }, (_, i) => video(`${i}.mp4`));
    expect(await store.addToPanel([video("a.mkv"), huge, ...many, many[0]])).toMatchObject({
      keys: expect.objectContaining({ length: 200 }),
      format: 1,
      tooLarge: 1,
      overLimit: 1,
    });
  });

  it("makes the project of what is read so far, and tells the rest as each is read", async () => {
    const { store, reader } = tab();
    reader.held.add("b.mov");
    await store.addToPanel([video("a.mov"), video("b.mov")]);
    await vi.waitFor(() => expect(store.getSnapshot().entries[0].state).toBe("read"));
    const project = await store.create();
    expect(project).toMatchObject({ state: "importing", filesRead: 1 });
    reader.letGo();
    await vi.waitFor(async () => expect((await getProject(project.id)).state).toBe("pending"));
    // Files chosen again (继续选择) go to the same project.
    expect(await store.addToPanel([video("c.mov")])).toMatchObject({ keys: expect.objectContaining({ length: 1 }) });
    await vi.waitFor(async () => {
      const current = await getProject(project.id);
      expect(current.filesRead).toBe(3);
      expect(current.files.map((file) => file.hasThumbnail)).toEqual([true, true, true]);
    });
  });

  it("deselects a file it could not read, and selects it again once a retry reads it", async () => {
    const { store, reader } = tab();
    await store.addToPanel([video("a.mov"), video("bad.mov")]);
    await settled(store);
    const { id } = await store.create();
    let project = await getProject(id);
    expect(project.files[1]).toMatchObject({ read: true, readFailed: true, selected: false });
    reader.broken = false;
    const key = store.getSnapshot().entries[1].key;
    store.retry(key, id);
    await vi.waitFor(async () => {
      project = await getProject(id);
      expect(project.files[1]).toMatchObject({ readFailed: false, selected: true });
    });
  });

  it("answers a 重试 asked again while it reads as the first, not as a failure", async () => {
    const { store, reader } = tab();
    await store.addToPanel([video("a.mov"), video("bad.mov")]);
    await settled(store);
    const { id } = await store.create();
    reader.broken = false;
    reader.held.add("bad.mov");
    const key = store.getSnapshot().entries[1].key;
    const first = store.retry(key, id);
    const again = store.retry(key, id);
    reader.letGo();
    expect(await Promise.all([first, again])).toEqual([true, true]);
  });

  it("estimates from the files read, not from one that failed at once (约N分钟)", async () => {
    // Each look at the clock is 100 ms on.
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => (now += 100));
    try {
      const { store, reader } = tab();
      const { id } = await store.addToPanel([video("seed.mov")]).then(() => settled(store).then(() => store.create()));
      const names = Array.from({ length: 60 }, (_, i) => `${i}.mov`);
      for (const name of names) reader.held.add(name);
      await store.addToProject(id, [video("bad.mov"), ...names.map((name) => video(name))], 100);
      // bad.mov failed at once: it says nothing of the 60 left.
      await vi.waitFor(() => expect(store.getSnapshot().entries.some((e) => e.state === "failed")).toBe(true));
      expect(store.getSnapshot().minutesLeft[id]).toBeUndefined();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("waits for 3 files read before 约N分钟, and estimates again once files are added, not when refused", async () => {
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      // Each file is read when let go by name.
      const gates = new Map<string, () => void>();
      const metadata: Metadata = { duration: 8, width: 1920, height: 1080, takenAt: "2026-11-02T20:00:00+08:00" };
      const reader = {
        metadata: (file: File) => new Promise<Metadata>((go) => gates.set(file.name, () => go(metadata))),
        frame: async () => new Blob(["jpeg"], { type: "image/jpeg" }),
      };
      const store = createLocalImport({ reader, run: (task) => task() });
      stores.push(store);
      const read = async (name: string) => {
        await vi.waitFor(() => expect(gates.has(name)).toBe(true));
        gates.get(name)?.();
        await vi.waitFor(() =>
          expect(store.getSnapshot().entries.find((e) => e.file.name === name)?.state).toBe("read"),
        );
      };
      await store.addToPanel([video("seed.mov")]);
      await read("seed.mov");
      const { id } = await store.create();
      const minutes = () => store.getSnapshot().minutesLeft[id];
      await store.addToProject(
        id,
        Array.from({ length: 10 }, (_, i) => video(`${i}.mov`)),
        100,
      );
      now = 1_000;
      await read("0.mov");
      // One short file read in a second says little of the 9 left.
      expect(minutes()).toBeUndefined();
      now = 3_000;
      await read("1.mov");
      await read("2.mov");
      expect(minutes()).toBe(1);
      // 添加素材: 100 more, estimated again from here.
      await store.addToProject(
        id,
        Array.from({ length: 100 }, (_, i) => video(`more-${i}.mov`)),
        100,
      );
      expect(minutes()).toBeUndefined();
      now = 20_000;
      await read("3.mov");
      // One file in 17 seconds, 106 left.
      expect(minutes()).toBe(31);
      // Files the server does not take leave the estimate as it was.
      server.use(
        http.post("/api/v1/videocut/projects/{projectId}/files", ({ response }) =>
          response(409).json({ error: { code: "project_state", message: "x" } }),
        ),
      );
      await expect(store.addToProject(id, [video("refused.mov")], 100)).rejects.toMatchObject({
        code: "project_state",
      });
      expect(minutes()).toBe(31);
      // And the file it did not take, being read already, is not this tab's either.
      expect(store.getSnapshot().entries.some((e) => e.file.name === "refused.mov")).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("selects a retried file again on the next 报到 when selecting it failed", async () => {
    const { store, reader } = tab();
    await store.addToPanel([video("a.mov"), video("bad.mov")]);
    await settled(store);
    const { id } = await store.create();
    reader.broken = false;
    server.use(
      http.patch(
        "/api/v1/videocut/projects/{projectId}/selection",
        // The network dropped.
        () => HttpResponse.error(),
        { once: true },
      ),
    );
    expect(await store.retry(store.getSnapshot().entries[1].key, id)).toBe(true);
    expect((await getProject(id)).files[1]).toMatchObject({ readFailed: false, selected: false });
    await store.tick();
    expect((await getProject(id)).files[1]).toMatchObject({ readFailed: false, selected: true });
  });

  it("tells a retry that reads while its failure is still being told, and selects it again", async () => {
    const reader = fakeReader();
    // The next file told waits until let go; answered says it was answered.
    let hold = false;
    let release = () => {};
    const held = new Promise<void>((go) => {
      release = go;
    });
    let answered: Promise<unknown> = Promise.resolve();
    const store = createLocalImport({
      reader,
      run: (task) => task(),
      api: {
        create: createProject,
        add: (projectId, files) => {
          if (!hold) return addFiles(projectId, files);
          hold = false;
          const told = held.then(() => addFiles(projectId, files));
          answered = told;
          return told;
        },
        thumbnail: async () => undefined,
        remove: removeFile,
        report,
        delete: deleteProject,
        select: updateSelection,
      },
    });
    stores.push(store);
    await store.addToPanel([video("a.mov")]);
    await settled(store);
    const { id } = await store.create();
    reader.held.add("bad.mov");
    await store.addToProject(id, [video("bad.mov")], 1);
    hold = true;
    reader.letGo();
    await vi.waitFor(() => expect(store.getSnapshot().entries[1].state).toBe("failed"));
    // 重试 while the failure is being told; its answer comes before the
    // file is read again.
    reader.broken = false;
    reader.held.add("bad.mov");
    const retried = store.retry(store.getSnapshot().entries[1].key, id);
    release();
    await answered;
    await new Promise((go) => setTimeout(go, 0));
    reader.letGo();
    expect(await retried).toBe(true);
    expect((await getProject(id)).files[1]).toMatchObject({ read: true, readFailed: false, selected: true });
  });

  it("tells nothing more to a project generated before a retry was selected again", async () => {
    const { store, reader } = tab();
    await store.addToPanel([video("a.mov"), video("bad.mov")]);
    await settled(store);
    const { id } = await store.create();
    reader.broken = false;
    server.use(
      http.patch(
        "/api/v1/videocut/projects/{projectId}/selection",
        // The network dropped.
        () => HttpResponse.error(),
        { once: true },
      ),
    );
    expect(await store.retry(store.getSnapshot().entries[1].key, id)).toBe(true);
    expect((await generate(id)).state).toBe("uploading");
    requests = [];
    await store.tick();
    expect(requests).toEqual([`POST /api/v1/videocut/projects/${encodeURIComponent(id)}/files`]);
    requests = [];
    await store.tick();
    expect(requests).toEqual([]);
  });

  it("forgets a project's files once the server says it is gone, and stops telling it", async () => {
    const { store, reader } = tab();
    reader.held.add("b.mov");
    reader.held.add("c.mov");
    await store.addToPanel([video("a.mov"), video("b.mov"), video("c.mov")]);
    await vi.waitFor(() => expect(store.getSnapshot().entries[0].state).toBe("read"));
    const { id } = await store.create();
    // Deleted in another tab.
    fake.remove(id);
    await store.tick();
    expect(store.getSnapshot()).toMatchObject({ entries: [], panel: undefined });
    reader.letGo();
    requests = [];
    await store.tick();
    expect(requests).toEqual([]);
  });

  it("adds to the start page's project as many as its count on the server leaves room for (继续选择)", async () => {
    const { store } = tab();
    await store.addToPanel([video("a.mov")]);
    await settled(store);
    const { id } = await store.create();
    // Another tab added 198 more.
    await tab().store.addToProject(
      id,
      Array.from({ length: 198 }, (_, i) => video(`other-${i}.mov`)),
      1,
    );
    expect(await store.addToPanel([video("b.mov"), video("c.mov")], (await getProject(id)).fileCount)).toMatchObject({
      keys: expect.objectContaining({ length: 1 }),
      overLimit: 1,
    });
    expect((await getProject(id)).fileCount).toBe(200);
  });

  it("counts what this tab is still adding, so a second choice made at once takes what is left (继续选择)", async () => {
    const { store } = tab();
    await store.addToPanel([video("a.mov")]);
    await settled(store);
    const { id } = await store.create();
    const count = (await getProject(id)).fileCount;
    // Both are chosen before the server answers the first: the count read
    // last is the same for both.
    const first = store.addToPanel(
      Array.from({ length: 150 }, (_, i) => video(`first-${i}.mov`)),
      count,
    );
    const second = store.addToPanel(
      Array.from({ length: 100 }, (_, i) => video(`second-${i}.mov`)),
      count,
    );
    expect(await first).toMatchObject({ keys: expect.objectContaining({ length: 150 }), overLimit: 0 });
    expect(await second).toMatchObject({ keys: expect.objectContaining({ length: 49 }), overLimit: 51 });
    expect((await getProject(id)).fileCount).toBe(200);
  });

  it("forgets the files the server would not add", async () => {
    const { store } = tab();
    await store.addToPanel([video("a.mov")]);
    await settled(store);
    const { id } = await store.create();
    // Another tab filled the project since it was read.
    await tab().store.addToProject(
      id,
      Array.from({ length: 199 }, (_, i) => video(`other-${i}.mov`)),
      1,
    );
    await expect(store.addToPanel([video("b.mov")], 1)).rejects.toMatchObject({ code: "too_many_files" });
    expect(store.getSnapshot().entries.map((e) => e.file.name)).toEqual(["a.mov"]);
  });

  it("tells none of the files added one by one before the whole choice is answered, so a refused choice adds none", async () => {
    const { store } = tab();
    await store.addToPanel([video("a.mov")]);
    await settled(store);
    const { id } = await store.create();
    // Another tab brought it to 195 since this tab read 1.
    await tab().store.addToProject(
      id,
      Array.from({ length: 194 }, (_, i) => video(`other-${i}.mov`)),
      1,
    );
    // Ten more: the whole choice is refused, though five would fit.
    const added = Array.from({ length: 10 }, (_, i) => video(`late-${i}.mov`));
    await expect(store.addToProject(id, added, 1)).rejects.toMatchObject({ code: "too_many_files" });
    await new Promise((done) => setTimeout(done, 50));
    expect((await getProject(id)).fileCount).toBe(195);
    expect(store.getSnapshot().entries.map((e) => e.file.name)).toEqual(["a.mov"]);
  });

  it("keeps a new draft separate when every file is taken off while 下一步 makes the old one", async () => {
    const { store } = tab();
    await store.addToPanel([video("a.mov"), video("b.mov")]);
    await settled(store);
    const making = store.create();
    for (const { key } of store.getSnapshot().entries) store.forget(key);
    await store.addToPanel([video("new.mov")]);
    await expect(making).rejects.toBeInstanceOf(ListEmptied);
    expect(fake.list().items.filter((item) => item.id !== SAMPLE_ID)).toEqual([]);
    expect(store.getSnapshot().panel).toBeUndefined();
    expect(store.getSnapshot().entries.map((entry) => entry.file.name)).toEqual(["new.mov"]);
  });

  it("deletes the draft if the list is cleared while the server removes a clip", async () => {
    const { store } = tab();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let removing = false;
    server.use(
      http.delete("/api/v1/videocut/projects/{projectId}/files/{fileId}", async ({ params, response }) => {
        removing = true;
        await held;
        return response(200).json(fake.removeFile(params.projectId, params.fileId)!);
      }),
    );
    await store.addToPanel([video("keep.mov"), video("remove.mov")]);
    await settled(store);
    const making = store.create();
    try {
      store.forget(store.getSnapshot().entries[1].key);
      await vi.waitFor(() => expect(removing).toBe(true));
      store.clear();
      await store.addToPanel([video("new.mov")]);
    } finally {
      release();
      await expect(making).rejects.toBeInstanceOf(ListEmptied);
    }
    expect(fake.list().items.map((work) => work.id)).toEqual([SAMPLE_ID]);
    expect(store.getSnapshot().entries.map((entry) => entry.file.name)).toEqual(["new.mov"]);
  });

  it("saves frames for additional files accepted while resuming an interrupted upload", async () => {
    const original = video("original.mov");
    const extra = video("additional.mov");
    const { id } = fake.create("interrupted", [
      {
        name: original.name,
        size: original.size,
        modifiedAt: new Date(modified).toISOString(),
        read: true,
        duration: 8,
      },
    ]).project;
    await generate(id);
    fake.elapse(90);
    const interrupted = await getProject(id);
    expect(interrupted.state).toBe("upload_interrupted");
    const { store } = tab();
    const resumed = await store.resumeWithFiles(interrupted, [original, extra], [], (files) =>
      resumeUpload(id, "resume-with-extra", files.uploadAttempt, files),
    );
    expect(resumed.project.state).toBe("uploading");
    const added = resumed.project.files.find((file) => file.name === extra.name);
    expect(added).toBeDefined();
    await store.tick();
    expect(fake.project(id).files.find((file) => file.id === added?.id)?.hasThumbnail).toBe(true);
    expect(requests.filter((request) => request.endsWith("/files") && request.startsWith("POST"))).toEqual([]);
  });

  it("reports a project only while it has files waiting to be read here", async () => {
    const { store, reader } = tab();
    await store.addToPanel([video("a.mov")]);
    await settled(store);
    const { id } = await store.create();
    reader.held.add("b.mov");
    await store.addToProject(id, [video("b.mov")], 1);
    requests = [];
    await store.tick();
    expect(requests).toEqual([`POST /api/v1/videocut/projects/${encodeURIComponent(id)}/heartbeat`]);
    reader.letGo();
    await settled(store);
    requests = [];
    await store.tick();
    expect(requests).toEqual([]);
  });
});

describe("files added to a pending project (添加素材)", () => {
  // pending is a project made of a.mov and b.mov, a starred, and five
  // files being added that tab A cannot finish reading yet.
  async function pending() {
    const a = tab();
    await a.store.addToPanel([video("a.mov"), video("b.mov")]);
    await settled(a.store);
    const made = await a.store.create();
    fake.select(made.id, [{ fileId: made.files[0].id, starred: true }]);
    fake.settings(made.id, { builtinSong: "builtin:road" });
    const added = Array.from({ length: 5 }, (_, i) => video(`new-${i}.mov`));
    for (const file of added) a.reader.held.add(file.name);
    await a.store.addToProject(made.id, added, 2);
    return { a, id: made.id, originals: [video("a.mov"), video("b.mov")] };
  }

  it("marks the files not found after a reload, and takes them out on 跳过 or two minutes later (添加素材时刷新)", async () => {
    const { id, originals } = await pending();
    let project = await getProject(id);
    expect(project).toMatchObject({ state: "pending", fileCount: 7, filesRead: 2 });
    await expect(generate(id)).rejects.toMatchObject({ code: "files_unread" });
    // The reload: a new tab, which has only the files chosen again.
    const b = tab();
    expect(b.store.rechoose(project, [...originals, video("other.mov")])).toEqual({ matched: 2, left: 1 });
    // Chosen again, the files it has already are not counted as others.
    expect(b.store.rechoose(project, originals)).toEqual({ matched: 0, left: 0 });
    await settled(b.store);
    // Chosen again once more, the files this tab has are the project's: only other.mov is left.
    expect(b.store.rechoose(project, [...originals, video("other.mov")])).toEqual({ matched: 0, left: 1 });
    const missing = missingFiles(project, b.store.getSnapshot().entries);
    expect(missing.map((file) => file.name)).toEqual(["new-0.mov", "new-1.mov", "new-2.mov", "new-3.mov", "new-4.mov"]);
    // Chosen again, a read file has its frame here and tells the server nothing.
    expect(b.store.getSnapshot().entries.every((e) => e.frame)).toBe(true);
    expect((await b.store.skip(id, missing[0].id, ""))?.fileCount).toBe(6);
    // Nobody reports for the rest: two minutes later they are gone.
    fake.elapse(120);
    project = await getProject(id);
    expect(project.files.map((file) => [file.name, file.selected, file.starred])).toEqual([
      ["a.mov", true, true],
      ["b.mov", true, false],
    ]);
    expect(project.settings.song?.id).toBe("builtin:road");
    expect((await generate(id)).state).toBe("uploading");
  });

  it("takes only the frame of a file the server read already, chosen again after a reload", async () => {
    const { id, originals } = await pending();
    const reader = fakeReader();
    reader.metadata = vi.fn(() => Promise.reject(new Error("mediainfo.js did not load")));
    const b = tab(reader);
    b.store.rechoose(await getProject(id), originals);
    await settled(b.store);
    expect(reader.metadata).not.toHaveBeenCalled();
    for (const entry of b.store.getSnapshot().entries)
      expect(entry).toMatchObject({ state: "read", metadata: { duration: 8, width: 1920, height: 1080 } });
    expect(b.store.getSnapshot().entries.every((e) => e.frame)).toBe(true);
  });

  it("saves every file's small image an older work lacks once its files are chosen again", async () => {
    const files = [video("a.mov"), video("b.mov"), video("c.mov")];
    const { id } = fake.create(
      "older",
      files.map((file) => ({
        name: file.name,
        size: file.size,
        modifiedAt: new Date(modified).toISOString(),
        read: true,
        duration: 8,
      })),
    ).project;
    expect(fake.project(id).files.some((file) => file.hasThumbnail)).toBe(false);
    const { store } = tab();
    store.rechoose(await getProject(id), files);
    await settled(store);
    await vi.waitFor(() => expect(fake.project(id).files.map((file) => file.hasThumbnail)).toEqual([true, true, true]));
    // Chosen again once more, a file whose image the NAS has is not sent again.
    requests = [];
    const again = tab();
    again.store.rechoose(await getProject(id), files);
    await settled(again.store);
    await again.store.tick();
    expect(requests.filter((request) => request.startsWith("PUT"))).toEqual([]);
  });

  it("selects again a file whose reading failed once it reads, chosen again after a reload", async () => {
    const a = tab();
    await a.store.addToPanel([video("a.mov"), video("bad.mov")]);
    await settled(a.store);
    const made = await a.store.create();
    expect(made.files[1]).toMatchObject({ readFailed: true, selected: false });
    const reader = fakeReader();
    reader.broken = false;
    const b = tab(reader);
    b.store.rechoose(await getProject(made.id), [video("a.mov"), video("bad.mov")]);
    await vi.waitFor(async () =>
      expect((await getProject(made.id)).files[1]).toMatchObject({ readFailed: false, selected: true }),
    );
  });

  it("leaves another tab's files alone, and takes them once read (两个标签页同时添加素材)", async () => {
    const { a, id, originals } = await pending();
    const b = tab();
    b.store.rechoose(await getProject(id), originals);
    await settled(b.store);
    expect(missingFiles(await getProject(id), b.store.getSnapshot().entries)).toHaveLength(5);
    // Tab A keeps reporting while it reads.
    for (let i = 0; i < 3; i++) {
      await a.store.tick();
      fake.elapse(90);
    }
    expect((await getProject(id)).fileCount).toBe(7);
    a.reader.letGo();
    await settled(a.store);
    await vi.waitFor(async () => {
      const project = await getProject(id);
      expect(project).toMatchObject({ state: "pending", fileCount: 7, filesRead: 7 });
      expect(project.files.every((file) => file.selected)).toBe(true);
      expect(missingFiles(project, b.store.getSnapshot().entries)).toEqual([]);
    });
  });
});

describe("跳过 the last file", () => {
  it("deletes the project, and its files here go with it", async () => {
    const a = tab();
    await a.store.addToPanel([video("only.mov")]);
    await settled(a.store);
    const made = await a.store.create();
    expect(await a.store.skip(made.id, made.files[0].id, a.store.getSnapshot().entries[0].key)).toBeUndefined();
    expect(a.store.getSnapshot()).toMatchObject({ entries: [], panel: undefined });
    await expect(getProject(made.id)).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("files the server does not have, or will not take (#878)", () => {
  // The project is made, and its answer waits until let go.
  const slowCreate = () => {
    let answer = () => {};
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const reader = fakeReader();
    const store = createLocalImport({
      reader,
      run: (task) => task(),
      api: {
        create: async (files) => {
          const { project } = fake.create("slow", files);
          await held;
          return project;
        },
        add: addFiles,
        thumbnail: async () => undefined,
        remove: removeFile,
        report,
        delete: deleteProject,
        select: updateSelection,
      },
    });
    stores.push(store);
    return { store, reader, answer };
  };
  const names = (store: LocalImport) => store.getSnapshot().entries.map((entry) => entry.file.name);
  const filesPath = (id: string) => `POST /api/v1/videocut/projects/${encodeURIComponent(id)}/files`;

  it("has the server wait for a file added while 下一步 makes the project, and takes it out on ×", async () => {
    const { store, reader, answer } = slowCreate();
    reader.held.add("late.mov");
    await store.addToPanel([video("a.mov")]);
    await settled(store);
    const making = store.create();
    await store.addToPanel([video("late.mov")]);
    answer();
    const { id } = await making;
    const listed = await getProject(id);
    expect(listed.files.map(({ name, read }) => [name, read])).toEqual([
      ["a.mov", true],
      ["late.mov", false],
    ]);
    await expect(generate(id)).rejects.toMatchObject({ code: "files_unread" });
    reader.letGo();
    await vi.waitFor(async () => expect((await getProject(id)).filesRead).toBe(2));
    const late = store.getSnapshot().entries[1];
    await vi.waitFor(() => expect(store.getSnapshot().entries[1]).toMatchObject({ told: true }));
    expect((await store.skip(id, listed.files[1].id, late.key))?.fileCount).toBe(1);
    expect(names(store)).toEqual(["a.mov"]);
  });

  it("keeps the project for a file added while 下一步 made it, every other one taken off", async () => {
    const { store, reader, answer } = slowCreate();
    reader.held.add("late.mov");
    await store.addToPanel([video("a.mov")]);
    await settled(store);
    const making = store.create();
    await store.addToPanel([video("late.mov")]);
    store.forget(store.getSnapshot().entries[0].key);
    answer();
    const { id } = await making;
    expect((await getProject(id)).files.map((file) => file.name)).toEqual(["late.mov"]);
  });

  it("says which file added while 下一步 made the project the server did not take", async () => {
    const { store, answer } = slowCreate();
    await store.addToPanel([video("a.mov")]);
    await settled(store);
    const making = store.create();
    await store.addToPanel([video("late.mov")]);
    server.use(http.post("/api/v1/videocut/projects/{projectId}/files", () => HttpResponse.error(), { once: true }));
    answer();
    const { id } = await making;
    expect(names(store)).toEqual(["a.mov"]);
    expect(store.getSnapshot().refused.get(id)).toEqual([{ name: "late.mov", reason: "refused" }]);
  });

  it("tells once a file the full project no longer has, and says it was not added", async () => {
    const { store, reader } = tab();
    reader.held.add("b.mov");
    await store.addToPanel([video("a.mov"), video("b.mov")]);
    await vi.waitFor(() => expect(store.getSnapshot().entries[0].state).toBe("read"));
    const project = await store.create();
    // The computer slept: the server let the unread file go, and another
    // tab filled its place.
    fake.removeFile(project.id, project.files[1].id);
    fake.addFiles(
      project.id,
      Array.from({ length: 199 }, (_, i) => ({
        name: `other-${i}.mov`,
        size: 10,
        modifiedAt: new Date(modified).toISOString(),
        read: true,
      })),
    );
    requests = [];
    reader.letGo();
    await vi.waitFor(() => expect(requests).toContain(filesPath(project.id)));
    await store.tick();
    await store.tick();
    expect(requests.filter((request) => request === filesPath(project.id))).toHaveLength(1);
    expect(names(store)).toEqual(["a.mov"]);
    expect(store.getSnapshot().refused.get(project.id)).toEqual([{ name: "b.mov", reason: "over" }]);
    store.dismissRefused(project.id);
    expect(store.getSnapshot().refused.size).toBe(0);
  });

  it("counts as 读取失败 a file whose reading the server refuses, and does not send it again", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { store, reader } = tab();
    reader.held.add("b.mov");
    await store.addToPanel([video("a.mov"), video("b.mov")]);
    await vi.waitFor(() => expect(store.getSnapshot().entries[0].state).toBe("read"));
    const { id } = await store.create();
    server.use(
      http.post("/api/v1/videocut/projects/{projectId}/files", async ({ request, params, response }) => {
        const { files } = await request.clone().json();
        if (files.some((file) => file.duration !== undefined))
          return HttpResponse.json({ error: { code: "validation_failed", message: "" } }, { status: 400 });
        return response(200).json(fake.addFiles(params.projectId, files));
      }),
    );
    reader.letGo();
    await vi.waitFor(async () => expect((await getProject(id)).state).toBe("pending"));
    expect((await getProject(id)).files[1]).toMatchObject({ read: true, readFailed: true, selected: false });
    await vi.waitFor(() => expect(store.getSnapshot().entries[1]).toMatchObject({ state: "failed", told: true }));
    requests = [];
    await store.tick();
    expect(requests.filter((request) => request === filesPath(id))).toEqual([]);
    // 重试 reads it, and says the server still refuses it.
    expect(await store.retry(store.getSnapshot().entries[1].key, id)).toBe(false);
  });

  it.each([401, 408, 429, 500])("tells a file again with the next 报到 after a %i", async (status) => {
    const { store, reader } = tab();
    reader.held.add("b.mov");
    await store.addToPanel([video("a.mov"), video("b.mov")]);
    await vi.waitFor(() => expect(store.getSnapshot().entries[0].state).toBe("read"));
    const { id } = await store.create();
    let refusals = 0;
    server.use(
      http.post(
        "/api/v1/videocut/projects/{projectId}/files",
        () => {
          refusals += 1;
          return HttpResponse.json({ error: { code: "later", message: "" } }, { status });
        },
        { once: true },
      ),
    );
    reader.letGo();
    await vi.waitFor(() => expect(store.getSnapshot().entries[1].state).toBe("read"));
    await vi.waitFor(() => expect(refusals).toBe(1));
    await store.tick();
    expect((await getProject(id)).files[1]).toMatchObject({ read: true, readFailed: false });
  });
});
