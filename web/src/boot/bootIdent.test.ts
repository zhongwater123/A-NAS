import { afterEach, describe, expect, it, vi } from "vitest";

import { animationFrames, drawableCanvas } from "../test/canvas";
import {
  BOOT_TIMELINE,
  crtParams,
  lockupTime,
  startBootIdent,
  startIdentLockup,
  TAGLINE,
  taglineGlyphs,
} from "./bootIdent";
import { createRenderer } from "./crtRenderer";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const hooks = () => ({ onShow: vi.fn(), onFade: vi.fn(), onDone: vi.fn() });

describe("boot ident timeline", () => {
  it("powers on from a beam through static to a steady picture", () => {
    const warming = crtParams(0.05, 0);
    expect(warming.open).toBeLessThan(0.01);
    expect(warming.beam).toBeGreaterThan(0);
    expect(crtParams(0.3, 0).stat).toBeGreaterThan(0.5);
    expect(crtParams(4.5, 0)).toMatchObject({ open: 1, openX: 1, beam: 0, stat: 0, roll: -2 });
  });

  it("switches off to a line, then a dot, and is dark before the overlay fades", () => {
    const line = crtParams(BOOT_TIMELINE.exit + 0.16, 0);
    expect(line.open).toBeLessThan(0.01);
    expect(line.openX).toBe(1);
    expect(line.beam).toBe(1);
    expect(crtParams(BOOT_TIMELINE.exit + 0.4, 0).openX).toBeLessThan(0.01);
    expect(crtParams(BOOT_TIMELINE.fadeStart, 0).beam).toBe(0);
  });

  it("has a glyph for every tagline character", () => {
    for (const ch of TAGLINE) expect(taglineGlyphs[ch]).toBeDefined();
  });

  it("does not start when the browser cannot draw on a canvas", () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => null);
    expect(startBootIdent(document.createElement("canvas"), hooks(), createRenderer)).toBeNull();
  });

  it("does not start, and says why, when the canvas fails while the scene is drawn", () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      () => ({}) as unknown as CanvasRenderingContext2D,
    );
    expect(startBootIdent(document.createElement("canvas"), hooks(), createRenderer)).toBeNull();
    expect(warned).toHaveBeenCalledWith("A-NAS boot ident cannot start", expect.any(TypeError));
  });

  it("tells the caller once, after the first frame is drawn", () => {
    drawableCanvas();
    const frames = animationFrames();
    const on = hooks();
    const player = startBootIdent(document.createElement("canvas"), on, createRenderer);
    expect(player).not.toBeNull();
    expect(on.onShow).not.toHaveBeenCalled();

    frames.queued[0](16);
    frames.queued[1](32);
    expect(on.onShow).toHaveBeenCalledTimes(1);
    expect(on.onDone).not.toHaveBeenCalled();
    player?.stop();
  });

  it("ends without counting as shown, and says why, when the first frame fails", () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const clears = drawableCanvas();
    const frames = animationFrames();
    const on = hooks();
    expect(startBootIdent(document.createElement("canvas"), on, createRenderer)).not.toBeNull();

    clears.mockImplementation(() => {
      throw new Error("context lost");
    });
    frames.queued[0](16);
    expect(on.onShow).not.toHaveBeenCalled();
    expect(on.onDone).toHaveBeenCalledTimes(1);
    expect(warned).toHaveBeenCalledWith("A-NAS boot ident stopped", expect.any(Error));
  });
});

describe("sign-in lockup", () => {
  it("locks the name in once, then rests and ends each idle cycle with a glint", () => {
    expect(lockupTime(0)).toBeLessThan(2.25);
    expect(lockupTime(1)).toBeCloseTo(3.2);
    expect(lockupTime(5)).toBe(4.7);
    expect(lockupTime(2.5 + 11 - 0.5)).toBeCloseTo(4.2);
    expect(lockupTime(2.5 + 11 + 1)).toBe(4.7);
  });

  it("does not start when the browser cannot draw on a canvas", () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => null);
    expect(startIdentLockup(document.createElement("canvas"))).toBeNull();
  });

  it("draws nothing while paused and carries on when resumed", () => {
    const clears = drawableCanvas();
    const frames = animationFrames();
    const lockup = startIdentLockup(document.createElement("canvas"));
    expect(lockup).not.toBeNull();
    expect(frames.queued).toHaveLength(1);

    lockup?.pause();
    expect(frames.cancelled).toHaveBeenCalledWith(1);
    // A frame the browser had already handed out draws nothing and asks for no other.
    const drawn = clears.mock.calls.length;
    frames.queued[0](16);
    expect(clears.mock.calls.length).toBe(drawn);
    expect(frames.queued).toHaveLength(1);

    lockup?.resume();
    frames.queued[1](32);
    expect(clears.mock.calls.length).toBeGreaterThan(drawn);
    expect(frames.queued).toHaveLength(3);
    lockup?.stop();
  });
});
