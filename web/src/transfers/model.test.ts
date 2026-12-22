import { describe, expect, it } from "vitest";

import { failureText, speedText } from "./model";

it("distinguishes a changing archive source from a lost connection", () => {
  expect(failureText("archive_changed")).toContain("打包时文件发生变化");
  expect(failureText("interrupted")).toBe("连接中断");
});

describe("speedText", () => {
  it("adds how long is left only while bytes are left", () => {
    expect(speedText(2_000_000, 300_000_000)).toBe("1.9 MiB/s · 约 3 分钟");
    expect(speedText(1_048_576, 1_048_576 * 7_190)).toBe("1.0 MiB/s · 约 2 小时");
    expect(speedText(1_048_576, 1_048_576)).toBe("1.0 MiB/s · 不到 1 分钟");
    // A file fully sent waits for the NAS to confirm it: no dangling separator.
    expect(speedText(2_000_000, 0)).toBe("1.9 MiB/s");
  });
});
