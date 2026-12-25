import { describe, expect, it } from "vitest";

import { dayOf } from "./days";

describe("the day of a clip", () => {
  it("takes the day where the file was shot", () => {
    // 23:30 in Auckland is the 2nd there, the 1st in Beijing.
    expect(dayOf("2026-11-02T00:30:00+13:00")).toBe("2026-11-02");
    expect(dayOf(undefined)).toBeUndefined();
  });
});
