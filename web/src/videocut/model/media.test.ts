import { afterEach, describe, expect, it, vi } from "vitest";

import { releaseMedia } from "./media";

// media.ts reads the build's flag when it loads, so each case loads it anew.
async function frameURLIn(standIns: string) {
  vi.stubEnv("VITE_VIDEOCUT_STANDINS", standIns);
  vi.resetModules();
  return (await import("./media")).frameURL;
}

describe("frameURL", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("asks VideoCut for a project's own frames, in the Fake preview too (#885)", async () => {
    for (const flag of ["", "1"]) {
      const frameURL = await frameURLIn(flag);
      expect(frameURL("project:a", "asset:1", 1.5)).toBe(
        "/api/v1/videocut/projects/project%3Aa/assets/asset%3A1/frame?t=1500",
      );
    }
  });

  it("draws the sample's frames in the Fake preview, as VideoCut does not serve them yet", async () => {
    expect((await frameURLIn("1"))("sample", "sample-asset:1", 2)).toMatch(/^data:image\/svg\+xml,/);
    expect((await frameURLIn(""))("sample", "sample-asset:1", 2)).toBe(
      "/api/v1/videocut/projects/sample/assets/sample-asset%3A1/frame?t=2000",
    );
  });
});

describe("releaseMedia", () => {
  afterEach(() => vi.restoreAllMocks());

  const withNetwork = (state: number) => {
    const element = document.createElement("video");
    element.setAttribute("src", "/proxy");
    vi.spyOn(element, "networkState", "get").mockReturnValue(state);
    const pause = vi.spyOn(element, "pause").mockImplementation(() => undefined);
    vi.spyOn(element, "paused", "get").mockReturnValue(false);
    const load = vi.spyOn(element, "load").mockImplementation(() => undefined);
    return { element, pause, load };
  };

  it("stops a download in flight: pauses, drops the address and loads the empty element", () => {
    const { element, pause, load } = withNetwork(HTMLMediaElement.NETWORK_LOADING);
    releaseMedia(element);
    expect(pause).toHaveBeenCalled();
    expect(element.hasAttribute("src")).toBe(false);
    expect(load).toHaveBeenCalledOnce();
  });

  it("drops an address not yet selected without loading", () => {
    const { element, load } = withNetwork(HTMLMediaElement.NETWORK_EMPTY);
    releaseMedia(element);
    expect(element.hasAttribute("src")).toBe(false);
    expect(load).not.toHaveBeenCalled();
  });
});
