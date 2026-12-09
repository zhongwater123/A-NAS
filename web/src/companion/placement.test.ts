import { describe, expect, it } from "vitest";

import { floatingArea, withinArea } from "./placement";

const page = { width: 1366, height: 820 };

describe("a remembered place, brought back on the page", () => {
  it("keeps it where it was when it is on the page, and brings in what hangs off it or lies under the rail", () => {
    expect(withinArea({ rx: 0.5, ry: 0.5 }, 240, page)).toEqual({ rx: 0.5, ry: 0.5 });
    // From the bottom right corner: the hit area's right and bottom 8 px inside the page.
    const corner = withinArea({ rx: 1, ry: 1 }, 240, page);
    expect(corner.rx * page.width - 120 + 165).toBeCloseTo(page.width - 8, 6);
    // From the top left, under the rail: out to its right.
    const rail = withinArea({ rx: 0, ry: 0 }, 240, page);
    expect(rail.rx * page.width - 120 + 75).toBeCloseTo(88, 6);
  });

  it("keeps it above the rail along the bottom in the phone layout, a phone on its side too", () => {
    expect(floatingArea({ width: 400, height: 800 }, true)).toEqual({ left: 8, top: 8, right: 392, bottom: 800 - 75 });
    expect(floatingArea({ width: 915, height: 340 }, true)).toEqual({ left: 8, top: 8, right: 907, bottom: 340 - 75 });
    expect(floatingArea(page, false)).toEqual({ left: 88, top: 8, right: 1366 - 8, bottom: 820 - 8 });
  });
});
