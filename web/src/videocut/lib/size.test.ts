import { describe, expect, it } from "vitest";

import { megabytes } from "./size";

describe("megabytes", () => {
  it("writes a film's size in decimal MB, as the PRD does", () => {
    expect(megabytes(212_000_000)).toBe("212 MB");
    expect(megabytes(48_000_000)).toBe("48 MB");
    expect(megabytes(211_600_000)).toBe("212 MB");
    expect(megabytes(1_234_500_000)).toBe("1,235 MB");
  });

  it("keeps one decimal under 10 MB, so a small film is not 0 MB", () => {
    expect(megabytes(400_000)).toBe("0.4 MB");
    expect(megabytes(9_440_000)).toBe("9.4 MB");
    expect(megabytes(3_000_000)).toBe("3 MB");
  });
});
