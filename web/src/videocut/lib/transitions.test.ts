import { describe, expect, it } from "vitest";

import type { Shot } from "../api/client";
import { blendStyles, NO_BLEND, runAt } from "./transitions";

const shot = (change: Partial<Shot> = {}): Shot => ({
  slot: 2,
  part: 1,
  start: 2,
  end: 4,
  bars: 1,
  beat: "a/1",
  assetId: "a",
  sourceDuration: 8,
  from: 1,
  to: 3,
  speed: 1,
  anchor: false,
  fitted: false,
  ...change,
});

describe("runAt", () => {
  it("goes on before the shot's start and past its end, at its speed, within its video", () => {
    expect(runAt(shot(), 1.5)).toBe(0.5);
    expect(runAt(shot({ speed: 0.5 }), 5)).toBe(2.5);
    expect(runAt(shot({ from: 0.2 }), 1.5)).toBe(0);
    expect(runAt(shot({ sourceDuration: 3.1 }), 4.2)).toBeUndefined();
  });
});

describe("blendStyles", () => {
  it("lays the new picture on the old one, from nothing of it to all of it", () => {
    for (const kind of ["dissolve", "wipe", "flash"] as const) {
      expect(blendStyles(kind, 0.5).out).toMatchObject({ visibility: "visible", zIndex: "-1" });
    }
    expect(blendStyles("dissolve", 0.25).into.opacity).toBe("0.250");
    expect(blendStyles("wipe", 0).into.maskImage).toContain("transparent 100.0%, #000 200.0%");
    expect(blendStyles("wipe", 1).into.maskImage).toContain("transparent -100.0%, #000 0.0%");
  });

  it("has both pictures cover the frame, bars and all", () => {
    for (const kind of ["dissolve", "wipe", "flash"] as const) {
      const { out, into } = blendStyles(kind, 0.5);
      for (const style of [out, into]) expect(style.backgroundColor).toBe("#000");
    }
    expect(NO_BLEND.backgroundColor).toBe("");
  });

  it("goes from the old picture through white to the new one", () => {
    const start = blendStyles("flash", 0);
    expect(start.into.opacity).toBe("0");
    expect(start.out.filter).toBe("contrast(1.000) brightness(1.000)");
    const white = blendStyles("flash", 0.2);
    for (const { filter } of [white.out, white.into]) expect(filter).toMatch(/^contrast\(0\.0\d+\) brightness\(/);
    expect(blendStyles("flash", 1).into).toMatchObject({ opacity: "1", filter: "contrast(1.000) brightness(1.000)" });
  });
});
