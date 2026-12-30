import { describe, expect, it } from "vitest";

import { songGain } from "./songFade";

describe("songGain", () => {
  it("rises over the first 0.3 s and falls to silence over the last 2.5", () => {
    const gains = [-1, 0, 0.15, 0.3, 15, 27.5, 28.75, 30, 31].map((t) => songGain(t, 30).toFixed(2));
    expect(gains).toEqual(["0.00", "0.00", "0.50", "1.00", "1.00", "1.00", "0.50", "0.00", "0.00"]);
  });

  it("fades a film under 2.5 s from its start, both fades at once, and leaves it audible at its end", () => {
    expect(songGain(0.15, 2)).toBeCloseTo(0.5 * 0.94);
    expect(songGain(2, 2)).toBeCloseTo(0.2);
  });
});
