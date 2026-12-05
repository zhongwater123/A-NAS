import { afterEach, describe, expect, it, vi } from "vitest";

import { clock, duration, inLocalOffset, timecode } from "./time";

describe("times in the film", () => {
  it("shows minutes and seconds, and lengths in seconds", () => {
    expect([clock(0), clock(4), clock(75.9)]).toEqual(["0:00", "0:04", "1:15"]);
    expect([duration(2), duration(1.5)]).toEqual(["2秒", "1.5秒"]);
  });

  it("shows the player's time to a tenth, cut rather than rounded", () => {
    expect([timecode(0), timecode(32.4), timecode(59.96), timecode(65), timecode(-1)]).toEqual([
      "0:00.0",
      "0:32.4",
      "0:59.9",
      "1:05.0",
      "0:00.0",
    ]);
  });
});

describe("a time in the browser's offset", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes it as the server reads it, in the machine's own zone", () => {
    const at = new Date("2026-09-29T07:06:23Z");
    const written = inLocalOffset(at);
    expect(written).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
    expect(new Date(written).getTime()).toBe(at.getTime());
  });

  it("keeps half hours and zones behind UTC", () => {
    const at = new Date("2026-09-29T07:06:23Z");
    const zone = vi.spyOn(Date.prototype, "getTimezoneOffset");
    // getTimezoneOffset is UTC minus local time, in minutes.
    for (const [offset, written] of [
      [-480, "2026-09-29T15:06:23+08:00"],
      [-330, "2026-09-29T12:36:23+05:30"],
      [-780, "2026-09-29T20:06:23+13:00"],
      [210, "2026-09-29T03:36:23-03:30"],
      [0, "2026-09-29T07:06:23+00:00"],
    ] as const) {
      zone.mockReturnValue(offset);
      expect(inLocalOffset(at)).toBe(written);
    }
  });
});
