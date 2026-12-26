import { describe, expect, it } from "vitest";

import { restoredName } from "./format";

const now = new Date(2026, 9, 12, 14, 30);
const suffix = " (恢复 10-12 14.30)";
const bytes = (value: string) => new TextEncoder().encode(value).length;

describe("restoredName suggestions", () => {
  it.each([
    ["报告.docx", "file", `报告${suffix}.docx`],
    ["报告", "file", `报告${suffix}`],
    [".notes", "file", `.notes${suffix}`],
    ["报告.旧", "directory", `报告.旧${suffix}`],
  ] as const)("preserves the ordinary suggestion for %s", (name, kind, expected) => {
    expect(restoredName(name, kind, now)).toBe(expected);
  });

  it.each([
    ["字".repeat(83) + ".txt", "file", "字".repeat(76) + suffix + ".txt"],
    ["🙂".repeat(63) + ".md", "file", "🙂".repeat(57) + suffix + ".md"],
    ["a".repeat(255), "directory", "a".repeat(234) + suffix],
  ] as const)("fits a long valid %s without splitting a code point", (name, kind, expected) => {
    expect(bytes(name)).toBeLessThanOrEqual(255);
    const result = restoredName(name, kind, now);
    expect(result).toBe(expected);
    expect(bytes(result)).toBeLessThanOrEqual(255);
  });

  it("keeps a suggestion exactly at the byte limit", () => {
    const name = "a".repeat(230) + ".txt";
    const result = restoredName(name, "file", now);
    expect(result).toBe("a".repeat(230) + suffix + ".txt");
    expect(bytes(result)).toBe(255);
  });

  it("keeps an extension when it leaves room for a stem", () => {
    const extension = "." + "x".repeat(231);
    expect(restoredName("abcd" + extension, "file", now)).toBe("ab" + suffix + extension);
  });

  it("uses a shortened whole name when the extension leaves no complete stem character", () => {
    const name = "字." + "x".repeat(231);
    expect(restoredName(name, "file", now)).toBe("字." + "x".repeat(230) + suffix);
  });
});
