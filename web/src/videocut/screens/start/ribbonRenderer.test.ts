import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  along,
  bandMesh,
  COURSES,
  createRibbonRenderer,
  PHOTOS,
  type RibbonRenderer,
  runRibbon,
} from "./ribbonRenderer";

describe("the band's course", () => {
  it("passes through its points", () => {
    COURSES.left.forEach((point, i) => {
      along(COURSES.left, i).forEach((value, k) => {
        expect(value).toBeCloseTo(point[k]);
      });
    });
  });

  it.each(["left", "right"] as const)("holds every photo of the %s band once", (side) => {
    // The photo leaving at the far end comes in again at the near one.
    expect((COURSES[side].length - 1) / 2).toBe(PHOTOS);
    // The near end, the mesh's last, is outside the box, so nobody sees it come in.
    const x = bandMesh(side).at(-5)!;
    expect(Math.abs(x)).toBeGreaterThan(1);
  });
});

describe("createRibbonRenderer", () => {
  it("asks for a context pictures of the page can read, and gives up without a graphics card", () => {
    const canvas = document.createElement("canvas");
    // A browser that would draw on the processor refuses such a context.
    const getContext = vi.spyOn(canvas, "getContext").mockReturnValue(null);
    expect(createRibbonRenderer(canvas, "left", new Image())).toBeNull();
    expect(getContext).toHaveBeenCalledExactlyOnceWith(
      "webgl2",
      expect.objectContaining({ failIfMajorPerformanceCaveat: true, preserveDrawingBuffer: true }),
    );
  });
});

describe("runRibbon", () => {
  const canvas = document.createElement("canvas");
  const draw = vi.fn<RibbonRenderer["draw"]>();
  let see: (seen: boolean) => void;
  let reduce: (reduced: boolean) => void;
  let stop: () => void;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    draw.mockClear();
    const media = Object.assign(new EventTarget(), { matches: false });
    reduce = (reduced) => {
      media.matches = reduced;
      media.dispatchEvent(new Event("change"));
    };
    vi.stubGlobal("matchMedia", () => media);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(report: (entries: { isIntersecting: boolean }[]) => void) {
          see = (seen) => report([{ isIntersecting: seen }]);
        }
        observe() {}
        disconnect() {}
      },
    );
    stop = runRibbon(canvas, { draw, free: vi.fn() });
  });
  afterEach(() => {
    stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const drawsIn = (ms: number) => {
    draw.mockClear();
    vi.advanceTimersByTime(ms);
    return draw.mock.calls.length;
  };

  it("moves only while it can be seen, and goes on from where it was", () => {
    expect(drawsIn(500)).toBe(0);
    see(true);
    expect(drawsIn(500)).toBeGreaterThan(10);
    const [before] = draw.mock.lastCall!;
    expect(before).toBeGreaterThan(0);
    see(false);
    expect(drawsIn(60_000)).toBe(0);
    see(true);
    vi.advanceTimersByTime(20);
    expect(draw.mock.calls[0][0] - before).toBeLessThan(0.02);
  });

  it("stands still with reduced motion, also when it is turned on meanwhile", () => {
    see(true);
    reduce(true);
    expect(drawsIn(500)).toBe(0);
    reduce(false);
    expect(drawsIn(500)).toBeGreaterThan(10);
  });

  it("draws no more once stopped", () => {
    see(true);
    stop();
    expect(drawsIn(500)).toBe(0);
  });
});
