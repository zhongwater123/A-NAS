import { describe, expect, it } from "vitest";

import type { Shot } from "../api/client";
import { blendStyles, dimmed, litAt, NO_BLEND, runAt } from "./transitions";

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

describe("the fade at the film's end", () => {
  it("takes the last second, or half of a shot under two, counted from where its transition starts", () => {
    expect([2, 3, 3.25, 3.9, 4, 4.1].map((t) => litAt(shot(), t).toFixed(2))).toEqual([
      "1.00",
      "1.00",
      "0.75",
      "0.10",
      "0.00",
      "0.00",
    ]);
    const short = shot({ start: 3 });
    expect(litAt(short, 3.5)).toBe(1);
    expect(litAt(short, 3.75)).toBe(0.5);
    // 0.2 s more before its start: 1.2 s in all, faded over the last 0.6.
    const blended = shot({ start: 3, transition: { kind: "dissolve", duration: 0.4 } });
    expect(litAt(blended, 3.4)).toBe(1);
    expect(litAt(blended, 3.7)).toBeCloseTo(0.5);
  });

  // The greys of a plain picture, 168 of 255, that many frames into the
  // export's fade of 30, as FFmpeg rendered them.
  it("is as dark as the export at every step", () => {
    const shown = (lit: number) => {
      const [, brightness, contrast] = /brightness\((.*)\) contrast\((.*)\)/.exec(dimmed(lit)) ?? [];
      return Math.max(0, ((168 / 255) * Number(brightness) - 0.5) * Number(contrast) + 0.5) * 255;
    };
    const exported = [
      [4, 143],
      [9, 112],
      [14, 80],
      [19, 49],
      [24, 17],
      [27, 0],
      [29, 0],
    ];
    for (const [frame, grey] of exported) expect(Math.abs(shown(1 - frame / 30) - grey)).toBeLessThan(3);
    expect(dimmed(1)).toBe("");
  });
});
