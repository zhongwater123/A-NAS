import { describe, expect, it } from "vitest";

import { fitInto, VenusFake } from "./fake";

describe("the fake's move_shot", () => {
  it("moves each shot's candidates with it, as the server does (#963 review)", () => {
    const fake = new VenusFake();
    const id = fake.made("k", [
      { name: "a.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
    ]).id;
    // 主歌 is slots 3–7. A replace at slot 3 puts the beat it took out first
    // among slot 3's candidates.
    let timeline = fake.timeline(id);
    const out = timeline.shots.find((shot) => shot.slot === 3)?.beat;
    const taken = fake.candidates(id, 3).items[0];
    timeline = fake.edit(id, timeline.revision, { kind: "replace", slot: 3, beat: taken.beat });
    expect(fake.candidates(id, 3).items[0].beat).toBe(out);
    // Dragged to slot 5, the shot takes its candidates along.
    timeline = fake.edit(id, timeline.revision, { kind: "move_shot", slot: 3, to: 5 });
    expect(timeline.shots.find((shot) => shot.slot === 5)?.beat).toBe(taken.beat);
    expect(fake.candidates(id, 5).items[0].beat).toBe(out);
    expect(fake.candidates(id, 3).items.map((c) => c.beat)).not.toContain(out);
  });
});

describe("the fake's move_shot into a slot of another length", () => {
  it("takes the piece again around its middle, as the server does (#963 review)", () => {
    const fake = new VenusFake();
    const id = fake.made("k", [
      { name: "a.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
    ]).id;
    // Slot 5 is made 3 s long; slot 3's shot shows 2 s of its video.
    let timeline = fake.timeline(id);
    const five = timeline.shots.find((shot) => shot.slot === 5);
    if (!five) throw new Error("no slot 5");
    five.end = five.start + 3;
    const moved = timeline.shots.find((shot) => shot.slot === 3);
    if (!moved) throw new Error("no slot 3");
    const [was, middle] = [{ from: moved.from, to: moved.to }, (moved.from + moved.to) / 2];
    timeline = fake.edit(id, timeline.revision, { kind: "move_shot", slot: 3, to: 5 });
    const placed = timeline.shots.find((shot) => shot.slot === 5);
    if (!placed) throw new Error("no slot 5");
    // Around its middle, within the video: what it showed, and more.
    expect(placed.to - placed.from).toBeCloseTo(3);
    expect(placed.from).toBe(Math.max(middle - 1.5, 0));
    expect(placed.from <= was.from && placed.to >= was.to).toBe(true);
  });

  it("slows a video shorter than the slot", () => {
    expect(fitInto({ start: 0, end: 4 }, { sourceDuration: 2, from: 0, to: 2, speed: 1 })).toEqual({
      sourceDuration: 2,
      from: 0,
      to: 2,
      speed: 0.5,
    });
  });
});

describe("the fake's reorder_parts", () => {
  it("moves each part's summary with its shots (#963 review)", () => {
    const fake = new VenusFake();
    const id = fake.made("k", [
      { name: "a.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
    ]).id;
    const before = fake.timeline(id);
    const [a, b] = [before.parts[1], before.parts[2]];
    const after = fake.edit(id, before.revision, { kind: "reorder_parts", from: a.index, to: b.index });
    expect(after.parts[1].summary).toBe(b.summary);
    expect(after.parts[2].summary).toBe(a.summary);
  });
});

describe("the fake's project covers", () => {
  const file = (name: string, takenAt?: string) => ({
    name,
    takenAt,
    size: 1000,
    modifiedAt: "2026-11-20T08:00:00Z",
    read: true,
    duration: 8,
  });

  it("sorts invalid and missing times last, breaks ties by list order and respects selection", () => {
    const fake = new VenusFake({ advanceOnRead: false });
    const { project } = fake.create("covers", [
      file("invalid.mov", "unknown"),
      file("missing.mov"),
      file("later.mov", "2026-11-20T08:00:00Z"),
      file("first.mov", "2026-11-20T10:00:00+03:00"),
      file("same-time.mov", "2026-11-20T07:00:00Z"),
    ]);
    for (const entry of project.files) entry.hasThumbnail = true;
    const cover = () => fake.list().items[0].coverFileId;
    const [invalid, missing, later, first, tied] = project.files;
    expect(cover()).toBe(first.id);
    fake.select(project.id, [{ fileId: first.id, selected: false }]);
    expect(cover()).toBe(tied.id);
    project.files[4].readFailed = true;
    expect(cover()).toBe(later.id);
    fake.select(project.id, [{ fileId: later.id, selected: false }]);
    expect(cover()).toBe(invalid.id);
    fake.select(project.id, [{ fileId: invalid.id, selected: false }]);
    expect(cover()).toBe(missing.id);
  });

  it("keeps cut-page imports out of the draft files and uses the first shot even without a film", () => {
    const fake = new VenusFake();
    const project = fake.made("cut-cover", [file("original.mov")]);
    project.files[0].hasThumbnail = true;
    const added = fake.addVideo(project.id, "add-cut-video", "asset:cut-video");
    expect(added.fileId).toBeUndefined();
    expect(fake.project(project.id).files.map(({ name }) => name)).toEqual(["original.mov"]);
    const shot = fake.timeline(project.id).shots[0];
    delete project.film;
    fake.fail(project.id, "generate", "busy");
    expect(fake.list().items[0]).toMatchObject({
      coverFileId: undefined,
      coverAssetId: shot.assetId,
      coverAt: shot.from,
    });
  });
});
