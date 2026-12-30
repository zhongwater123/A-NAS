import { describe, expect, it } from "vitest";

import { dayOf } from "./days";

describe("the day of a clip", () => {
  it("takes the day where the file was shot", () => {
    // 23:30 in Auckland is the 2nd there, the 1st in Beijing.
    expect(dayOf("2026-11-02T00:30:00+13:00")).toBe("2026-11-02");
    // A NAS video's time comes in UTC: its day is the member's here.
    const evening = new Date(2026, 10, 7, 0, 30);
    expect(dayOf(evening.toISOString())).toBe("2026-11-07");
    expect(dayOf(new Date(2026, 10, 7, 23, 30).toISOString())).toBe("2026-11-07");
    expect(dayOf(undefined)).toBeUndefined();
  });
});
