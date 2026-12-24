import { describe, expect, it } from "vitest";

import { decodeText } from "./textEncoding";

const bytes = (...values: number[]) => new Uint8Array(values).buffer;

describe("decodeText", () => {
  it.each([
    ["UTF-8", bytes(0xe9, 0x9c, 0x80, 0x0a), "需\n"],
    ["UTF-8 with a byte order mark", bytes(0xef, 0xbb, 0xbf, 0xe9, 0x9c, 0x80), "需"],
    ["UTF-16 as Notepad's “Unicode”", bytes(0xff, 0xfe, 0x00, 0x97, 0x61, 0x00), "需a"],
    ["UTF-16, big endian", bytes(0xfe, 0xff, 0x97, 0x00, 0x00, 0x61), "需a"],
    ["GBK", bytes(0xd0, 0xe8, 0xc7, 0xf3, 0x2c, 0x31), "需求,1"],
    ["four-byte GB18030", bytes(0x81, 0x39, 0xef, 0x30), "㐁"],
    ["an empty file", bytes(), ""],
  ])("reads %s", (_encoding, file, text) => {
    expect(decodeText(file)).toBe(text);
  });

  it.each([
    ["no text", bytes(0x61, 0xff, 0xff)],
    ["UTF-16 cut in the middle of a character", bytes(0xff, 0xfe, 0x00, 0x97, 0x61)],
  ])("does not guess at %s", (_what, file) => {
    expect(decodeText(file)).toBeUndefined();
  });
});
