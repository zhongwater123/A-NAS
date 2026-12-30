import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

import { http, server } from "../../test/server";
import { localFootageServed } from "../app/cut/localFootage";
import { CUSTOM_STYLE, catalog, FAKE_TAG, type FakeError, SAMPLE_ID, VenusFake } from "./fake";
import { operationOf, partlyServed, served, standIns, videocutHandlers } from "./handlers";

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
    expect([...served].sort()).toEqual([...new Set([...declared, ...partlyServed])].sort());
    // One served in part still declares 501 for the rest; once it is all
    // served, it leaves partlyServed.
    const half = operations().filter(({ operation }) => partlyServed.has(operation));
    expect(half.map(({ operation }) => operation).sort()).toEqual([...partlyServed].sort());
    expect(half.every(({ notServed }) => notServed)).toBe(true);
    const asked = standIns(new VenusFake(), http).map(operationOf);
    // With edits, undo and redo (#884) and the assistant (#887) served, no
    // operation is left to the stand-ins in the Fake preview.
    expect(asked.some((operation) => served.has(operation))).toBe(false);
    expect(asked).toEqual([]);
  });

  it("show 本机文件 just when VideoCut takes a video without fileId (#880)", () => {
    // Served in part, the part without fileId still answers 501.
    const half = partlyServed.has("POST /api/v1/videocut/projects/{projectId}/assets");
    expect(localFootageServed.value).toBe(!half);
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

  it("repeats prepare only while the failed project remains in preparation", async () => {
    const fake = new VenusFake();
    server.use(...videocutHandlers(fake, http));
    const { project } = fake.create("prepare", [file("a.mp4")]);
    const path = `/projects/${project.id}/prepare`;
    const wrongState = { status: 409, body: { error: { code: "project_state" } } };

    expect(await send("POST", path)).toMatchObject(wrongState);
    fake.generate(project.id, "first");
    fake.fail(project.id, "generate", "too_few_assets");

    const prepared = await send("POST", path);
    expect(prepared).toMatchObject({ status: 200, body: { state: "pending" } });
    expect(await send("POST", path)).toEqual(prepared);

    fake.generate(project.id, "again");
    expect(await send("POST", path)).toMatchObject(wrongState);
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
    expect((await send("POST", `/projects/${id}/export`, { requestKey: "e1" })).body).toMatchObject({
      state: "exporting",
      exportProgress: { percent: 0 },
    });
    const editing = await send("POST", `/projects/${id}/timeline/edits`, {
      baseRevision: 3,
      edit: { kind: "remove", slot: 1 },
    });
    expect(editing.body.error.code).toBe("project_state");
    // Half the shots a look, then exported, with the progress gone.
    expect((await send("GET", `/projects/${id}`)).body).toMatchObject({
      state: "exporting",
      exportProgress: { percent: 50, remainingSeconds: 30 },
    });
    const exported = (await send("GET", `/projects/${id}`)).body;
    expect(exported.state).toBe("exported");
    expect(exported.exportProgress).toBeUndefined();
    expect((await send("GET", `/projects/${id}/film`)).status).toBe(200);
  });

  it("keeps the sample read only and last in the list", async () => {
    await send("POST", "/projects", { requestKey: "k2", files: [file("c.mp4")] });
    const list = (await send("GET", "/projects")).body.items as { id: string }[];
    expect(list.at(-1)?.id).toBe(SAMPLE_ID);
    expect((await send("PATCH", `/projects/${SAMPLE_ID}/settings`, { aspect: "9:16" })).body.error.code).toBe(
      "sample_read_only",
    );
    expect((await send("GET", `/projects/${SAMPLE_ID}/timeline`)).status).toBe(200);
  });

  it("takes the sample out of the list when deleted, again too, and still reads it (PRD v0.5)", async () => {
    const { body } = await send("POST", "/projects", { requestKey: "k2", files: [file("c.mp4")] });
    expect((await send("DELETE", `/projects/${SAMPLE_ID}`)).status).toBe(204);
    expect((await send("DELETE", `/projects/${SAMPLE_ID}`)).status).toBe(204);
    const list = (await send("GET", "/projects")).body.items as { id: string }[];
    expect(list.map((item) => item.id)).toEqual([body.id]);
    expect((await send("GET", `/projects/${SAMPLE_ID}`)).body.sample).toBe(true);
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

  it("cancels only the requested reads that did not finish in another window", async () => {
    const { body } = await send("POST", "/projects", {
      requestKey: "cancel",
      files: [file("a.mp4", false), file("b.mp4", false)],
    });
    const path = `/projects/${body.id}`;
    const fileIds = body.files.map((entry: { id: string }) => entry.id);
    await send("POST", path + "/files", { files: [file("a.mp4"), file("c.mp4", false)] });
    const left = await send("POST", path + "/cancel-import", { fileIds });
    expect(left).toMatchObject({ status: 200, body: { files: [{ name: "a.mp4", read: true }, { name: "c.mp4" }] } });
    expect(await send("POST", path + "/cancel-import", { fileIds })).toEqual(left);
    await send("DELETE", path + "/files/" + fileIds[0]);
    expect((await send("POST", path + "/cancel-import", { fileIds: [left.body.files[1].id] })).status).toBe(204);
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
    while ((await send("GET", `/projects/${body.id}`)).body.state === "exporting");
    expect((await send("GET", `/projects/${body.id}`)).body.state).toBe("exported");
    const edited = await send("POST", `/projects/${body.id}/timeline/edits`, {
      baseRevision: 1,
      edit: { kind: "remove", slot: 1 },
    });
    await send("POST", `/projects/${body.id}/export`, { requestKey: "e9" });
    while ((await send("GET", `/projects/${body.id}`)).body.state === "exporting");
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

// What #842 added to the contract (docs/architecture/venus-cut.md#接口变更).
describe("VenusFake for the film page", () => {
  const file = (name: string) => ({
    name,
    size: 1000,
    modifiedAt: "2026-11-20T08:00:00Z",
    read: true,
    duration: 8,
    width: 1920,
    height: 1080,
  });
  const madeOne = (key: string) => {
    const fake = new VenusFake();
    return { fake, id: fake.made(key, [file(`${key}.mp4`)]).id };
  };
  const refused = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      const { status, code } = error as FakeError;
      return { status, code };
    }
    return undefined;
  };

  it("gives the song's beats and loudness in the film's seconds, and parts by name and section", () => {
    const { fake, id } = madeOne("s1");
    const structure = fake.songStructure(id);
    expect(structure.beats?.slice(0, 3)).toEqual([0, 0.5, 1]);
    expect(structure.beats?.at(-1)).toBe(structure.to);
    expect(structure.energyStep).toBe(0.5);
    expect(structure.energy).toHaveLength((structure.to - structure.from) / 0.5 + 1);
    expect(structure.energy?.every((e) => e >= 0 && e <= 1)).toBe(true);
    expect(structure.parts.map((p) => p.section)).toEqual(["intro", "verse", "chorus", "outro"]);
    const [shot] = fake.timeline(id).shots;
    expect(shot).toMatchObject({ bars: 1, sourceDuration: 12 });
  });

  it("swaps two parts' shots: the names go with them, the slots and sections stay, and undo brings all back", () => {
    const { fake, id } = madeOne("s2");
    const before = fake.timeline(id);
    const verse = before.shots.filter((s) => s.part === 2);
    const chorus = before.shots.filter((s) => s.part === 3);
    const swapped = fake.edit(id, before.revision, { kind: "reorder_parts", from: 2, to: 3 });
    // 主歌 has 5 slots, 副歌 6: 主歌's place takes the first 5 of 副歌's shots,
    // 副歌's place 主歌's 5 and one more, from the same videos and unfilled.
    expect(swapped.shots.filter((s) => s.part === 2).map((s) => s.beat)).toEqual(chorus.slice(0, 5).map((s) => s.beat));
    const intoChorus = swapped.shots.filter((s) => s.part === 3);
    expect(intoChorus.slice(0, 5).map((s) => s.beat)).toEqual(verse.map((s) => s.beat));
    expect(swapped.unfilledSlots).toEqual([intoChorus[5].slot]);
    expect(swapped.parts.map((p) => [p.label, p.section])).toEqual([
      ["前奏", "intro"],
      ["副歌", "verse"],
      ["主歌", "chorus"],
      ["尾奏", "outro"],
    ]);
    expect(swapped.shots.map((s) => [s.slot, s.start, s.end])).toEqual(
      before.shots.map((s) => [s.slot, s.start, s.end]),
    );
    const undone = fake.undo(id, swapped.revision);
    expect(undone.shots.map((s) => s.beat)).toEqual(before.shots.map((s) => s.beat));
    expect(undone.parts.map((p) => p.label)).toEqual(before.parts.map((p) => p.label));
    expect(undone.unfilledSlots).toBeUndefined();
  });

  it("answers no unfilledSlots on undoing an edit made after a swap", () => {
    const { fake, id } = madeOne("s2b");
    const swapped = fake.edit(id, fake.timeline(id).revision, { kind: "reorder_parts", from: 2, to: 3 });
    expect(swapped.unfilledSlots).toHaveLength(1);
    const removed = fake.edit(id, swapped.revision, { kind: "remove", slot: 1 });
    expect(removed.unfilledSlots).toBeUndefined();
    // Back to the swap's timeline: the swap is not told again.
    const undone = fake.undo(id, removed.revision);
    expect(undone.shots.map((s) => s.beat)).toEqual(swapped.shots.map((s) => s.beat));
    expect(undone.unfilledSlots).toBeUndefined();
  });

  it("gives a project its {标签} once the film is made, and the sample its own", () => {
    const fake = new VenusFake();
    const { id } = fake.create("s10", [file("s10.mp4")]).project;
    expect(fake.step(id).tag).toBeUndefined();
    const { id: made } = fake.made("s11", [file("s11.mp4")]);
    expect(fake.step(made)).toMatchObject({ state: "ready", tag: FAKE_TAG });
    expect(fake.step(SAMPLE_ID).tag).toBe(FAKE_TAG);
  });

  it("keeps no blacklist across a swap, as it keeps no candidates", () => {
    const { fake, id } = madeOne("s2c");
    const put = fake.candidates(id, 3).items[0].beat;
    const replaced = fake.edit(id, 1, { kind: "replace", slot: 3, beat: put });
    const removed = fake.edit(id, replaced.revision, { kind: "remove", slot: 3 });
    expect(fake.candidates(id, 3).items.map((c) => c.beat)).not.toContain(put);
    // Slot 3 is the first of 主歌; swapped with 前奏, another shot is there
    // now, and the beat deleted is no longer kept from it.
    fake.edit(id, removed.revision, { kind: "reorder_parts", from: 1, to: 2 });
    expect(fake.candidates(id, 3).items.map((c) => c.beat)).toContain(put);
    // Undone, the slot's blacklist is back with its shot.
    fake.undo(id, fake.timeline(id).revision);
    expect(fake.candidates(id, 3).items.map((c) => c.beat)).not.toContain(put);
  });

  it("keeps an anchor when a part with more shots goes to fewer slots", () => {
    const { fake, id } = madeOne("s3");
    const last = fake
      .timeline(id)
      .shots.filter((s) => s.part === 3)
      .at(-1);
    if (!last) throw new Error("no 副歌");
    fake.edit(id, fake.timeline(id).revision, { kind: "set_in_point", slot: last.slot, from: 3 });
    const kept = fake.timeline(id).shots.find((s) => s.slot === last.slot)?.beat;
    const swapped = fake.edit(id, fake.timeline(id).revision, { kind: "reorder_parts", from: 3, to: 2 });
    expect(swapped.shots.filter((s) => s.part === 2).some((s) => s.beat === kept && s.anchor)).toBe(true);
  });

  it("takes a search result around its hit frame", () => {
    const { fake, id } = madeOne("s4");
    const { assetId } = fake.timeline(id).shots[0];
    const put = fake.edit(id, 1, { kind: "replace", slot: 1, beat: `${assetId}/hit`, at: 6 });
    expect(put.shots[0]).toMatchObject({ beat: `${assetId}/hit`, from: 5, to: 7, anchor: true });
    // Near the end of the video the shot stays within it.
    const late = fake.edit(id, 2, { kind: "replace", slot: 2, beat: `${assetId}/late`, at: 11.9 });
    expect(late.shots[1]).toMatchObject({ from: 10, to: 12 });
  });

  it("redoes the step an undo took back, once, and drops it on a new edit", () => {
    const { fake, id } = madeOne("u1");
    const before = fake.timeline(id);
    const removed = fake.edit(id, before.revision, { kind: "remove", slot: 3 });
    expect(removed).toMatchObject({ canUndo: true, canRedo: false });
    const undone = fake.undo(id, removed.revision);
    expect(undone).toMatchObject({ canUndo: false, canRedo: true, changedSlots: [3] });
    expect(undone.shots[2]).toEqual(before.shots[2]);
    const redone = fake.redo(id, undone.revision);
    expect(redone).toMatchObject({ canUndo: true, canRedo: false, changedSlots: [3] });
    expect(redone.shots[2]).toEqual(removed.shots[2]);
    expect(redone.revision).toBe(undone.revision + 1);
    expect(refused(() => fake.redo(id, redone.revision))).toEqual({ status: 409, code: "nothing_to_redo" });
    // Undone again, then a new edit: nothing to redo any more.
    const again = fake.undo(id, redone.revision);
    const edited = fake.edit(id, again.revision, { kind: "set_in_point", slot: 1, from: 2 });
    expect(edited.canRedo).toBe(false);
    expect(refused(() => fake.redo(id, edited.revision))).toEqual({ status: 409, code: "nothing_to_redo" });
    expect(refused(() => fake.redo(id, 1))).toEqual({ status: 409, code: "timeline_conflict" });
  });

  it("deletes a shot into an anchor, never offering the beat deleted to the slot again", () => {
    const { fake, id } = madeOne("u2");
    const original = fake.timeline(id).shots[2].beat;
    const put = fake.candidates(id, 3).items[0].beat;
    const replaced = fake.edit(id, 1, { kind: "replace", slot: 3, beat: put });
    // Deleting it brings back the beat replace took out, and blacklists it.
    const removed = fake.edit(id, replaced.revision, { kind: "remove", slot: 3 });
    expect(removed.shots[2]).toMatchObject({ beat: original, anchor: true });
    expect(fake.candidates(id, 3).items.map((c) => c.beat)).not.toContain(put);
    // Only this slot's: another slot may still be offered it.
    fake.edit(id, removed.revision, { kind: "set_in_point", slot: 1, from: 1 });
    expect(fake.candidates(id, 3).items.map((c) => c.beat)).not.toContain(put);
  });

  it("undoes a delete off the blacklist, with the candidate that filled the slot offered again", () => {
    const { fake, id } = madeOne("u4");
    const { beat } = fake.timeline(id).shots[2];
    const offered = fake.candidates(id, 3).items.map((c) => c.beat);
    const removed = fake.edit(id, 1, { kind: "remove", slot: 3 });
    const undone = fake.undo(id, removed.revision);
    expect(undone.shots[2]).toMatchObject({ beat, anchor: false });
    expect(fake.candidates(id, 3).items.map((c) => c.beat)).toEqual(offered);
  });

  it("places an analysed video from its middle, with the beat taken out leading the candidates", () => {
    const fake = new VenusFake();
    const { id } = fake.made("u5", [file("u5.mp4")]);
    fake.addVideo(id, "a1", "asset:new");
    fake.assetsOf(id);
    const { beat } = fake.timeline(id).shots[0];
    const placed = fake.edit(id, 1, { kind: "place", slot: 1, assetId: "asset:new" });
    // A 12-second video, a 2-second slot: from 5 to 7.
    expect(placed.shots[0]).toMatchObject({ assetId: "asset:new", from: 5, to: 7, anchor: true, sourceDuration: 12 });
    expect(fake.candidates(id, 1).items[0].beat).toBe(beat);
  });

  it("says whether a video's proxy is made, and refuses it until it is", async () => {
    const fake = new VenusFake();
    const { id } = fake.made("p1", [file("p1.mp4")]);
    server.use(...videocutHandlers(fake, http));
    const proxyOf = (assetId: string) =>
      fetch(`${window.location.origin}/api/v1/videocut/projects/${id}/assets/${encodeURIComponent(assetId)}/proxy`);
    // Uploaded from the list: made() has it made with the film, and it plays.
    const [uploaded] = fake.assetsOf(id);
    expect(uploaded.proxy).toBe("ready");
    expect((await proxyOf(uploaded.assetId)).status).toBe(200);
    // Added on the film page: not yet, until the next look.
    expect(fake.addVideo(id, "a2", "asset:late").proxy).toBe("pending");
    const early = await proxyOf("asset:late");
    expect(early.status).toBe(409);
    expect((await early.json()).error.code).toBe("proxy_not_ready");
    expect(fake.assetsOf(id).find((a) => a.assetId === "asset:late")?.proxy).toBe("pending");
    expect(fake.assetsOf(id).find((a) => a.assetId === "asset:late")?.proxy).toBe("ready");
    expect((await proxyOf("asset:late")).status).toBe(200);
    fake.setProxy(id, "asset:late", "failed");
    expect((await (await proxyOf("asset:late")).json()).error.code).toBe("proxy_failed");
    expect((await proxyOf("asset:other")).status).toBe(404);
  });

  it("has a video uploaded from the list wait for its proxy too, as the server does (#934)", () => {
    const fake = new VenusFake();
    const { project } = fake.create("k", [file("a.mp4")]);
    fake.generate(project.id, "g");
    expect(fake.addVideo(project.id, "a1", "photo:a", project.files[0].id).proxy).toBe("pending");
    const proxy = () => fake.assetsOf(project.id)[0].proxy;
    expect([proxy(), proxy()]).toEqual(["pending", "ready"]);
  });

  it("keeps a proxy pending until set again, or until its turn (#937)", () => {
    const fake = new VenusFake();
    const { id } = fake.made("p1", [file("p1.mp4")]);
    const [{ assetId }] = fake.assetsOf(id);
    const proxy = () => fake.assetsOf(id).find((a) => a.assetId === assetId)?.proxy;
    // Set pending with no turn: as long as the server takes.
    fake.setProxy(id, assetId, "pending");
    expect([proxy(), proxy(), proxy()]).toEqual(["pending", "pending", "pending"]);
    fake.setProxy(id, assetId, "ready");
    expect(proxy()).toBe("ready");
    // With a turn: given up on after two more reads.
    fake.setProxy(id, assetId, "pending", { to: "failed", looks: 2 });
    expect([proxy(), proxy(), proxy()]).toEqual(["pending", "pending", "failed"]);
    // Set again before its turn, the turn is dropped.
    fake.setProxy(id, assetId, "pending", { to: "ready", looks: 1 });
    fake.setProxy(id, assetId, "pending");
    expect([proxy(), proxy()]).toEqual(["pending", "pending"]);
  });

  it("downloads the sample's film at once: its export changes nothing", async () => {
    server.use(...videocutHandlers(new VenusFake(), http));
    const base = `${window.location.origin}/api/v1/videocut`;
    const exported = await fetch(`${base}/projects/${SAMPLE_ID}/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestKey: "s" }),
    });
    expect(exported.status).toBe(200);
    expect(await exported.json()).toMatchObject({ id: SAMPLE_ID, state: "ready" });
    expect((await fetch(`${base}/projects/${SAMPLE_ID}`).then((r) => r.json())).state).toBe("ready");
    expect((await fetch(`${base}/projects/${SAMPLE_ID}/film`)).status).toBe(200);
  });

  it("keeps the page's events once a batch, and deletes them with the project", async () => {
    const fake = new VenusFake();
    const { id } = fake.made("u6", [file("u6.mp4")]);
    server.use(...videocutHandlers(fake, http));
    const send = (requestKey: string, events: unknown[]) =>
      fetch(`${window.location.origin}/api/v1/videocut/projects/${id}/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requestKey, events }),
      });
    const at = "2026-12-04T10:00:00Z";
    const batch = [
      { name: "page.enter", at },
      { name: "search", at, data: { query: "海", results: 6, taken: 2, rewrites: 0 } },
    ];
    expect((await send("b1", batch)).status).toBe(204);
    expect((await send("b1", batch)).status).toBe(204);
    expect(fake.eventsOf(id)).toEqual(batch);
    // Names are the page's: one the contract never heard of is kept too.
    expect((await send("b2", [{ name: "shot.redo", at, data: { slot: 3, sinceLast: 4.5 } }])).status).toBe(204);
    expect(fake.eventsOf(id)).toHaveLength(3);
    fake.remove(id);
    expect(refused(() => fake.eventsOf(id))).toEqual({ status: 404, code: "not_found" });
  });

  it("gives no percent while generating until arranging starts", () => {
    const fake = new VenusFake({ advanceOnRead: false });
    const { project } = fake.create("u7", [file("u7.mp4")]);
    fake.generate(project.id, "g");
    expect(fake.step(project.id).progress.percent).toBeUndefined();
    let seen: number | undefined;
    for (let i = 0; i < 5 && seen === undefined; i++) seen = fake.step(project.id).progress.percent;
    expect(seen).toBe(50);
  });

  it("retries a failed project as many times as asked", () => {
    const { fake, id } = madeOne("s5");
    for (let n = 0; n < 5; n++) {
      expect(fake.fail(id, "generate", "service_down").failure?.retries).toBe(n);
      expect(fake.retry(id).state).toBe("generating");
    }
  });

  it("fails an export with its own reason, counting failures in a row without limit, and clears them on success", () => {
    const { fake, id } = madeOne("s6");
    for (let n = 0; n < 4; n++) {
      fake.export(id, `e${n}`);
      const failed = fake.failExport(id, "no_space");
      expect(failed).toMatchObject({ state: "ready", exportFailure: { reason: "no_space", retries: n } });
      expect(failed.exportProgress).toBeUndefined();
    }
    fake.export(id, "e9");
    fake.step(id);
    expect(fake.step(id).state).toBe("exported");
    fake.edit(id, fake.timeline(id).revision, { kind: "remove", slot: 1 });
    fake.export(id, "e10");
    expect(fake.failExport(id, "render_failed").exportFailure?.retries).toBe(0);
  });

  it("keeps the key of an export answered unchanged: made again after an edit, it renders nothing (#1088 review)", () => {
    const { fake, id } = madeOne("s8");
    fake.export(id, "e1");
    fake.step(id);
    expect(fake.step(id).state).toBe("exported");
    expect(fake.export(id, "e2").state).toBe("exported");
    fake.edit(id, fake.timeline(id).revision, { kind: "remove", slot: 1 });
    expect(fake.export(id, "e2").state).toBe("ready");
    expect(fake.export(id, "e3").state).toBe("exporting");
  });

  it("exports one project at a time: the next waits queued at 0, and starts once the first is done", () => {
    const fake = new VenusFake({ advanceOnRead: false });
    const first = fake.made("q1", [file("q1.mp4")]).id;
    const second = fake.made("q2", [file("q2.mp4")]).id;
    expect(fake.export(first, "e1").exportProgress).toEqual({ percent: 0 });
    expect(fake.export(second, "e2")).toMatchObject({
      state: "exporting",
      exportProgress: { percent: 0, queued: true },
    });
    // Still waiting while the first renders.
    fake.step(first);
    expect(fake.step(second).exportProgress).toEqual({ percent: 0, queued: true });
    expect(fake.step(first).state).toBe("exported");
    // Its turn: it starts at 0, then goes as any export.
    expect(fake.step(second).exportProgress).toEqual({ percent: 0 });
    expect(fake.step(second).exportProgress).toMatchObject({ percent: 50 });
    // The sample's export queues nothing.
    expect(fake.export(SAMPLE_ID, "e3").state).toBe("ready");
  });

  it("answers each kind of sentence, every reply with an id", () => {
    const { fake, id } = madeOne("s7");
    const ask = (text: string, slot?: number) => fake.ask(id, text, slot);
    const found = ask("找一段有海的", 3);
    expect(found).toMatchObject({ kind: "results", group: { title: "海", slot: 3 } });
    expect(found.group?.items.length).toBeLessThanOrEqual(6);
    expect(found.group?.items.every((c) => c.at !== undefined && c.at >= c.from && c.at <= c.to)).toBe(true);
    expect(ask("找没有的东西").kind).toBe("none_found");
    expect(ask("这段是哪天拍的", 4)).toMatchObject({ kind: "answer", answer: { slot: 4, sourceDuration: 12 } });
    expect(ask("把3、4合并")).toMatchObject({ kind: "unsupported", category: "merge" });
    expect(ask("加个滤镜")).toMatchObject({ kind: "unsupported", category: "effect", effect: "filter" });
    expect(ask("删掉这个")).toMatchObject({ kind: "guide", category: "delete" });
    // Questions this version does not answer (PRD M8-5): no fixed sentence after.
    expect(ask("这段是在哪拍的", 4)).toMatchObject({ kind: "unsupported", category: "location" });
    expect(ask("这个人是谁", 4)).toMatchObject({ kind: "unsupported", category: "identity" });
    expect(ask("一共拍了多少段")).toMatchObject({ kind: "unsupported", category: "project_stats" });
    expect(ask("你好").kind).toBe("fallback");
    const ids = [found, ask("你好")].map((r) => r.id);
    expect(new Set(ids).size).toBe(2);
  });

  it("answers searches with search_unavailable while the search is down, and questions as ever", async () => {
    const fake = new VenusFake();
    const { id } = fake.made("s8", [file("s8.mp4")]);
    server.use(...videocutHandlers(fake, http));
    fake.setSearch(false);
    const base = `${window.location.origin}/api/v1/videocut`;
    expect(await (await fetch(`${base}/assistant`)).json()).toEqual({ search: false });
    const ask = async (text: string) =>
      (
        await fetch(`${base}/projects/${id}/assistant`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text }),
        })
      ).json();
    expect(await ask("找一段有海的")).toMatchObject({ kind: "search_unavailable" });
    expect(await ask("这段是哪天拍的")).toMatchObject({ kind: "answer" });
  });

  it("keeps a reply's latest rating, takes none as taking it back, and refuses a reply it never gave", async () => {
    const fake = new VenusFake();
    const { id } = fake.made("s9", [file("s9.mp4")]);
    server.use(...videocutHandlers(fake, http));
    const reply = fake.ask(id, "你好");
    const rate = (messageId: string, body: unknown) =>
      fetch(`${window.location.origin}/api/v1/videocut/projects/${id}/assistant/${messageId}/rating`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await rate(reply.id, { rating: "up" })).status).toBe(204);
    expect(fake.ratingOf(id, reply.id)).toEqual({ rating: "up" });
    const down = { rating: "down", reasons: ["irrelevant"], text: "想要水下的" };
    expect((await rate(reply.id, down)).status).toBe(204);
    expect(fake.ratingOf(id, reply.id)).toEqual(down);
    expect((await rate(reply.id, { rating: "none" })).status).toBe(204);
    expect(fake.ratingOf(id, reply.id)).toBeUndefined();
    expect((await rate("reply:never", { rating: "up" })).status).toBe(404);
    expect(refused(() => fake.rate(id, "reply:never", { rating: "up" }))).toEqual({ status: 404, code: "not_found" });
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

  it("saves a star independently, requiring inclusion at generation", () => {
    const fake = stepped();
    const { project } = fake.create("k", [file("a.mp4"), file("b.mp4")]);
    const b = project.files[1];
    fake.select(project.id, [{ fileId: b.id, selected: false, starred: true }]);
    expect(project.files[1]).toMatchObject({ selected: false, starred: true });
    expect(refused(() => fake.generate(project.id, "missed"))).toMatchObject({
      status: 400,
      code: "validation_failed",
    });
    fake.select(project.id, [{ fileId: b.id, starred: false }]);
    expect(project.files[1]).toMatchObject({ selected: false, starred: false });
  });

  it("counts a failed read as settled but protects the star from bulk removal", () => {
    const fake = stepped();
    const { project } = fake.create("k", [file("a.mp4"), file("b.mp4", false)]);
    const [, b] = project.files;
    fake.select(project.id, [{ fileId: b.id, starred: true }]);
    expect(project.state).toBe("importing");
    fake.addFiles(project.id, [failed("b.mp4")]);
    expect(project.state).toBe("pending");
    fake.removeFile(project.id, b.id, true);
    expect(project.files[1]).toMatchObject({ read: true, readFailed: true, selected: false, starred: true });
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
    it("keeps the ready files after two minutes without a report, counting POST .../files as one", () => {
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
      expect(fake.project(project.id)).toMatchObject({ state: "pending", files: [{ name: "a.mp4", read: true }] });
    });

    it("drops a timed-out import without a ready file", () => {
      const fake = stepped();
      const { project } = fake.create("k", [file("a.mp4", false), failed("b.mp4")]);
      fake.elapse(120);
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

    it("interrupts an uploading project after its own deadline, counting generate, resume and assets as a report", () => {
      const fake = stepped();
      const { project } = fake.create("k", [file("a.mp4"), file("b.mp4")]);
      const [a, b] = project.files;
      // Pending with every file read needs none; generating is the first.
      fake.elapse(600);
      fake.generate(project.id, "g");
      fake.elapse(74);
      expect(project.state).toBe("uploading");
      fake.addVideo(project.id, "a1", "photo:a", a.id);
      fake.elapse(74);
      expect(project.state).toBe("uploading");
      fake.elapse(1);
      expect(project.state).toBe("upload_interrupted");
      fake.resume(project.id);
      fake.elapse(74);
      expect(project.state).toBe("uploading");
      fake.heartbeat(project.id);
      fake.elapse(74);
      expect(project.state).toBe("uploading");
      fake.addVideo(project.id, "a2", "photo:b", b.id);
      fake.step(project.id);
      expect(project.state).toBe("generating");
    });
  });

  it("takes a failed project on to generating on retry, never back to uploading, so no 报到 is waited for", () => {
    const fake = stepped();
    const project = uploading(fake, "k");
    fake.fail(project.id, "analysis", "corrupt_file");
    fake.elapse(600);
    expect(fake.retry(project.id).state).toBe("generating");
    fake.elapse(120);
    expect(project.state).toBe("generating");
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
    // importedThenGenerating is a project that chose before, imported a
    // song or two, and asked to generate while the last was analysed.
    const importedThenGenerating = (fake: VenusFake, before?: string, songs = ["我的歌.mp3"]) => {
      const { project } = fake.create("k", [file("a.mp4"), file("b.mp4")]);
      if (before) fake.settings(project.id, { builtinSong: before });
      for (const title of songs) fake.chooseSong(project.id, { source: "imported", id: `song:${title}`, title });
      fake.generate(project.id, "g");
      return project;
    };

    it("replaces an imported song found unusable after generating by the song before, and goes on", () => {
      const fake = stepped();
      const project = importedThenGenerating(fake, "builtin:home");
      const updatedAt = project.updatedAt;
      fake.songUnusable(project.id);
      expect(project).toMatchObject({
        state: "uploading",
        updatedAt,
        settings: {
          song: { source: "builtin", id: "builtin:home", status: "ready", replaced: { title: "我的歌.mp3" } },
        },
      });
      expect(project.failure).toBeUndefined();
    });

    it("goes back past several imports to the song before the first, or the default without one", () => {
      const fake = stepped();
      const project = importedThenGenerating(fake, "builtin:road", ["一.mp3", "二.mp3"]);
      fake.songUnusable(project.id);
      expect(project.settings.song).toMatchObject({ id: "builtin:road", replaced: { title: "二.mp3" } });
      const other = new VenusFake({ uploadsArrive: false, advanceOnRead: false });
      const plain = importedThenGenerating(other);
      other.songUnusable(plain.id);
      expect(plain.settings.song).toMatchObject({ id: catalog.defaults.song, replaced: { title: "我的歌.mp3" } });
    });

    it("only marks it before generating: the page goes back itself", () => {
      const fake = stepped();
      const { project } = fake.create("k", [file("a.mp4")]);
      fake.chooseSong(project.id, { source: "imported", id: "song:mine", title: "mine" });
      fake.songUnusable(project.id);
      expect(project.settings.song).toMatchObject({ source: "imported", status: "unusable" });
      expect(project.settings.song?.replaced).toBeUndefined();
      expect(refused(() => fake.generate(project.id, "g"))).toMatchObject({ status: 422, code: "song_unusable" });
    });

    it("changes no setting and takes no song once generating was asked for", () => {
      const fake = stepped();
      const project = importedThenGenerating(fake);
      for (const change of [
        () => fake.settings(project.id, { builtinSong: "builtin:road" }),
        () => fake.chooseSong(project.id, { source: "imported", id: "song:x", title: "x" }),
      ]) {
        expect(refused(change)).toMatchObject({ status: 409, code: "project_state" });
      }
      fake.songUnusable(project.id);
      expect(refused(() => fake.settings(project.id, { builtinSong: "builtin:road" }))).toMatchObject({
        status: 409,
        code: "project_state",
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
      expect(project.settings).toMatchObject({ aspect: "16:9", aspectMode: "manual" });
      fake.settings(project.id, { aspectMode: "auto" });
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
      expect(project.settings).toMatchObject({ aspect: "16:9", aspectMode: "manual" });
    });

    it("takes the open preset and custom with its words, and no other style", () => {
      const fake = stepped();
      const { project } = fake.create("k", [file("a.mp4")]);
      expect(catalog.styles.map((style) => style.label)).toEqual(["智能推荐", "人物优先", "风景优先", "时间顺序"]);
      expect(catalog.styles.filter((style) => style.open).map((style) => style.id)).toEqual(["smart"]);
      expect(project.settings.style).toBe("smart");
      fake.settings(project.id, { style: CUSTOM_STYLE, styleText: "多拍孩子" });
      expect(project.settings).toMatchObject({ style: "custom", styleText: "多拍孩子" });
      for (const style of ["people", "scenery", "chronological", "natural"]) {
        expect(refused(() => fake.settings(project.id, { style }))).toMatchObject({
          status: 400,
          code: "validation_failed",
        });
      }
      expect(project.settings.style).toBe("custom");
    });

    it("takes 自定义's words up to 100 characters, as the server does", () => {
      const fake = stepped();
      const { project } = fake.create("k", [file("a.mp4")]);
      // 100 characters, though an emoji is two UTF-16 units.
      fake.settings(project.id, { styleText: "😀".repeat(100) });
      expect(project.settings.styleText).toBe("😀".repeat(100));
      for (const styleText of ["字".repeat(101), "先风景\0后人物"]) {
        expect(refused(() => fake.settings(project.id, { styleText }))).toMatchObject({
          status: 400,
          code: "validation_failed",
        });
      }
      expect(project.settings.styleText).toBe("😀".repeat(100));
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

  it("names a project by its videos' days once they are read, unless it was renamed", () => {
    const fake = stepped();
    const at = (name: string, takenAt: string) => ({ ...file(name), takenAt });
    const both = [at("a.mp4", "2026-11-02T10:00:00+08:00"), at("b.mp4", "2026-11-07T10:00:00+08:00")];
    const waiting = both.map((local) => ({ ...local, read: false }));
    expect(fake.create("read", both).project.name).toBe("11月2日至7日·2天");
    expect(fake.create("again", both).project.name).toBe("11月2日至7日·2天 2");
    const late = fake.create("late", waiting).project;
    const renamed = fake.create("renamed", waiting).project;
    expect([late.name, renamed.name]).toEqual(["新的旅行 1", "新的旅行 2"]);
    fake.settings(renamed.id, { name: "新的旅行 2" });
    for (const { id } of [late, renamed]) fake.addFiles(id, both);
    expect([late.name, renamed.name]).toEqual(["11月2日至7日·2天 3", "新的旅行 2"]);
    fake.addFiles(late.id, [at("c.mp4", "2026-11-09T10:00:00+08:00")]);
    expect(late.name).toBe("11月2日至7日·2天 3");
    const old = [at("d.mp4", "2025-12-30T10:00:00+08:00"), at("e.mp4", "2026-01-02T10:00:00+08:00")];
    expect(fake.create("years", old).project.name).toBe("2025年12月30日至2026年1月2日·2天");
  });

  it("allocates a name once and permits duplicate manual names", () => {
    const fake = stepped();
    const create = (id: string, folder?: string) => fake.create(id, [file("a.mp4")], undefined, folder).project;
    const first = create("one");
    expect(first.name).toBe("新的旅行 1");
    fake.settings(first.id, { name: " 新的旅行 7 " });
    fake.select(first.id, [{ fileId: first.files[0].id, selected: false }]);
    expect(first.name).toBe("新的旅行 7");
    expect(create("two").name).toBe("新的旅行 8");
    expect(create("three", "周末").name).toBe("周末");
    expect(create("four", "周末").name).toBe("周末 2");
    fake.settings(first.id, { name: "周末" });
    const at = first.updatedAt;
    fake.settings(first.id, { name: " 周末 " });
    expect(first.updatedAt).toBe(at);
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
