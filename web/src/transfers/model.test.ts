import { expect, it } from "vitest";

import { speedText } from "./model";

const MiB = 1024 ** 2;

it.each([
  [2_000_000, 300_000_000, "1.9 MiB/s · 约 3 分钟"],
  [MiB, MiB * 7_190, "1.0 MiB/s · 约 2 小时"],
  [MiB, MiB, "1.0 MiB/s · 不到 1 分钟"],
  // A file fully sent waits for the NAS to confirm it: no dangling separator.
  [2_000_000, 0, "1.9 MiB/s"],
])("adds to a speed of %d how long the %d bytes left take", (speed, left, text) => {
  expect(speedText(speed, left)).toBe(text);
});
