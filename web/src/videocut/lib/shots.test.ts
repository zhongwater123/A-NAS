import { describe, expect, it } from "vitest";

import type { Shot } from "../api/client";
import { rateOf, SLOWEST, shotAt, shotIndexAt, sourceAt } from "./shots";

const shot = (slot: number, change: Partial<Shot> = {}): Shot => ({
  slot,
  part: 1,
  start: (slot - 1) * 2,
  end: slot * 2,
  bars: 1,
  beat: `a/${slot}`,
  assetId: "a",
  sourceDuration: 8,
  from: 1,
  to: 3,
  speed: 1,
  anchor: false,
  fitted: false,
  ...change,
});

describe("shotIndexAt", () => {
  const shots = [shot(1), shot(2), shot(3)];

  it("finds the shot playing, its start in it and its end in the next", () => {
    expect(shotIndexAt(shots, 0)).toBe(0);
    expect(shotIndexAt(shots, 2)).toBe(1);
    expect(shotIndexAt(shots, 5.9)).toBe(2);
    expect(shotAt(shots, 3)?.slot).toBe(2);
  });

  it("holds the last shot from the film's very end, and has none before the start or in an empty film", () => {
    expect(shotIndexAt(shots, 6)).toBe(2);
    expect(shotIndexAt(shots, 6.5)).toBe(2);
    expect(shotIndexAt(shots, -1)).toBe(-1);
    expect(shotIndexAt([], 0)).toBe(-1);
    expect(shotAt(undefined, 0)).toBeUndefined();
  });
});

describe("sourceAt", () => {
  it("is where in its video a shot is, at its speed, and holds at its out point", () => {
    expect(sourceAt(shot(2, { speed: 0.5 }), 3)).toEqual({ at: 1.5, held: false });
    expect(sourceAt(shot(2, { speed: 2 }), 3.5)).toEqual({ at: 3, held: true });
    expect(sourceAt(shot(2), 1)).toEqual({ at: 1, held: false });
  });

  it("plays a shot no slower than SLOWEST", () => {
    expect(rateOf(shot(1, { speed: 0.01 }))).toBe(SLOWEST);
    expect(rateOf(shot(1, { speed: 1.5 }))).toBe(1.5);
  });
});
