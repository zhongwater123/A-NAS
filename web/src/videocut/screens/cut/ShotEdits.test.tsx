import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http as anyRequest } from "msw";
import { beforeEach, describe, expect, it, vi } from "vitest";

import "../../../test/resizeObserver";
import { http, server } from "../../../test/server";
import { VenusFake } from "../../mocks/fake";
import { videocutHandlers } from "../../mocks/handlers";
import { messages } from "../../ui/messages";
import { VideoCutPanel } from "../../VideoCutPanel";
import { KEY_SETTLE } from "./InPoint";

// 调整入点 (M7-2) and 删除镜头 (M7-3) in 分镜, on the stand-ins.
let fake: VenusFake;
let workId: string;

beforeEach(() => {
  fake = new VenusFake();
  server.use(...videocutHandlers(fake, http));
  workId = fake.made("k", [
    { name: "a.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
  ]).id;
});

const shotIn = (slot: number) => fake.timeline(workId).shots.find((s) => s.slot === slot);

async function openShot(slot: number) {
  render(<VideoCutPanel poll={30} />);
  await userEvent.click(await screen.findByRole("button", { name: fake.project(workId).name }));
  await userEvent.click(await screen.findByRole("button", { name: messages.shot(slot) }));
  return screen.getByRole("region", { name: messages.thisShot });
}

describe("调整入点 (M7-2)", () => {
  it("shows the whole video and the shot's part of it, and moves the in point", async () => {
    const panel = await openShot(2);
    const inPoint = within(panel).getByRole("region", { name: messages.inPoint });
    expect(within(inPoint).getByText(messages.sourceLength("0:12"))).toBeInTheDocument();
    const slider = within(inPoint).getByRole("slider", { name: messages.inPoint });
    expect(slider).toHaveAttribute("aria-valuemax", "10");
    expect(slider).toHaveAttribute("aria-valuenow", "0");

    slider.focus();
    await userEvent.keyboard("{Shift>}{ArrowRight}{/Shift}");
    await waitFor(() => expect(shotIn(2)).toMatchObject({ from: 1, to: 3, anchor: true }));
    await waitFor(() => expect(slider).toHaveAttribute("aria-valuenow", "1"));
    // The preview plays again from the shot's start (PRD A.3 has no toast for it).
    expect(screen.getByRole("status", { name: messages.playhead })).toHaveTextContent("0:02.0");
    // Read out to the tenth, as the keys step (#925 review).
    await userEvent.keyboard("{ArrowRight}");
    await waitFor(() => expect(shotIn(2)?.from).toBe(1.1));
    expect(slider).toHaveAttribute("aria-valuetext", "0:01.1");
    await userEvent.keyboard("{End}");
    await waitFor(() => expect(shotIn(2)?.from).toBe(10));
    // It can be undone.
    await userEvent.click(screen.getByRole("button", { name: messages.undo }));
    await waitFor(() => expect(shotIn(2)?.from).toBe(1.1));
  });

  // #952 P2-5: each key was an edit, and keys pressed while one was
  // answered were lost: five → moved 0.2 s in two edits.
  it("makes keys pressed one after another one edit, and loses none pressed while it is answered", async () => {
    const posted: unknown[] = [];
    let release = (): void => undefined;
    let hold = false;
    server.use(
      anyRequest.post(
        `${window.location.origin}/api/v1/videocut/projects/:projectId/timeline/edits`,
        async ({ request }) => {
          posted.push(await request.clone().json());
          if (hold) await new Promise<void>((resolve) => (release = resolve));
          return undefined;
        },
      ),
    );
    const panel = await openShot(2);
    const slider = within(panel).getByRole("slider", { name: messages.inPoint });
    slider.focus();
    await userEvent.keyboard("{ArrowRight}".repeat(5));
    expect(slider).toHaveAttribute("aria-valuenow", "0.5");
    await waitFor(() => expect(shotIn(2)?.from).toBe(0.5));
    expect(posted).toHaveLength(1);
    await waitFor(() => expect(slider).toHaveAttribute("tabindex", "0"));

    // Three more while the next edit is answered: none lost.
    hold = true;
    await userEvent.keyboard("{ArrowRight}");
    await waitFor(() => expect(slider).toHaveAttribute("tabindex", "-1"));
    await userEvent.keyboard("{ArrowRight}{ArrowRight}{ArrowRight}");
    expect(slider).toHaveAttribute("aria-valuenow", "0.9");
    hold = false;
    release();
    await waitFor(() => expect(shotIn(2)?.from).toBe(0.9));
    expect(posted).toHaveLength(3);
    await waitFor(() => expect(slider).toHaveAttribute("aria-valuenow", "0.9"));
    // One undo takes back the keys' last edit.
    await waitFor(() => expect(screen.getByRole("button", { name: messages.undo })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: messages.undo }));
    await waitFor(() => expect(shotIn(2)?.from).toBe(0.6));
  });

  it("sends the keys' move to its own shot when another is selected before they rest", async () => {
    const panel = await openShot(2);
    const slider = within(panel).getByRole("slider", { name: messages.inPoint });
    slider.focus();
    // Another shot of the part shown, of another in point.
    const other = fake.timeline(workId).shots.find((s) => s.part === shotIn(2)?.part && s.slot !== 2)?.slot ?? 0;
    expect(other).toBeGreaterThan(0);
    await userEvent.keyboard("{ArrowRight}{ArrowRight}");
    // Before the keys rest, the other shot is selected: its bar shows its own in point.
    await userEvent.click(screen.getByRole("button", { name: messages.shot(other) }));
    const next = within(screen.getByRole("region", { name: messages.thisShot })).getByRole("slider", {
      name: messages.inPoint,
    });
    expect(next).toHaveAttribute("aria-valuenow", String(shotIn(other)?.from));
    // The keys rest KEY_SETTLE after the last, then the edit is answered: more
    // than waitFor's second on a busy machine (it failed so once in eight runs).
    await waitFor(() => expect(shotIn(2)?.from).toBe(0.2), { timeout: 3000 });
    expect(next).toHaveAttribute("aria-valuenow", String(shotIn(other)?.from));
  });

  // #980 review: an edit begun while the keys rest is answered first, and
  // the keys' move is sent after it, on its revision.
  it("sends the keys' move after an edit begun while they rest", async () => {
    let release = (): void => undefined;
    let hold = false;
    server.use(
      anyRequest.post(`${window.location.origin}/api/v1/videocut/projects/:projectId/timeline/undo`, async () => {
        if (hold) await new Promise<void>((resolve) => (release = resolve));
        return undefined;
      }),
    );
    const panel = await openShot(2);
    const slider = within(panel).getByRole("slider", { name: messages.inPoint });
    slider.focus();
    await userEvent.keyboard("{ArrowRight}");
    await waitFor(() => expect(shotIn(2)?.from).toBe(0.1), { timeout: 3000 });
    await waitFor(() => expect(screen.getByRole("button", { name: messages.undo })).toBeEnabled());
    hold = true;
    slider.focus();
    await userEvent.keyboard("{ArrowRight}{ArrowRight}");
    // 撤销 before the keys rest, answered after they would have been sent.
    await userEvent.click(screen.getByRole("button", { name: messages.undo }));
    await new Promise((resolve) => setTimeout(resolve, KEY_SETTLE * 2));
    hold = false;
    release();
    await waitFor(() => expect(shotIn(2)?.from).toBe(0.3), { timeout: 3000 });
    expect(screen.queryByText("作品在别处改过，已刷新")).toBeNull();
  });

  // #980 second review: the keys' move was of the beat in the slot; a 删除
  // that fills the slot with another before it is sent drops it.
  it("drops the keys' move when the slot takes other footage before it is sent", async () => {
    const panel = await openShot(2);
    const slider = within(panel).getByRole("slider", { name: messages.inPoint });
    const first = shotIn(2)?.beat;
    slider.focus();
    await userEvent.keyboard("{ArrowRight}{ArrowRight}");
    await userEvent.click(within(panel).getByRole("button", { name: messages.deleteShot }));
    expect(await screen.findByText(messages.done.remove())).toBeInTheDocument();
    expect(shotIn(2)?.beat).not.toBe(first);
    const filled = shotIn(2)?.from;
    await new Promise((resolve) => setTimeout(resolve, KEY_SETTLE * 3));
    expect(shotIn(2)?.from).toBe(filled);
    await waitFor(() =>
      expect(
        within(screen.getByRole("region", { name: messages.thisShot })).getByRole("slider", { name: messages.inPoint }),
      ).toHaveAttribute("aria-valuenow", String(filled)),
    );
  });

  it("keeps the window where it was let go until the server answers (review round 1)", async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      anyRequest.post(`${window.location.origin}/api/v1/videocut/projects/:projectId/timeline/edits`, async () => {
        await held;
      }),
    );
    const panel = await openShot(2);
    const slider = within(panel).getByRole("slider", { name: messages.inPoint });
    const bar = laidOut(slider);
    slider.focus();
    await userEvent.keyboard("{End}");
    // While the edit is answered, the window stays at the end, not back at 0.
    expect(slider).toHaveAttribute("aria-valuenow", "10");
    // It keeps the focus, greyed once the keys rest and the edit is sent (#925 review).
    await waitFor(() => expect(slider).toHaveAttribute("tabindex", "-1"));
    expect(slider).toHaveFocus();
    // A click on the locked bar neither moves it nor puts it back (#925 review).
    fireEvent.pointerDown(bar, { button: 0, clientX: 30, pointerId: 1 });
    fireEvent.pointerUp(bar, { clientX: 30, pointerId: 1 });
    expect(slider).toHaveAttribute("aria-valuenow", "10");
    release();
    await waitFor(() => expect(shotIn(2)?.from).toBe(10));
    expect(slider).toHaveAttribute("aria-valuenow", "10");
    await waitFor(() => expect(slider).toHaveAttribute("tabindex", "0"));
  });

  // jsdom lays nothing out: the bar is 120 px wide, 10 px a second of the 12 s
  // video. Nor does it capture a pointer: an element holds it from when it
  // asks until it lets it go, as radix asks on a press it takes.
  function laidOut(slider: HTMLElement) {
    const bar = slider.closest<HTMLElement>("[dir]");
    if (!bar) throw new Error("no bar");
    vi.spyOn(bar, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 120, 28));
    for (const element of [bar, slider]) {
      const held = new Set<number>();
      Object.assign(element, {
        setPointerCapture: (id: number) => held.add(id),
        hasPointerCapture: (id: number) => held.has(id),
        releasePointerCapture: (id: number) => held.delete(id),
      });
    }
    return bar;
  }

  it("moves nothing for a press on the window let go without moving, off the hundredths too (#847 D1)", async () => {
    // An in point the server gave, not a whole hundredth of a second.
    const shot = shotIn(2);
    if (shot) Object.assign(shot, { from: 3.237, to: 5.237 });
    const panel = await openShot(2);
    const slider = within(panel).getByRole("slider", { name: messages.inPoint });
    const bar = laidOut(slider);

    // Pressed on the window and let go there: no edit.
    fireEvent.pointerDown(slider, { button: 0, clientX: 40, pointerId: 1 });
    fireEvent.pointerUp(slider, { clientX: 40, pointerId: 1 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fake.timeline(workId).revision).toBe(1);
    expect(shotIn(2)?.from).toBe(3.237);
    expect(slider).toHaveAttribute("aria-valuenow", "3.237");

    // A hand's tremor is not a drag: moved by a pixel, or to where it was
    // pressed, and let go, it edits nothing (#925 review).
    fireEvent.pointerDown(slider, { button: 0, clientX: 50, pointerId: 4 });
    fireEvent.pointerMove(slider, { clientX: 51, pointerId: 4 });
    fireEvent.pointerMove(slider, { clientX: 50, pointerId: 4 });
    fireEvent.pointerUp(slider, { clientX: 50, pointerId: 4 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fake.timeline(workId).revision).toBe(1);
    expect(slider).toHaveAttribute("aria-valuenow", "3.237");

    // Dragged, it follows the pointer: halfway along the bar is halfway along
    // the in points (0 to 10 s).
    fireEvent.pointerDown(slider, { button: 0, clientX: 40, pointerId: 2 });
    fireEvent.pointerMove(slider, { clientX: 60, pointerId: 2 });
    fireEvent.pointerUp(slider, { clientX: 60, pointerId: 2 });
    await waitFor(() => expect(shotIn(2)?.from).toBe(5));
    expect(fake.timeline(workId).revision).toBe(2);

    // A right press on the bar moves nothing (#925 review).
    fireEvent.pointerDown(bar, { button: 2, clientX: 108, pointerId: 5 });
    fireEvent.pointerUp(bar, { button: 2, clientX: 108, pointerId: 5 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fake.timeline(workId).revision).toBe(2);

    // A press on the bar elsewhere moves it there and commits on let-go.
    fireEvent.pointerDown(bar, { button: 0, clientX: 108, pointerId: 3 });
    fireEvent.pointerUp(bar, { clientX: 108, pointerId: 3 });
    await waitFor(() => expect(shotIn(2)?.from).toBe(9));
  });

  it("steps by the keys from an in point off the tenths, and not past the end (#847 D9)", async () => {
    // The server's in point and its latest are not whole tenths of a second.
    const shot = shotIn(2);
    if (shot) Object.assign(shot, { from: 3.237, to: 5.237, sourceDuration: 12.005 });
    const panel = await openShot(2);
    const slider = within(panel).getByRole("slider", { name: messages.inPoint });
    slider.focus();
    await userEvent.keyboard("{ArrowRight}");
    await waitFor(() => expect(shotIn(2)?.from).toBe(3.3));
    await waitFor(() => expect(slider).toHaveAttribute("aria-valuenow", "3.3"));
    await userEvent.keyboard("{Shift>}{ArrowLeft}{/Shift}");
    await waitFor(() => expect(shotIn(2)?.from).toBe(2.3));
    await waitFor(() => expect(slider).toHaveAttribute("aria-valuenow", "2.3"));
    // End lands on the last whole tenth; → from there goes to the very end.
    await userEvent.keyboard("{End}");
    await waitFor(() => expect(shotIn(2)?.from).toBe(10));
    await waitFor(() => expect(slider).toHaveAttribute("aria-valuenow", "10"));
    await userEvent.keyboard("{ArrowRight}");
    await waitFor(() => expect(shotIn(2)?.from).toBe(10.005));
    await waitFor(() => expect(slider).toHaveAttribute("aria-valuenow", "10.005"));
    // At the end, → neither moves it back nor sends an edit.
    const revision = fake.timeline(workId).revision;
    await userEvent.keyboard("{ArrowRight}");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fake.timeline(workId).revision).toBe(revision);
    expect(slider).toHaveAttribute("aria-valuenow", "10.005");
  });

  it("fills the bar and does not move for a video shorter than the slot (the spec's 原片太短)", async () => {
    const shot = shotIn(2);
    if (shot) Object.assign(shot, { sourceDuration: 1.2, speed: 0.6 });
    const panel = await openShot(2);
    expect(within(panel).getByText("源素材只有 1.2 秒，已放慢")).toBeInTheDocument();
    // Nothing to adjust: the window is drawn, but there is no slider to move.
    expect(within(panel).queryByRole("slider", { name: messages.inPoint })).toBeNull();
    expect(fake.timeline(workId).revision).toBe(1);
  });
});

describe("删除镜头 (M7-3)", () => {
  it("fills the slot with the next candidate until none is left (the spec's 删除直到候选用尽)", async () => {
    // The slot has two candidates left: each delete uses one.
    let left = 2;
    server.events.on("request:end", ({ request }) => {
      if (request.method === "POST" && request.url.endsWith("/timeline/edits")) left = Math.max(0, left - 1);
    });
    server.use(
      http.get("/api/v1/videocut/projects/{projectId}/slots/{slot}/candidates", ({ params, response }) =>
        response(200).json({
          slot: Number(params.slot),
          items: fake.candidates(params.projectId, Number(params.slot)).items.slice(0, left),
        }),
      ),
    );
    const length = fake.timeline(workId).duration;
    const panel = await openShot(1);
    const remove = within(panel).getByRole("button", { name: messages.deleteShot });
    expect(within(panel).getByText(messages.deleteNote)).toBeInTheDocument();
    const first = shotIn(1)?.beat;

    await userEvent.click(remove);
    expect(await screen.findByText(messages.done.remove())).toBeInTheDocument();
    expect(shotIn(1)).toMatchObject({ anchor: true });
    expect(shotIn(1)?.beat).not.toBe(first);
    await waitFor(() => expect(remove).toBeEnabled());
    expect(screen.queryByText(messages.noneToFill)).toBeNull();

    await userEvent.click(remove);
    // The delete that took the last candidate says so; 删除 is grey from then on.
    expect(await screen.findByText(messages.noneToFill)).toBeInTheDocument();
    await waitFor(() => expect(remove).toBeDisabled());
    expect(fake.timeline(workId).duration).toBe(length);
  });
});
