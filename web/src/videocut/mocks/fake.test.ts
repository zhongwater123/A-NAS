import { describe, expect, it } from "vitest";

import { VenusFake } from "./fake";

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
