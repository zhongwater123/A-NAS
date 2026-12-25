import { createEvent, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { carriesCandidate, dragCandidate, droppedCandidate, HOVER_TO_TURN, useTurnWhileDragging } from "./drag";

// transfer stands in for a drag's DataTransfer, which jsdom does not have.
function transfer() {
  const data = new Map<string, string>();
  return {
    effectAllowed: "uninitialized" as DataTransfer["effectAllowed"],
    get types() {
      return [...data.keys()];
    },
    setData: (type: string, value: string) => void data.set(type, value),
    getData: (type: string) => data.get(type) ?? "",
  };
}

describe("dragging a candidate onto a shot card (M8-2)", () => {
  it("carries the beat and where the search hit, as the shot track reads them", () => {
    const data = transfer();
    dragCandidate(data, { beat: "a/3", at: 4.5 });
    expect(data.effectAllowed).toBe("copy");
    expect(carriesCandidate(data)).toBe(true);
    expect(droppedCandidate(data)).toEqual({ beat: "a/3", at: 4.5 });

    const plain = transfer();
    dragCandidate(plain, { beat: "b/1" });
    expect(droppedCandidate(plain)).toEqual({ beat: "b/1" });
  });

  it("carries the reply a search result is of, and leaves out one that is not a reply's id (#877 S1)", () => {
    const result = transfer();
    dragCandidate(result, { beat: "c/2", at: 1, reply: "reply:1" });
    expect(droppedCandidate(result)).toEqual({ beat: "c/2", at: 1, reply: "reply:1" });

    for (const text of ['{"beat":"c/2","reply":3}', '{"beat":"c/2","reply":""}', '{"beat":"c/2","from":"search"}']) {
      const data = transfer();
      data.setData("application/x-venus-candidate", text);
      expect(droppedCandidate(data)).toEqual({ beat: "c/2" });
    }
  });

  it("reads nothing from another drag, or from data that is not a candidate", () => {
    const file = transfer();
    file.setData("text/plain", "a.mp4");
    expect(carriesCandidate(file)).toBe(false);
    expect(droppedCandidate(file)).toBeUndefined();

    for (const text of ["{", "null", '"a/3"', '{"beat":3}', '{"beat":"a/3","at":"4"}']) {
      const data = transfer();
      data.setData("application/x-venus-candidate", text);
      expect(droppedCandidate(data)).toBeUndefined();
    }
  });
});

describe("turning to a part while a candidate is held over its block (M8-2)", () => {
  afterEach(() => vi.useRealTimers());

  // Blocks are two part blocks, each with its name in a child, as M6-3's will
  // be: the hook's handlers on real elements, so React bubbles as in the page.
  function Blocks({ turned }: { turned: (part: number) => void }) {
    const over = useTurnWhileDragging();
    return createElement(
      "div",
      null,
      [1, 2].map((part) =>
        createElement(
          "button",
          { key: part, type: "button", "aria-label": `段落 ${part}`, ...over(() => turned(part)) },
          createElement("span", null, `段落 ${part}`),
        ),
      ),
    );
  }

  function blocks() {
    vi.useFakeTimers();
    const turned = vi.fn();
    const view = render(createElement(Blocks, { turned }));
    const [first, second] = screen.getAllByRole("button");
    const data = transfer();
    dragCandidate(data, { beat: "a/3" });
    return { turned, view, first, second, data };
  }

  // The browser's order: dragenter on the element moved onto, then dragleave
  // on the one left, which names the one entered as its relatedTarget.
  const move = (from: Element, to: Element, data: ReturnType<typeof transfer>) => {
    fireEvent.dragEnter(to, { dataTransfer: data });
    const leave = createEvent.dragLeave(from, { dataTransfer: data });
    Object.defineProperty(leave, "relatedTarget", { value: to });
    fireEvent(from, leave);
  };

  it("turns once the candidate has stayed half a second", () => {
    const { turned, first, data } = blocks();
    fireEvent.dragEnter(first, { dataTransfer: data });
    vi.advanceTimersByTime(HOVER_TO_TURN - 1);
    expect(turned).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(turned.mock.calls).toEqual([[1]]);
  });

  it("turns to the next block when the drag moves straight onto it", () => {
    const { turned, first, second, data } = blocks();
    fireEvent.dragEnter(first, { dataTransfer: data });
    vi.advanceTimersByTime(200);
    move(first, second, data);
    vi.advanceTimersByTime(HOVER_TO_TURN);
    expect(turned.mock.calls).toEqual([[2]]);
  });

  it("goes on timing while the drag moves onto the block's name and back", () => {
    const { turned, first, data } = blocks();
    const name = first.querySelector("span") as HTMLElement;
    fireEvent.dragEnter(first, { dataTransfer: data });
    vi.advanceTimersByTime(300);
    move(first, name, data);
    move(name, first, data);
    vi.advanceTimersByTime(HOVER_TO_TURN - 300);
    expect(turned.mock.calls).toEqual([[1]]);
  });

  it("does not turn for a drag that leaves the blocks, drops, carries no candidate, or outlives them", () => {
    for (const end of ["leave", "drop", "unmount"] as const) {
      const { turned, view, first, data } = blocks();
      fireEvent.dragEnter(first, { dataTransfer: data });
      if (end === "leave") move(first, document.body, data);
      if (end === "drop") fireEvent.drop(first, { dataTransfer: data });
      if (end === "unmount") view.unmount();
      vi.advanceTimersByTime(HOVER_TO_TURN);
      expect(turned).not.toHaveBeenCalled();
      if (end !== "unmount") view.unmount();
      vi.useRealTimers();
    }
    const { turned, first } = blocks();
    fireEvent.dragEnter(first, { dataTransfer: transfer() });
    vi.advanceTimersByTime(HOVER_TO_TURN);
    expect(turned).not.toHaveBeenCalled();
  });
});
