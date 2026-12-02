import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

import { http, server } from "../../test/server";
import { CUSTOM_STYLE, catalog, type FakeError, SAMPLE_ID, VenusFake } from "./fake";
import { operationOf, served, standIns, videocutHandlers } from "./handlers";

const METHODS = new Set(["get", "put", "post", "patch", "delete", "head", "options", "trace"]);

// operations reads the bundled contract (tests run in web/) for Venus's
// operations, each with whether it still declares 501: VideoCut does not
// serve it yet. The switch and the desktop's notices are the desktop's.
function operations(): { operation: string; notServed: boolean }[] {
  const bundle = parse(readFileSync("../api/openapi.bundle.yaml", "utf8")) as {
    paths: Record<string, Record<string, { responses?: Record<string, unknown> }>>;
  };
  return Object.entries(bundle.paths)
    .filter(([path]) => path.startsWith("/api/v1/videocut/") && path !== "/api/v1/videocut/notices")
    .flatMap(([path, item]) =>
      Object.entries(item)
        .filter(([method]) => METHODS.has(method))
        .map(([method, operation]) => ({
          operation: `${method.toUpperCase()} ${path}`,
          notServed: operation.responses?.["501"] !== undefined,
        })),
    );
}

describe("Venus's stand-ins", () => {
  it("answer every operation of the contract, for the tests", () => {
    const answered = videocutHandlers(new VenusFake(), http).map(operationOf);
    const all = operations().map(({ operation }) => operation);
    expect(all).toContain("POST /api/v1/videocut/projects/{projectId}/timeline/edits");
    expect(answered.sort()).toEqual(all.sort());
  });

  it("leave to the server, in the Fake preview, just the operations it serves", () => {
    const declared = operations()
      .filter(({ notServed }) => !notServed)
      .map(({ operation }) => operation);
    expect([...served].sort()).toEqual(declared.sort());
    const asked = standIns(new VenusFake(), http).map(operationOf);
    expect(asked.some((operation) => served.has(operation))).toBe(false);
    expect(asked).toContain("GET /api/v1/videocut/projects/{projectId}/timeline");
  });
});

describe("VenusFake behind the stand-ins", () => {
  const base = `${window.location.origin}/api/v1/videocut`;
  const send = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = response.headers.get("Content-Type")?.includes("json");
    return { status: response.status, body: json ? await response.json() : undefined };
  };
  const file = (name: string, read = true) => ({
    name,
    size: 1000,
    modifiedAt: "2026-11-20T08:00:00Z",
    read,
    ...(read ? { duration: 8, width: 1920, height: 1080 } : {}),
  });

  beforeEach(() => {
    server.use(...videocutHandlers(new VenusFake(), http));
  });

  it("goes from the files the browser read to a film, and exports it", async () => {
    const files = [file("a.mp4"), file("b.mp4", false)];
    const made = await send("POST", "/projects", { requestKey: "k1", files });
    expect(made.status).toBe(201);
    expect(made.body.state).toBe("importing");
    const id = made.body.id as string;
    // The same request again is the same project; the key with other files is another request.
    expect(await send("POST", "/projects", { requestKey: "k1", files })).toMatchObject({ status: 200, body: { id } });
    expect((await send("POST", "/projects", { requestKey: "k1", files: [file("a.mp4")] })).status).toBe(409);

    // The second file is read; the same file again counts once.
    const read = await send("POST", `/projects/${id}/files`, { files: [file("b.mp4"), file("a.mp4")] });
    expect(read.body).toMatchObject({ state: "pending", fileCount: 2 });
    const [first] = read.body.files as { id: string }[];
    expect(
      (await send("PATCH", `/projects/${id}/selection`, { files: [{ fileId: first.id, starred: true }] })).status,
    ).toBe(200);
    expect((await send("PATCH", `/projects/${id}/settings`, { aspect: "4:3" })).body.error.code).toBe(
      "validation_failed",
    );

    expect((await send("POST", `/projects/${id}/generate`, { requestKey: "g1" })).body.state).toBe("uploading");
    // Each read moves it on, as polling would see it.
    const states: string[] = [];
    for (let i = 0; i < 4; i++) states.push((await send("GET", `/projects/${id}`)).body.state);
    expect(states).toEqual(["generating", "generating", "ready", "ready"]);

    const timeline = (await send("GET", `/projects/${id}/timeline`)).body;
    expect(timeline.shots.length).toBe(15);
    const candidates = (await send("GET", `/projects/${id}/slots/3/candidates`)).body;
    expect(candidates.items.length).toBe(6);
    const replaced = await send("POST", `/projects/${id}/timeline/edits`, {
      baseRevision: 1,
      edit: { kind: "replace", slot: 3, beat: candidates.items[0].beat },
    });
    expect(replaced.body).toMatchObject({ revision: 2, canUndo: true, changedSlots: [3] });
    const stale = await send("POST", `/projects/${id}/timeline/edits`, {
      baseRevision: 1,
      edit: { kind: "remove", slot: 3 },
    });
    expect(stale).toMatchObject({ status: 409, body: { error: { code: "timeline_conflict" } } });
    const undone = await send("POST", `/projects/${id}/timeline/undo`, { baseRevision: 2 });
    expect(undone.body.shots[2].beat).toBe(timeline.shots[2].beat);
    expect(undone.body.canUndo).toBe(false);

    expect((await send("GET", `/projects/${id}/film`)).status).toBe(404);
    expect((await send("POST", `/projects/${id}/export`, { requestKey: "e1" })).body.state).toBe("exporting");
    const editing = await send("POST", `/projects/${id}/timeline/edits`, {
      baseRevision: 3,
      edit: { kind: "remove", slot: 1 },
    });
    expect(editing.body.error.code).toBe("project_state");
    expect((await send("GET", `/projects/${id}`)).body.state).toBe("exported");
    expect((await send("GET", `/projects/${id}/film`)).status).toBe(200);
  });

  it("keeps the sample read only and last in the list", async () => {
    await send("POST", "/projects", { requestKey: "k2", files: [file("c.mp4")] });
    const list = (await send("GET", "/projects")).body.items as { id: string }[];
    expect(list.at(-1)?.id).toBe(SAMPLE_ID);
    expect((await send("DELETE", `/projects/${SAMPLE_ID}`)).body.error.code).toBe("sample_read_only");
    expect((await send("GET", `/projects/${SAMPLE_ID}/timeline`)).status).toBe(200);
  });

  it("refuses a sixth star and generating with nothing selected", async () => {
    const files = Array.from({ length: 6 }, (_, i) => file(`${i}.mp4`));
    const { body } = await send("POST", "/projects", { requestKey: "k3", files });
    const ids = (body.files as { id: string }[]).map((f) => f.id);
    const starred = await send("PATCH", `/projects/${body.id}/selection`, {
      files: ids.map((fileId) => ({ fileId, starred: true })),
    });
    expect(starred).toMatchObject({ status: 422, body: { error: { code: "too_many_stars" } } });
    await send("PATCH", `/projects/${body.id}/selection`, {
      files: ids.map((fileId) => ({ fileId, selected: false })),
    });
    expect((await send("POST", `/projects/${body.id}/generate`, { requestKey: "g" })).body.error.code).toBe(
      "nothing_selected",
    );
  });

  it("repeats a video's request key, and refuses it for another request", async () => {
    const { body } = await send("POST", "/projects", { requestKey: "k4", files: [file("d.mp4")] });
    await send("POST", `/projects/${body.id}/generate`, { requestKey: "g4" });
    const fileId = body.files[0].id as string;
    const first = await send("POST", `/projects/${body.id}/assets`, { requestKey: "a1", assetId: "photo:1", fileId });
    expect(first.status).toBe(200);
    expect(
      (await send("POST", `/projects/${body.id}/assets`, { requestKey: "a1", assetId: "photo:1", fileId })).body,
    ).toEqual(first.body);
    const other = await send("POST", `/projects/${body.id}/assets`, { requestKey: "a1", assetId: "photo:2", fileId });
    expect(other).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
  });

  it("serves only the project's own videos, and moves listed projects on", async () => {
    const { body } = await send("POST", "/projects", { requestKey: "k5", files: [file("e.mp4")] });
    expect((await send("GET", `/projects/${SAMPLE_ID}/assets/sample-asset:1/frame?t=0`)).status).toBe(200);
    expect((await send("GET", `/projects/${body.id}/assets/sample-asset:1/frame?t=0`)).status).toBe(404);
    expect((await send("GET", `/projects/${body.id}/assets/sample-asset:1/proxy`)).status).toBe(404);
    await send("POST", `/projects/${body.id}/generate`, { requestKey: "g5" });
    const states = [];
    for (let i = 0; i < 3; i++) {
      const items = (await send("GET", "/projects")).body.items as { id: string; state: string }[];
      states.push(items.find((item) => item.id === body.id)?.state);
    }
    expect(states).toEqual(["generating", "generating", "ready"]);
  });

  it("says why a list is too long or a file too large, as the page shows it", async () => {
    const many = Array.from({ length: 201 }, (_, i) => file(`${i}.mp4`));
    expect((await send("POST", "/projects", { requestKey: "k6", files: many })).body.error.code).toBe("too_many_files");
    const huge = { ...file("big.mp4"), size: 5 * 1024 ** 3 };
    expect((await send("POST", "/projects", { requestKey: "k7", files: [huge] })).body.error.code).toBe(
      "file_too_large",
    );
  });

  it("deletes a project when its last file is skipped", async () => {
    const { body } = await send("POST", "/projects", {
      requestKey: "k11",
      files: [file("a.mp4"), file("b.mp4", false)],
    });
    const [a, b] = body.files as { id: string }[];
    expect((await send("DELETE", `/projects/${body.id}/files/${a.id}`)).body.fileCount).toBe(1);
    expect((await send("DELETE", `/projects/${body.id}/files/${b.id}`)).status).toBe(204);
    expect((await send("GET", `/projects/${body.id}`)).status).toBe(404);
  });

  it("keeps 999 projects of a member at most, the sample aside", () => {
    const fake = new VenusFake();
    for (let i = 0; i < 999; i++) fake.create(`k${i}`, [file("a.mp4")]);
    expect(() => fake.create("more", [file("a.mp4")])).toThrow(expect.objectContaining({ code: "too_many_projects" }));
  });

  it("changes nothing when it refuses a request", async () => {
    const { body } = await send("POST", "/projects", { requestKey: "k9", files: [file("a.mp4")] });
    const huge = { ...file("big.mp4"), size: 5 * 1024 ** 3 };
    expect((await send("POST", `/projects/${body.id}/files`, { files: [file("b.mp4"), huge] })).status).toBe(422);
    expect((await send("PATCH", `/projects/${body.id}/settings`, { aspect: "9:16", builtinSong: "nope" })).status).toBe(
      400,
    );
    const after = (await send("GET", `/projects/${body.id}`)).body;
    expect(after).toMatchObject({ fileCount: 1, settings: { aspect: "16:9" } });
    expect((after.files as { name: string }[]).map((f) => f.name)).toEqual(["a.mp4"]);
    // A key is one request's: generating's key does not export.
    await send("POST", `/projects/${body.id}/generate`, { requestKey: "g9" });
    while ((await send("GET", `/projects/${body.id}`)).body.state !== "ready");
    expect((await send("POST", `/projects/${body.id}/export`, { requestKey: "g9" })).status).toBe(409);
  });

  it("goes on once the page has uploaded every selected file, when uploads do not arrive by themselves", async () => {
    server.use(...videocutHandlers(new VenusFake({ uploadsArrive: false }), http));
    const { body } = await send("POST", "/projects", { requestKey: "k10", files: [file("x.mp4"), file("y.mp4")] });
    await send("POST", `/projects/${body.id}/generate`, { requestKey: "g10" });
    const [x, y] = body.files as { id: string }[];
    expect((await send("GET", `/projects/${body.id}`)).body.state).toBe("uploading");
    await send("POST", `/projects/${body.id}/assets`, { requestKey: "a10", assetId: "photo:x", fileId: x.id });
    expect((await send("GET", `/projects/${body.id}`)).body.state).toBe("uploading");
    await send("POST", `/projects/${body.id}/assets`, { requestKey: "a11", assetId: "photo:y", fileId: y.id });
    expect((await send("GET", `/projects/${body.id}`)).body).toMatchObject({
      state: "generating",
      progress: { uploaded: 2 },
    });
  });

  it("is 已完成 again after undoing an edit of an exported film", async () => {
    const { body } = await send("POST", "/projects", { requestKey: "k8", files: [file("g.mp4")] });
    await send("POST", `/projects/${body.id}/generate`, { requestKey: "g8" });
    while ((await send("GET", `/projects/${body.id}`)).body.state !== "ready");
    await send("POST", `/projects/${body.id}/export`, { requestKey: "e8" });
    expect((await send("GET", `/projects/${body.id}`)).body.state).toBe("exported");
    const edited = await send("POST", `/projects/${body.id}/timeline/edits`, {
      baseRevision: 1,
      edit: { kind: "remove", slot: 1 },
    });
    await send("POST", `/projects/${body.id}/export`, { requestKey: "e9" });
    expect((await send("GET", `/projects/${body.id}`)).body.state).toBe("exported");
    await send("POST", `/projects/${body.id}/timeline/undo`, { baseRevision: edited.body.revision });
    expect((await send("GET", `/projects/${body.id}`)).body.state).toBe("ready");
  });

  it("offers six candidates at most, however many beats a slot gave up", () => {
    const fake = new VenusFake();
    const { id } = fake.made("k10", [file("h.mp4")]);
    const assetId = fake.timeline(id).shots[2].assetId;
    // Search results put in one after another: each takes the last one out.
    for (let n = 1; n <= 8; n++) {
      const { revision } = fake.timeline(id);
      fake.edit(id, revision, { kind: "replace", slot: 3, beat: `${assetId}/found-${n}` });
    }
    const { items } = fake.candidates(id, 3);
    expect(items).toHaveLength(6);
    expect(items[0].beat).toBe(`${assetId}/found-7`);
  });

  it("fills a removed shot's slot with the next candidate, and does not put the beat removed first", () => {
    const fake = new VenusFake();
    const { id } = fake.made("k11", [file("i.mp4")]);
    const original = fake.timeline(id).shots[2].beat;
    const put = fake.candidates(id, 3).items[2].beat;
    fake.edit(id, fake.timeline(id).revision, { kind: "replace", slot: 3, beat: put });
    const removed = fake.edit(id, fake.timeline(id).revision, { kind: "remove", slot: 3 });
    // Next is the beat the replace took out, as the list leads with it.
    expect(removed.shots[2].beat).toBe(original);
    expect(fake.candidates(id, 3).items[0].beat).not.toBe(put);
  });
});

// The rules of the start and prepare pages (#770, docs/architecture/venus-start-prepare.md#接口变更).
describe("VenusFake for the start and prepare pages", () => {
  const file = (name: string, read = true, width = 1920, height = 1080) => ({
    name,
    size: 1000,
    modifiedAt: "2026-11-20T08:00:00Z",
    read,
    ...(read ? { duration: 8, width, height } : {}),
  });
  const failed = (name: string) => ({ ...file(name, false), read: true, readFailed: true });
  const refused = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      return error as FakeError;
    }
    throw new Error("not refused");
  };
  // uploading is a project whose selected files the page uploads itself.
  const uploading = (fake: VenusFake, key: string, names = ["a.mp4", "b.mp4"]) => {
    const { project } = fake.create(
      key,
      names.map((name) => file(name)),
    );
    fake.generate(project.id, `${key}:g`);
    return project;
  };
  const stepped = () => new VenusFake({ uploadsArrive: false, advanceOnRead: false });

  it("counts a file whose reading failed as read, and takes its 勾选 and 星标", () => {
    const fake = stepped();
    const { project } = fake.create("k", [file("a.mp4"), file("b.mp4", false)]);
    const [, b] = project.files;
    fake.select(project.id, [{ fileId: b.id, starred: true }]);
    expect(project.state).toBe("importing");
    fake.addFiles(project.id, [failed("b.mp4")]);
    expect(project.state).toBe("pending");
    expect(project.files[1]).toMatchObject({ read: true, readFailed: true, selected: false, starred: false });
    // It cannot be chosen while so, and a refused change changes nothing.
    for (const change of [{ selected: true }, { starred: true }]) {
      expect(refused(() => fake.select(project.id, [{ fileId: b.id, ...change }]))).toMatchObject({
        status: 400,
        code: "validation_failed",
      });
    }
    // Read again, it stays unselected until the page selects it.
    fake.addFiles(project.id, [file("b.mp4")]);
    expect(project.files[1]).toMatchObject({ read: true, readFailed: false, selected: false });
    fake.select(project.id, [{ fileId: b.id, selected: true }]);
    expect(project.files[1].selected).toBe(true);
  });

  it("selects nothing of a list whose every file failed, so generating is refused", () => {
    const fake = stepped();
    const { project } = fake.create("k", [failed("a.mp4")]);
    expect(project).toMatchObject({ state: "pending", files: [{ selected: false }] });
    expect(refused(() => fake.generate(project.id, "g"))).toMatchObject({ status: 422, code: "nothing_selected" });
  });

  it("stays pending when files are added, and refuses generating until they are read", () => {
    const fake = stepped();
    const { project } = fake.create("k", [file("a.mp4")]);
    fake.addFiles(project.id, [file("new.mp4", false)]);
    expect(project).toMatchObject({ state: "pending", fileCount: 2, filesRead: 1 });
    expect(refused(() => fake.generate(project.id, "g"))).toMatchObject({ status: 409, code: "files_unread" });
    fake.addFiles(project.id, [file("new.mp4")]);
    expect(project.files[1].selected).toBe(true);
    expect(fake.generate(project.id, "g").state).toBe("uploading");
  });

  it("keeps a file read when it is told again before it is read", () => {
    const fake = stepped();
    const { project } = fake.create("k", [file("a.mp4")]);
    fake.addFiles(project.id, [file("a.mp4", false)]);
    expect(project).toMatchObject({ state: "pending", files: [{ read: true, duration: 8 }] });
  });

  describe("报到", () => {
    it("drops an importing project two minutes without one, counting POST .../files as one", () => {
      const fake = stepped();
      const { project } = fake.create("k", [file("a.mp4", false), file("b.mp4", false)]);
      fake.elapse(90);
      fake.addFiles(project.id, [file("a.mp4")]);
      fake.elapse(90);
      expect(fake.project(project.id).state).toBe("importing");
      fake.heartbeat(project.id);
      fake.elapse(119);
      expect(fake.project(project.id).state).toBe("importing");
      fake.elapse(1);
      expect(refused(() => fake.project(project.id))).toMatchObject({ status: 404 });
    });

    it("takes only the unread files of a pending project, keeping the rest as they were", () => {
      const fake = stepped();
      const { project } = fake.create("k", [file("a.mp4"), file("b.mp4")]);
      const [a, b] = project.files;
      fake.select(project.id, [
        { fileId: a.id, starred: true },
        { fileId: b.id, selected: false },
      ]);
      fake.settings(project.id, { builtinSong: "builtin:road" });
      // Nothing to report for while every file is read.
      fake.elapse(600);
      fake.addFiles(project.id, [file("c.mp4", false), file("d.mp4", false)]);
      fake.elapse(120);
      const after = fake.project(project.id);
      expect(after).toMatchObject({ state: "pending", fileCount: 2, settings: { song: { id: "builtin:road" } } });
      expect(after.files.map((f) => [f.name, f.selected, f.starred])).toEqual([
        ["a.mp4", true, true],
        ["b.mp4", false, false],
      ]);
      expect(fake.generate(project.id, "g").state).toBe("uploading");
    });

    it("interrupts an uploading project two minutes without one, counting generate, resume and assets as one", () => {
      const fake = stepped();
      const { project } = fake.create("k", [file("a.mp4"), file("b.mp4")]);
      const [a, b] = project.files;
      // Pending with every file read needs none; generating is the first.
      fake.elapse(600);
      fake.generate(project.id, "g");
      fake.elapse(119);
      expect(project.state).toBe("uploading");
      fake.addVideo(project.id, "a1", "photo:a", a.id);
      fake.elapse(119);
      expect(project.state).toBe("uploading");
      fake.elapse(1);
      expect(project.state).toBe("upload_interrupted");
      fake.resume(project.id);
      fake.elapse(119);
      expect(project.state).toBe("uploading");
      fake.heartbeat(project.id);
      fake.elapse(119);
      expect(project.state).toBe("uploading");
      fake.addVideo(project.id, "a2", "photo:b", b.id);
      fake.step(project.id);
      expect(project.state).toBe("generating");
    });
  });

  it("counts a retry as a 报到, the last one being from before the project failed", () => {
    const fake = stepped();
    const project = uploading(fake, "k");
    fake.fail(project.id, "upload", "network");
    fake.elapse(600);
    expect(fake.retry(project.id).state).toBe("uploading");
    fake.elapse(119);
    expect(project.state).toBe("uploading");
    fake.elapse(1);
    expect(project.state).toBe("upload_interrupted");
  });

  describe("an interrupted upload", () => {
    it("keeps the videos given to it, and goes on only on resume", () => {
      const fake = stepped();
      const project = uploading(fake, "k");
      const [a, b] = project.files;
      fake.interrupt(project.id);
      fake.addVideo(project.id, "a1", "photo:a", a.id);
      fake.addVideo(project.id, "a2", "photo:b", b.id);
      fake.step(project.id);
      expect(project).toMatchObject({ state: "upload_interrupted", progress: { uploaded: 2 } });
      expect(fake.assetsOf(project.id).map((asset) => asset.fileId)).toEqual([a.id, b.id]);
      // Every selected file is there: resume goes straight on.
      expect(fake.resume(project.id).state).toBe("generating");
    });

    it("is uploading again on resume while files are missing", () => {
      const fake = stepped();
      const project = uploading(fake, "k");
      fake.interrupt(project.id);
      fake.addVideo(project.id, "a1", "photo:a", project.files[0].id);
      expect(fake.resume(project.id).state).toBe("uploading");
      expect(refused(() => fake.resume(project.id))).toMatchObject({ status: 409, code: "project_state" });
    });
  });

  describe("配乐不可用", () => {
    it("changes the snapshot's song while uploading, and nothing else, without stopping the upload", () => {
      const fake = stepped();
      const project = uploading(fake, "k");
      expect(refused(() => fake.settings(project.id, { builtinSong: "builtin:road" }))).toMatchObject({
        code: "project_state",
      });
      fake.songUnusable(project.id);
      expect(project.state).toBe("uploading");
      expect(refused(() => fake.settings(project.id, { builtinSong: "builtin:road", aspect: "9:16" }))).toMatchObject({
        status: 409,
        code: "project_state",
      });
      expect(project.settings).toMatchObject({ aspect: "16:9", song: { status: "unusable" } });
      fake.settings(project.id, { builtinSong: "builtin:road" });
      expect(project).toMatchObject({
        state: "uploading",
        settings: { song: { id: "builtin:road", status: "ready" } },
      });
      // Back to a usable song, the snapshot is fixed again.
      expect(refused(() => fake.settings(project.id, { builtinSong: "builtin:home" }))).toMatchObject({
        code: "project_state",
      });
    });

    it("fails once every file is in, and retries with another song without counting it", () => {
      const fake = new VenusFake({ advanceOnRead: false });
      const project = uploading(fake, "k");
      fake.songUnusable(project.id);
      fake.step(project.id);
      expect(project).toMatchObject({
        state: "failed",
        progress: { uploaded: 2, analysed: 2 },
        failure: { step: "generate", reason: "song_unusable", retries: 0 },
      });
      // Still unusable: refused, and nothing changes.
      expect(refused(() => fake.retry(project.id))).toMatchObject({ status: 422, code: "song_unusable" });
      expect(project).toMatchObject({ state: "failed", failure: { reason: "song_unusable" } });
      // An imported song may take its place too.
      fake.chooseSong(project.id, { source: "imported", id: "song:mine", title: "mine" });
      expect(fake.retry(project.id)).toMatchObject({ state: "generating", progress: { uploaded: 2 } });
      fake.fail(project.id, "generate", "busy");
      expect(project.failure?.retries).toBe(0);
    });

    it("fails a queued project when its turn comes, leaving the place to others", () => {
      const fake = new VenusFake({ advanceOnRead: false });
      const first = uploading(fake, "k1");
      fake.step(first.id);
      expect(first.state).toBe("generating");
      const second = uploading(fake, "k2", ["c.mp4"]);
      fake.step(second.id);
      expect(second.state).toBe("queued");
      fake.songUnusable(second.id);
      fake.step(second.id);
      expect(second.state).toBe("queued");
      while (first.state === "generating") fake.step(first.id);
      fake.step(second.id);
      expect(second).toMatchObject({ state: "failed", failure: { reason: "song_unusable" } });
    });

    it("checks the song again when generating is retried after it got part of the way", () => {
      const fake = new VenusFake({ advanceOnRead: false });
      const project = uploading(fake, "k");
      fake.step(project.id);
      fake.step(project.id);
      expect(project).toMatchObject({ state: "generating", progress: { percent: 50 } });
      fake.fail(project.id, "generate", "busy");
      fake.songUnusable(project.id);
      expect(fake.retry(project.id)).toMatchObject({
        state: "failed",
        progress: { percent: 0 },
        failure: { reason: "song_unusable", retries: 1 },
      });
    });
  });

  describe("settings", () => {
    it("sets the aspect by the selected files until the member chooses one", () => {
      const fake = stepped();
      const { project } = fake.create("k", [
        file("a.mp4", true, 1080, 1920),
        file("b.mp4", true, 1080, 1920),
        file("c.mp4", true, 1920, 1080),
      ]);
      expect(project.settings).toMatchObject({ aspect: "9:16", aspectMode: "auto" });
      // As many each way: landscape.
      fake.select(project.id, [{ fileId: project.files[0].id, selected: false }]);
      expect(project.settings.aspect).toBe("16:9");
      fake.settings(project.id, { aspect: "9:16" });
      fake.select(project.id, [{ fileId: project.files[1].id, selected: false }]);
      expect(project.settings).toMatchObject({ aspect: "9:16", aspectMode: "manual" });
      fake.settings(project.id, { aspectMode: "auto" });
      expect(project.settings).toMatchObject({ aspect: "16:9", aspectMode: "auto" });
    });

    it("refuses an aspect with aspectMode auto, changing nothing", () => {
      const fake = stepped();
      const { project } = fake.create("k", [file("a.mp4")]);
      expect(refused(() => fake.settings(project.id, { aspect: "9:16", aspectMode: "auto" }))).toMatchObject({
        status: 400,
        code: "validation_failed",
      });
      expect(project.settings).toMatchObject({ aspect: "16:9", aspectMode: "auto" });
    });

    it("takes the four presets and custom with its words, and no other style", () => {
      const fake = stepped();
      const { project } = fake.create("k", [file("a.mp4")]);
      expect(catalog.styles.map((style) => style.label)).toEqual(["智能推荐", "人物优先", "风景优先", "时间顺序"]);
      expect(project.settings.style).toBe("smart");
      fake.settings(project.id, { style: CUSTOM_STYLE, styleText: "多拍孩子" });
      expect(project.settings).toMatchObject({ style: "custom", styleText: "多拍孩子" });
      expect(refused(() => fake.settings(project.id, { style: "natural" }))).toMatchObject({ status: 400 });
    });

    it("has three pinned songs, fast to slow, and the rest by mood", () => {
      expect(catalog.songs.filter((song) => song.pinned)).toHaveLength(3);
      expect(new Set(catalog.songs.map((song) => song.mood)).size).toBeGreaterThan(1);
      for (const song of catalog.songs) expect(song.highlightStart + 15).toBeLessThanOrEqual(song.duration);
    });
  });

  it("keeps the cards in place as the server goes on by itself: only the member's changes move one up", () => {
    const fake = new VenusFake({ advanceOnRead: false });
    const making = uploading(fake, "k1");
    const other = fake.create("k2", [file("c.mp4")]).project;
    const order = () => fake.list().items.map((item) => item.id);
    expect(order()).toEqual([other.id, making.id, SAMPLE_ID]);
    const changed = making.updatedAt;
    for (let i = 0; i < 3; i++) fake.step(making.id);
    expect(making).toMatchObject({ state: "ready", updatedAt: changed });
    expect(order()).toEqual([other.id, making.id, SAMPLE_ID]);
    fake.export(making.id, "e");
    expect(order()).toEqual([making.id, other.id, SAMPLE_ID]);
  });

  it("names a project by its selected files' days until generating, numbering a name taken", () => {
    const fake = stepped();
    const on = (name: string, takenAt: string) => ({ ...file(name), takenAt });
    const days = [on("a.mp4", "2026-11-02T09:00:00+08:00"), on("b.mp4", "2026-11-07T23:30:00+08:00")];
    const first = fake.create("k1", days).project;
    expect(first.name).toBe("11-02至11-07·6天");
    const second = fake.create("k2", days).project;
    expect(second.name).toBe("11-02至11-07·6天（2）");
    fake.select(second.id, [{ fileId: second.files[1].id, selected: false }]);
    expect(second.name).toBe("11-02·1天");
    const year = fake.create("k3", [
      on("c.mp4", "2025-12-31T20:00:00+08:00"),
      on("d.mp4", "2026-01-01T08:00:00+08:00"),
    ]);
    expect(year.project.name).toBe("2025-12-31至2026-01-01·2天");
  });

  it("lists the most recently changed first, the sample last, with the cover's frame", () => {
    const fake = new VenusFake({ advanceOnRead: false });
    const older = fake.create("k1", [file("a.mp4")]).project;
    const newer = fake.create("k2", [file("b.mp4")]).project;
    expect(fake.list().items.map((item) => item.id)).toEqual([newer.id, older.id, SAMPLE_ID]);
    fake.select(older.id, [{ fileId: older.files[0].id, starred: true }]);
    expect(fake.list().items.map((item) => item.id)).toEqual([older.id, newer.id, SAMPLE_ID]);
    const made = fake.made("k3", [file("c.mp4")]);
    expect(made).toMatchObject({ coverAssetId: expect.any(String), coverAt: 0 });
  });
});
