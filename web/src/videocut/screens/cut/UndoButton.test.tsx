import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";

import "../../../test/resizeObserver";
import { http, server } from "../../../test/server";
import { VenusFake } from "../../mocks/fake";
import { videocutHandlers } from "../../mocks/handlers";
import { messages } from "../../ui/messages";
import { VideoCutPanel } from "./LegacyPanel";

// 撤销、重做与刷新 (M6-5) on the stand-ins: one step each way, the keys, and
// 刷新 and a conflict leaving nothing to undo or redo.
let fake: VenusFake;
let workId: string;

beforeEach(() => {
  fake = new VenusFake();
  server.use(...videocutHandlers(fake, http));
  workId = fake.made("k", [
    { name: "a.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
  ]).id;
});

const button = (name: string) => screen.getByRole("button", { name });
const candidatesIn = (panel: HTMLElement) => within(panel).getAllByRole("button", { name: /^候选 \d$/ });
const beatIn = (slot: number) => fake.timeline(workId).shots.find((s) => s.slot === slot)?.beat;

// openShot opens the film and selects the shot in slot, in 前奏 or 主歌.
async function openShot(slot: number) {
  render(<VideoCutPanel poll={30} />);
  await userEvent.click(await screen.findByRole("button", { name: fake.project(workId).name }));
  if (slot > 2)
    await userEvent.click(
      await within(await screen.findByRole("region", { name: messages.parts })).findByRole("button", { name: "主歌" }),
    );
  await userEvent.click(await screen.findByRole("button", { name: messages.shot(slot) }));
  const panel = screen.getByRole("region", { name: messages.thisShot });
  await waitFor(() => expect(candidatesIn(panel)).toHaveLength(6));
  return panel;
}

describe("撤销、重做与刷新 (M6-5)", () => {
  it("has three icons in the top bar, named by their tooltips, none there while the film is made", async () => {
    await openShot(1);
    for (const name of [messages.undo, messages.redo, messages.refresh]) {
      expect(button(name)).toHaveAttribute("title", name);
      expect(button(name).closest("header")).not.toBeNull();
    }
    expect(button(messages.undo)).toBeDisabled();
    expect(button(messages.redo)).toBeDisabled();
    expect(button(messages.refresh)).toBeEnabled();
  });

  it("undoes one step only, and redoes the step undone (the spec's 撤销只有一步)", async () => {
    const panel = await openShot(5);
    const before = beatIn(5);
    await userEvent.click(candidatesIn(panel)[0]);
    expect(await screen.findByText(messages.done.replace(5))).toBeInTheDocument();
    const replaced = beatIn(5);
    await waitFor(() => expect(button(messages.undo)).toBeEnabled());
    expect(button(messages.redo)).toBeDisabled();

    await userEvent.keyboard("{Control>}z{/Control}");
    expect(await screen.findByText(messages.undone)).toBeInTheDocument();
    expect(beatIn(5)).toBe(before);
    await waitFor(() => expect(button(messages.redo)).toBeEnabled());
    expect(button(messages.undo)).toBeDisabled();
    // The selection stays, the shot track on the shot's part.
    expect(screen.getByRole("button", { name: messages.shot(5) })).toHaveAttribute("aria-pressed", "true");

    // A second undo has nothing to undo: it says so, and sends nothing.
    await userEvent.keyboard("{Control>}z{/Control}");
    expect(await screen.findByText(messages.nothingToUndo)).toBeInTheDocument();

    await userEvent.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
    expect(await screen.findByText(messages.redone)).toBeInTheDocument();
    expect(beatIn(5)).toBe(replaced);
    await waitFor(() => expect(button(messages.undo)).toBeEnabled());
    expect(button(messages.redo)).toBeDisabled();
    await userEvent.keyboard("{Control>}y{/Control}");
    expect(await screen.findByText(messages.nothingToRedo)).toBeInTheDocument();

    // Undone, then a new edit: the step undone cannot be redone.
    await userEvent.click(button(messages.undo));
    await waitFor(() => expect(button(messages.redo)).toBeEnabled());
    await userEvent.click(candidatesIn(screen.getByRole("region", { name: messages.thisShot }))[1]);
    expect(await screen.findByText(messages.done.replace(5))).toBeInTheDocument();
    await waitFor(() => expect(button(messages.redo)).toBeDisabled());
    expect(button(messages.undo)).toBeEnabled();
  });

  it("refreshes: reads the work again, keeps the selection, and leaves nothing to undo", async () => {
    const reads = countReads();
    const panel = await openShot(3);
    await userEvent.click(candidatesIn(panel)[0]);
    expect(await screen.findByText(messages.done.replace(3))).toBeInTheDocument();
    await waitFor(() => expect(button(messages.undo)).toBeEnabled());
    const before = { ...reads };

    await userEvent.click(button(messages.refresh));
    expect(await screen.findByText(messages.refreshed)).toBeInTheDocument();
    expect(reads.timeline).toBeGreaterThan(before.timeline);
    expect(reads.candidates).toBeGreaterThan(before.candidates);
    expect(reads.project).toBeGreaterThan(before.project);
    // The edit is kept; there is nothing to undo in this opening any more.
    expect(button(messages.undo)).toBeDisabled();
    expect(button(messages.redo)).toBeDisabled();
    expect(fake.timeline(workId).canUndo).toBe(true);
    expect(screen.getByRole("button", { name: messages.shot(3) })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("region", { name: messages.thisShot })).toBeInTheDocument();
  });

  it("leaves nothing to undo once another tab changed the film first", async () => {
    const panel = await openShot(3);
    await userEvent.click(candidatesIn(panel)[0]);
    expect(await screen.findByText(messages.done.replace(3))).toBeInTheDocument();
    await waitFor(() => expect(button(messages.undo)).toBeEnabled());
    // Another tab edits: this page's revision is behind, and its next edit refused.
    act(() => {
      fake.edit(workId, fake.timeline(workId).revision, { kind: "remove", slot: 4 });
    });
    await userEvent.click(candidatesIn(screen.getByRole("region", { name: messages.thisShot }))[1]);
    expect(await screen.findByText("作品在别处改过，已刷新")).toBeInTheDocument();
    await waitFor(() => expect(button(messages.undo)).toBeDisabled());
    // The server could undo the other tab's edit; this opening does not.
    expect(fake.timeline(workId).canUndo).toBe(true);
    await userEvent.keyboard("{Control>}z{/Control}");
    expect(await screen.findByText(messages.nothingToUndo)).toBeInTheDocument();
  });

  it("does not undo another's edit once the timeline is read again at its revision (review round 1)", async () => {
    let online = true;
    Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => online });
    try {
      const panel = await openShot(5);
      await userEvent.click(candidatesIn(panel)[0]);
      expect(await screen.findByText(messages.done.replace(5))).toBeInTheDocument();
      await waitFor(() => expect(button(messages.undo)).toBeEnabled());
      const replaced = beatIn(5);
      // Elsewhere, shot 8 is deleted; this tab is offline meanwhile, and
      // reads the timeline again once back, without an edit of its own.
      act(() => {
        online = false;
        window.dispatchEvent(new Event("offline"));
      });
      act(() => {
        fake.edit(workId, fake.timeline(workId).revision, { kind: "remove", slot: 8 });
      });
      const revision = fake.timeline(workId).revision;
      // Offline longer than the panel's staleTime (2 s): back up, the
      // timeline is read again (TanStack's refetchOnReconnect).
      await act(() => new Promise((resolve) => setTimeout(resolve, 2_100)));
      act(() => {
        online = true;
        window.dispatchEvent(new Event("online"));
      });
      // The server could undo shot 8's delete; this opening's step was shot 5's.
      await waitFor(() => expect(button(messages.undo)).toBeDisabled());
      expect(fake.timeline(workId).canUndo).toBe(true);
      await userEvent.keyboard("{Control>}z{/Control}");
      expect(await screen.findByText(messages.nothingToUndo)).toBeInTheDocument();
      expect(fake.timeline(workId).revision).toBe(revision);
      expect(beatIn(5)).toBe(replaced);
    } finally {
      delete (window.navigator as { onLine?: boolean }).onLine;
      window.dispatchEvent(new Event("online"));
    }
  }, 10_000);

  it("says why on Ctrl+Z where the lock holds it back, as for the sample", async () => {
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: "示例" }));
    await screen.findByRole("button", { name: messages.shot(1) });
    await userEvent.keyboard("{Control>}z{/Control}");
    expect(await screen.findByText(messages.sampleReadOnly)).toBeInTheDocument();
    expect(screen.queryByText(messages.nothingToUndo)).toBeNull();
  });

  it("does nothing while an export runs: all three grey", async () => {
    await openShot(1);
    act(() => {
      fake.options.advanceOnRead = false;
      fake.export(workId, "e");
    });
    expect(await screen.findByRole("progressbar", { name: messages.exportProgress })).toBeInTheDocument();
    for (const name of [messages.undo, messages.redo, messages.refresh]) expect(button(name)).toBeDisabled();
  });

  it("is not in the top bar while the film is made", async () => {
    const { project } = fake.create("m", [
      { name: "b.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
    ]);
    fake.remove(workId);
    fake.options.advanceOnRead = false;
    fake.generate(project.id, "g");
    fake.step(project.id);
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: project.name }));
    expect(await screen.findByRole("region", { name: messages.makingInspector })).toBeInTheDocument();
    for (const name of [messages.undo, messages.redo, messages.refresh]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
  });
});

// countReads counts the project's, its timeline's and its candidates' reads.
function countReads() {
  const reads = { project: 0, timeline: 0, candidates: 0 };
  server.events.on("request:start", ({ request }) => {
    if (request.method !== "GET") return;
    const path = new URL(request.url).pathname;
    if (path.endsWith("/timeline")) reads.timeline++;
    else if (path.endsWith("/candidates")) reads.candidates++;
    else if (path.endsWith(`/projects/${encodeURIComponent(workId)}`)) reads.project++;
  });
  return reads;
}
