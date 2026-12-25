import { beforeEach, describe, expect, it, vi } from "vitest";

import type { UploadHold } from "./album";
import type { UploadState } from "./venusUpload";

// uploadStall is read through useSyncExternalStore, which wants the same
// object back while nothing changed: a new one each read renders again
// without end (#1273 review). Its two sources are stood in for here.
const sources = vi.hoisted(() => ({
  states: {} as Record<string, UploadState>,
  held: undefined as UploadHold | undefined,
}));

vi.mock("./venusUpload", () => ({
  venusUpload: {
    getSnapshot: () => sources.states,
    left: () => [],
    subscribe: () => () => undefined,
  },
}));

vi.mock("./album", () => ({ heldUpload: () => sources.held }));

const { uploadStall } = await import("./uploads");

const state = (change: Partial<UploadState> = {}): UploadState => ({ files: 1, given: 0, missing: 0, ...change });

beforeEach(() => {
  sources.states = {};
  sources.held = undefined;
  uploadStall("w"); // forgets the last test's stall
});

describe("uploadStall", () => {
  it("answers the same object while what holds the upload stays the same", () => {
    sources.states = { w: state() };
    sources.held = "offline";
    const first = uploadStall("w");
    expect(first).toEqual({ held: "offline" });
    sources.states = { w: state({ given: 1 }) };
    expect(uploadStall("w")).toBe(first);
  });

  it("answers the same object while the failure tried again after stays the same", () => {
    const failure = { message: "busy" };
    sources.states = { w: state({ failure }) };
    const first = uploadStall("w");
    expect(first).toEqual({ failure });
    sources.states = { w: state({ failure, given: 1 }) };
    expect(uploadStall("w")).toBe(first);
  });

  it("answers a new object when a hold turns into a failure, or one failure into another", () => {
    sources.states = { w: state({ failure: { message: "busy" } }) };
    sources.held = "offline";
    const held = uploadStall("w");
    sources.held = undefined;
    const failed = uploadStall("w");
    expect(failed).not.toBe(held);
    expect(failed).toEqual({ failure: { message: "busy" } });
    sources.states = { w: state({ failure: { message: "busy" } }) };
    expect(uploadStall("w")).not.toBe(failed);
  });

  it("answers nothing once the upload moves or stopped, and a new object if it stalls again", () => {
    sources.states = { w: state() };
    sources.held = "offline";
    const first = uploadStall("w");
    sources.held = undefined;
    expect(uploadStall("w")).toBeUndefined();
    sources.held = "offline";
    expect(uploadStall("w")).not.toBe(first);
    sources.states = { w: state({ stopped: true, failure: { message: "gone" } }) };
    expect(uploadStall("w")).toBeUndefined();
  });
});
