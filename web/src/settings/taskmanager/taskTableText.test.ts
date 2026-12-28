import { describe, expect, it } from "vitest";

import { taskCountText, taskEmptyText } from "./taskTableText";

describe("task list text", () => {
  it.each([
    [0, 2],
    [1, 2],
    [2, 2],
    [0, 0],
  ])("distinguishes %i matches from %i fetched items when partial", (matched, fetched) => {
    expect(taskCountText("partial", matched, fetched)).toBe(
      `已读取 ${fetched} 项 · 当前匹配 ${matched} 项（数据不完整）`,
    );
  });

  it.each([
    [true, "进程"],
    [false, "服务"],
  ] as const)("limits the partial no-match statement to the fetched rows", (processes, kind) => {
    expect(taskEmptyText("partial", true, processes)).toBe(`已读取的${kind}中没有匹配项，数据不完整`);
  });

  it.each([true, false])("keeps the unfiltered empty partial list explicitly incomplete", (processes) => {
    expect(taskEmptyText("partial", false, processes)).toBe("当前未获取到列表，数据不完整");
  });

  it("keeps complete counts and the existing process and service empty states", () => {
    expect(taskCountText("available", 1, 2)).toBe("1 / 2 项");
    expect(taskCountText("available", 0, 0)).toBe("0 / 0 项");
    expect(taskEmptyText("available", true, true)).toBe("没有匹配的进程");
    expect(taskEmptyText("available", true, false)).toBe("没有匹配的服务");
    expect(taskEmptyText("available", false, true)).toBe("没有可显示的进程");
    expect(taskEmptyText("available", false, false)).toBe("没有运行中的服务");
  });

  it.each(["unavailable", "unsupported", "absent"] as const)("does not imply a known count for %s", (status) => {
    expect(taskCountText(status, 0, 0)).toBe("数量不可用");
    expect(taskCountText(status, 1, 2)).toBe("数量不可用");
  });
});
