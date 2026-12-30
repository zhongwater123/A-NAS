import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { asset } from "../test/handlers/photos";
import { Slideshow } from "./Slideshow";

// jsdom loads no images; here every photo decodes at once.
beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, value: () => Promise.resolve() });
});
afterEach(() => {
  Reflect.deleteProperty(HTMLImageElement.prototype, "decode");
});

const video = (id: string) => asset(id, { name: `${id}.mp4`, mediaType: "video/mp4", video: { duration: 12 } });
const [a, b, c] = ["a", "b", "c"].map((id) => asset(id));
// play shows a slideshow; again renders it anew, as the view below does.
function play(props: Partial<ComponentProps<typeof Slideshow>>) {
  const handlers = { onReveal: vi.fn(), onExit: vi.fn() };
  const show = (more: typeof props) => (
    <Slideshow assets={[a, b, c]} startId="a" more={false} {...handlers} {...props} {...more} />
  );
  const { rerender } = render(show({}));
  return { ...handlers, again: (more: typeof props) => rerender(show(more)) };
}
// The photo shown is the one image named; the one fading out has no name.
const shown = () => screen.queryByRole("img")?.getAttribute("alt");
// One photo's turn: its fade, then the time it stays.
const turn = 4900;
const elapse = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const key = async (name: string) => {
  fireEvent.keyDown(screen.getByRole("dialog", { name: "幻灯片" }), { key: name });
  await elapse(0);
};

it("keeps its pace whatever the view below does, ends after the last photo and plays again", async () => {
  const { again } = play({});
  expect(shown()).toBe("a.jpg");
  expect(screen.getByText(/1 \/ 3/)).toBeVisible();
  // The view renders with new callbacks midway; the clock goes on.
  await elapse(3000);
  again({ assets: [a, b, c], onReveal: vi.fn() });
  await elapse(turn - 3000);
  expect(shown()).toBe("b.jpg");
  await elapse(turn);
  expect(shown()).toBe("c.jpg");
  await elapse(turn);
  expect(screen.getByText("放完了")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /从头再放/ }));
  await elapse(0);
  expect(shown()).toBe("a.jpg");
  expect(screen.queryByText("放完了")).toBeNull();
});

it("pauses, steps by hand and leaves at the photo shown", async () => {
  const { onExit } = play({ startId: "b" });
  await key(" ");
  await elapse(turn * 3);
  expect(shown()).toBe("b.jpg");
  await key("ArrowRight");
  expect(shown()).toBe("c.jpg");
  await key("ArrowLeft");
  await key("ArrowLeft");
  expect(shown()).toBe("a.jpg");
  expect(screen.getByRole("button", { name: "上一张" })).toBeDisabled();
  await key("Escape");
  expect(onExit).toHaveBeenCalledWith("a");
});

it("runs on into the photos the view loads after the last one", async () => {
  const { onReveal, again } = play({ assets: [a, b], startId: "b", total: 3, more: true });
  await elapse(turn);
  // At the end of what is loaded it asks the view for more and waits.
  expect(shown()).toBe("b.jpg");
  expect(onReveal).toHaveBeenLastCalledWith("b");
  expect(screen.getByText("正在载入后面的照片")).toBeVisible();
  again({ assets: [a, b, c], more: false });
  await elapse(0);
  expect(shown()).toBe("c.jpg");
});

it("passes over videos, starting at the photo after one, and leaves where there are only videos", async () => {
  play({ assets: [a, video("v"), b, video("w")], startId: "v", total: 4 });
  expect(shown()).toBe("b.jpg");
  expect(screen.getByText(/2 \/ 2/)).toBeVisible();
  await elapse(turn);
  expect(screen.getByText("放完了")).toBeVisible();
  expect(screen.getByText("共 2 张照片")).toBeVisible();
  expect(play({ assets: [video("x")], startId: "x" }).onExit).toHaveBeenCalledWith("x");
});
