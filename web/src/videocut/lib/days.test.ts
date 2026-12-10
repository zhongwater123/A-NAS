import { describe, expect, it } from "vitest";

import { dayOf, daysList, daysName } from "./days";

describe("days of a trip", () => {
  it("names them as the server does", () => {
    expect(daysName(["2026-11-07T10:00:00+08:00", "2026-11-02T09:00:00+08:00", "2026-11-04T20:00:00+08:00"])).toBe(
      "11-02至11-07·3天",
    );
    expect(daysName(["2026-11-02T09:00:00+08:00", "2026-11-02T23:30:00+08:00"])).toBe("11-02·1天");
    expect(daysName(["2025-12-30T09:00:00+08:00", "2026-01-02T09:00:00+08:00"])).toBe("2025-12-30至2026-01-02·2天");
    expect(daysName([undefined])).toBe("未知日期");
  });

  it("lists each day once, with years where the days cross one (已添加N段，归入 日期)", () => {
    expect(daysList(["2026-11-03T10:00:00+08:00", "2026-11-02T09:00:00+08:00", "2026-11-03T20:00:00+08:00"])).toBe(
      "11-02、11-03",
    );
    // The same month and day of two years are two days.
    expect(daysList(["2026-11-02T09:00:00+08:00", undefined, "2025-11-02T09:00:00+08:00"])).toBe(
      "2025-11-02、2026-11-02、未知日期",
    );
    expect(daysList([undefined])).toBe("未知日期");
  });

  it("takes the day where the file was shot", () => {
    // 23:30 in Auckland is the 2nd there, the 1st in Beijing.
    expect(dayOf("2026-11-02T00:30:00+13:00")).toBe("2026-11-02");
    expect(dayOf(undefined)).toBeUndefined();
  });
});
