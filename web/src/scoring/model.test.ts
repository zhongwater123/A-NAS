import { describe, expect, it } from "vitest";

import { APIError } from "../api/client";
import { retryable } from "./api";
import {
  exportColumns,
  fitIn,
  formatCorrelation,
  formatScore,
  formatSeconds,
  keysFor,
  lanes,
  nudgeScore,
  orientationMatrix,
  parseScore,
  pickScore,
  Stopwatch,
  share,
  snapScore,
  stageAction,
  typeable,
  typingRuleFor,
  uprightSize,
} from "./model";

const key = (value: string, modifiers: Partial<Record<"ctrlKey" | "altKey" | "metaKey" | "shiftKey", boolean>> = {}) =>
  stageAction({ key: value, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, ...modifiers });

describe("stageAction", () => {
  it("moves to whole scores with 0 to 5, by 0.1 with the arrows and 0.01 with Shift, and confirms with Enter", () => {
    expect(key("0")).toEqual({ kind: "set", score: 0 });
    expect(key("5")).toEqual({ kind: "set", score: 500 });
    expect(key("6")).toBeUndefined();
    expect(key("ArrowRight")).toEqual({ kind: "nudge", by: 10 });
    expect(key("ArrowLeft", { shiftKey: true })).toEqual({ kind: "nudge", by: -1 });
    expect(key("Enter")).toEqual({ kind: "confirm" });
  });

  it("skips, marks, goes back and shows the guide", () => {
    expect(key("s")).toEqual({ kind: "skip" });
    expect(key("X")).toEqual({ kind: "flag" });
    expect(key("Backspace")).toEqual({ kind: "undo" });
    expect(key("?")).toEqual({ kind: "guide" });
    expect(key("Escape")).toEqual({ kind: "cancel" });
  });

  it("moves between 打分项 with ↑ and ↓ and looks at 100% with Z", () => {
    expect(key("ArrowUp")).toEqual({ kind: "item", by: -1 });
    expect(key("ArrowDown")).toEqual({ kind: "item", by: 1 });
    expect(key("z")).toEqual({ kind: "zoom" });
    expect(key("Z", { shiftKey: true })).toEqual({ kind: "zoom" });
  });

  it("turns photos with [ and ] and fills the screen with F", () => {
    expect(key("[")).toEqual({ kind: "previous" });
    expect(key("]")).toEqual({ kind: "next" });
    expect(key("f")).toEqual({ kind: "fullscreen" });
    expect(key("F", { shiftKey: true })).toEqual({ kind: "fullscreen" });
  });

  it("leaves the browser's shortcuts and other keys alone", () => {
    expect(key("5", { ctrlKey: true })).toBeUndefined();
    expect(key("s", { metaKey: true })).toBeUndefined();
    expect(key("a")).toBeUndefined();
  });
});

describe("scores", () => {
  it("reads 0 to 5 with at most two decimals as hundredths", () => {
    expect(parseScore("3.47")).toBe(347);
    expect(parseScore(" 5 ")).toBe(500);
    expect(parseScore("0.1")).toBe(10);
    expect(parseScore("5.01")).toBeUndefined();
    expect(parseScore("2.345")).toBeUndefined();
    expect(parseScore("-1")).toBeUndefined();
    expect(formatScore(347)).toBe("3.47");
    expect(formatScore(0)).toBe("0.00");
  });

  it("keeps each scale's scores: a tenth, a whole point or a level", () => {
    expect(snapScore(347, "tenths")).toBe(350);
    expect(snapScore(349, "whole")).toBe(300);
    expect(snapScore(351, "whole")).toBe(400);
    expect([0, 199, 200, 399, 400, 500].map((score) => snapScore(score, "three"))).toEqual([
      100, 100, 300, 300, 500, 500,
    ]);
    expect(formatScore(350, "tenths")).toBe("3.5");
    expect(formatScore(300, "whole")).toBe("3");
    expect(formatScore(300, "three")).toBe("中");
    expect(parseScore("3.5", "tenths")).toBe(350);
    expect(parseScore("3.47", "tenths")).toBeUndefined();
    expect(parseScore("3", "whole")).toBe(300);
    expect(parseScore("3.5", "whole")).toBeUndefined();
    expect(pickScore(200, "three")).toBeUndefined();
    expect(pickScore(500, "three")).toBe(500);
    expect(pickScore(200, "whole")).toBe(200);
  });

  it("scores five levels in whole points from 1, each with its word", () => {
    // A reference score below 1 is shown as the lowest level.
    expect([0, 149, 150, 347, 500].map((score) => snapScore(score, "five"))).toEqual([100, 100, 200, 300, 500]);
    expect([100, 200, 300, 400, 500].map((score) => formatScore(score, "five"))).toEqual([
      "很差",
      "较差",
      "一般",
      "好",
      "很好",
    ]);
    expect(pickScore(0, "five")).toBeUndefined();
    expect(pickScore(400, "five")).toBe(400);
    expect(typeable("five", false)).toBe(false);
    expect(nudgeScore(undefined, -10, "five")).toBe(300);
    expect(nudgeScore(300, 10, "five")).toBe(400);
    expect(nudgeScore(500, 10, "five")).toBe(500);
    expect(nudgeScore(100, -1, "five")).toBe(100);
  });

  it("names the levels of 情绪 from calm to intense, and every other 打分项 from poor to good", () => {
    expect([100, 200, 300, 400, 500].map((score) => formatScore(score, "five", "emotion"))).toEqual([
      "很平静",
      "安静",
      "中间",
      "有张力",
      "激烈",
    ]);
    expect(formatScore(300, "five", "custom_1")).toBe("一般");
    // Three levels of 情绪 do not judge either.
    expect([100, 300, 500].map((score) => formatScore(score, "three", "emotion"))).toEqual(["平静", "中间", "激烈"]);
    expect(formatScore(300, "three", "overall")).toBe("中");
    // The keys under the reading name the same levels.
    expect(keysFor("three", "emotion")).toBe("1 平静　3 中间　5 激烈");
    expect(keysFor("three", "overall")).toBe("1 差　3 中　5 好");
    expect(keysFor("five", "emotion")).toBe("1–5 选档　← → 换一档");
  });

  it("starts 情绪 at 1 on a number line, typed, picked or placed", () => {
    expect(parseScore("0.99", "hundredths", "emotion")).toBeUndefined();
    expect(parseScore("1", "whole", "emotion")).toBe(100);
    expect(parseScore("0", "whole", "overall")).toBe(0);
    expect(pickScore(0, "tenths", "emotion")).toBeUndefined();
    expect(pickScore(0, "tenths", "overall")).toBe(0);
    expect(snapScore(20, "hundredths", "emotion")).toBe(100);
    expect(snapScore(20, "hundredths", "overall")).toBe(20);
    expect(typingRuleFor("tenths", "emotion")).toBe("1 到 5 之间，最多一位小数");
    expect(typingRuleFor("five", "emotion")).toBe("1 到 5 之间的整数");
  });

  it("moves a score by one step of its scale with the arrows, from the middle when there is none", () => {
    expect(nudgeScore(undefined, 10, "hundredths")).toBe(250);
    expect(nudgeScore(347, -1, "hundredths")).toBe(346);
    expect(nudgeScore(350, 1, "tenths")).toBe(360);
    expect(nudgeScore(undefined, -10, "whole")).toBe(200);
    expect(nudgeScore(500, 10, "whole")).toBe(500);
    expect(nudgeScore(undefined, 10, "three")).toBe(300);
    expect(nudgeScore(300, -10, "three")).toBe(100);
    expect(nudgeScore(100, -10, "three")).toBe(100);
  });

  it("stacks thumbnails that would overlap and keeps apart ones that do not", () => {
    const width = 1000;
    expect(
      lanes(
        [
          { at: 0.1, width: 60 },
          { at: 0.9, width: 60 },
        ],
        width,
      ),
    ).toEqual([0, 0]);
    expect(
      lanes(
        [
          { at: 0.5, width: 60 },
          { at: 0.52, width: 60 },
          { at: 0.51, width: 60 },
        ],
        width,
      ),
    ).toEqual([0, 1, 2]);
    expect(
      lanes(
        Array.from({ length: 4 }, () => ({ at: 0.5, width: 60 })),
        width,
      ),
    ).toHaveLength(4);
  });
});

describe("numbers", () => {
  it("shows what is missing as a dash and rounds the rest", () => {
    expect(formatCorrelation(null)).toBe("—");
    expect(formatCorrelation(0.7149)).toBe("0.71");
    expect(formatSeconds(3420)).toBe("3.4 秒");
    expect(share(3, 0)).toBe(0);
    expect(share(5, 4)).toBe(1);
  });
});

describe("a photo on the wall", () => {
  it("fills the box whole, a small photo enlarged as a large one is shrunk", () => {
    expect(fitIn(640, 360, 1600, 900)).toEqual({ inlineSize: 1600, blockSize: 900 });
    expect(fitIn(64, 48, 1600, 900)).toEqual({ inlineSize: 1200, blockSize: 900 });
    expect(fitIn(4032, 3024, 1600, 900)).toEqual({ inlineSize: 1200, blockSize: 900 });
    expect(fitIn(1080, 1440, 1600, 900)).toEqual({ inlineSize: 675, blockSize: 900 });
    expect(fitIn(640, 360, 0, 900)).toBeUndefined();
  });
});

describe("the time on a photo", () => {
  it("runs while the photo is in view and stands still while the page is hidden or a sheet covers it", () => {
    const watch = new Stopwatch();
    watch.start(1_000, true);
    watch.pause(4_000);
    watch.pause(5_000);
    expect(watch.elapsed(9_000)).toBe(3_000);
    watch.resume(9_000);
    watch.resume(9_500);
    expect(watch.elapsed(10_000)).toBe(4_000);
    watch.start(20_000, false);
    expect(watch.elapsed(30_000)).toBe(0);
  });

  it("goes on from the time a photo had when the rater comes back to it", () => {
    const watch = new Stopwatch();
    watch.start(1_000, true);
    const had = watch.elapsed(21_000);
    // The last photo is changed meanwhile, on a time of its own.
    watch.start(21_000, true);
    expect(watch.elapsed(25_000)).toBe(4_000);
    watch.start(25_000, true, had);
    expect(watch.elapsed(25_800)).toBe(20_800);
  });
});

describe("the photo at 100%", () => {
  // Where a CSS matrix sends a point of the stored picture.
  const apply = ([a, b, c, d, e, f]: number[], x: number, y: number) => [a * x + c * y + e, b * x + d * y + f];

  it("turns every EXIF orientation upright, as browsers do", () => {
    const width = 4;
    const height = 3;
    // The stored picture's top-left corner, upright: where each orientation's
    // row 0 and column 0 belong.
    const topLeft: Record<number, number[]> = {
      1: [0, 0],
      2: [4, 0],
      3: [4, 3],
      4: [0, 3],
      5: [0, 0],
      6: [3, 0],
      7: [3, 4],
      8: [0, 4],
    };
    for (let orientation = 1; orientation <= 8; orientation++) {
      const matrix = orientationMatrix(orientation, width, height);
      const upright = uprightSize(orientation, width, height);
      expect(apply(matrix, 0, 0)).toEqual(topLeft[orientation]);
      // The whole picture lands inside the upright box.
      for (const [x, y] of [
        [0, 0],
        [width, 0],
        [0, height],
        [width, height],
      ]) {
        const [ux, uy] = apply(matrix, x, y);
        expect(ux).toBeGreaterThanOrEqual(0);
        expect(ux).toBeLessThanOrEqual(upright.width);
        expect(uy).toBeGreaterThanOrEqual(0);
        expect(uy).toBeLessThanOrEqual(upright.height);
      }
    }
    expect(uprightSize(6, 4000, 3000)).toEqual({ width: 3000, height: 4000 });
  });
});

describe("the export's columns", () => {
  it("has the photo and the rater first, then who, the 打分项 and the rest in a fixed order", () => {
    expect(
      exportColumns(["duration", "composition", "overall", "nickname", "image_size"], ["overall", "composition"]),
    ).toEqual([
      "image_id",
      "image_path",
      "rater",
      "nickname",
      "image_width",
      "image_height",
      "overall",
      "composition",
      "duration_s",
    ]);
    expect(exportColumns([], ["overall"])).toEqual(["image_id", "image_path", "rater"]);
  });
});

describe("retryable", () => {
  it("sends an answer again after a network failure or a service outage, never after a refusal", () => {
    expect(retryable(new TypeError("offline"))).toBe(true);
    expect(retryable(new APIError(0, "network_error"))).toBe(true);
    expect(retryable(new APIError(503, "module_unavailable"))).toBe(true);
    expect(retryable(new APIError(409, "already_rated"))).toBe(false);
    expect(retryable(new APIError(403, "not_rater"))).toBe(false);
  });
});
