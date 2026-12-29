import { fireEvent, render } from "@testing-library/react";
import { createRef } from "react";
import { expect, it, vi } from "vitest";

import { asset } from "../test/handlers/photos";
import { sizedScrollers } from "../test/layout";
import type { Entry } from "./layout";
import { PhotoScroller } from "./PhotoScroller";

sizedScrollers({ width: 400, height: 500 });

function setup() {
  const scrollRef = createRef<HTMLDivElement>();
  const onMarquee = vi.fn();
  const entries: Entry[] = ["first", "last"].map((id) => ({
    kind: "row",
    key: id,
    label: id,
    size: 100,
    boxes: [{ item: asset(id), left: 20, width: 80, height: 96 }],
  }));
  render(
    <PhotoScroller
      entries={entries}
      scrollRef={scrollRef}
      topInset={60}
      inset={0}
      renderTile={({ item }) => <span key={item.id}>{item.name}</span>}
      renderEntry={() => null}
      onMarquee={onMarquee}
    />,
  );
  const element = scrollRef.current!;
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 500));
  const drag = (start: number, end: number, additive = false) => {
    fireEvent.pointerDown(element, { button: 0, pointerId: 1, clientX: 10, clientY: start, shiftKey: additive });
    fireEvent.pointerMove(element, { pointerId: 1, clientX: 110, clientY: end });
    fireEvent.pointerUp(element, { pointerId: 1 });
  };
  return { onMarquee, drag };
}

it("does not select old rows when a marquee stays below the final row", () => {
  const { drag, onMarquee } = setup();
  drag(280, 310);
  expect(onMarquee).toHaveBeenLastCalledWith([], false);
  drag(310, 280, true);
  expect(onMarquee).toHaveBeenLastCalledWith([], true);
});

it("still selects intersected rows across the end padding and top inset", () => {
  const { drag, onMarquee } = setup();
  drag(280, 230);
  expect(onMarquee).toHaveBeenLastCalledWith(["last"], false);
  drag(55, 230, true);
  expect(onMarquee).toHaveBeenLastCalledWith(["first", "last"], true);
});
