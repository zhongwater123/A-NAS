import { describe, expect, it } from "vitest";

import { composing } from "./keys";

describe("composing", () => {
  it("knows the keys an input method takes", () => {
    expect(composing(new KeyboardEvent("keydown", { key: "Enter", isComposing: true }))).toBe(true);
    // Safari's Enter that confirms a candidate comes after the composition ended.
    expect(composing(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229 }))).toBe(true);
    expect(composing(new KeyboardEvent("keydown", { key: "Enter", keyCode: 13 }))).toBe(false);
  });
});
