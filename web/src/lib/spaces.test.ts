import { describe, expect, it } from "vitest";

import { spaceLabel } from "./spaces";

describe("spaceLabel", () => {
  it("names each kind of space", () => {
    expect(spaceLabel({ kind: "shared" })).toBe("共享空间");
    expect(spaceLabel({ kind: "private" })).toBe("个人空间");
  });

  it("reads a space that has not loaded as the personal one", () => {
    expect(spaceLabel(undefined)).toBe("个人空间");
  });
});
