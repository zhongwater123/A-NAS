import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http as anyRequest } from "msw";
import { beforeEach, describe, expect, it } from "vitest";

import { http, server } from "../../../test/server";
import { VenusFake } from "../../mocks/fake";
import { videocutHandlers } from "../../mocks/handlers";
import { messages } from "../../ui/messages";
import { VideoCutPanel } from "../../VideoCutPanel";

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
    await userEvent.keyboard("{ArrowRight}");
    await waitFor(() => expect(shotIn(2)).toMatchObject({ from: 1, to: 3, anchor: true }));
    await waitFor(() => expect(slider).toHaveAttribute("aria-valuenow", "1"));
    // The preview plays again from the shot's start (PRD A.3 has no toast for it).
    expect(screen.getByRole("status", { name: messages.playhead })).toHaveTextContent("0:02.0");
    await userEvent.keyboard("{End}");
    await waitFor(() => expect(shotIn(2)?.from).toBe(10));
    // It can be undone.
    await userEvent.click(screen.getByRole("button", { name: messages.undo }));
    await waitFor(() => expect(shotIn(2)?.from).toBe(1));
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
    slider.focus();
    await userEvent.keyboard("{End}");
    // While the edit is answered, the window stays at the end, not back at 0.
    expect(slider).toHaveAttribute("aria-valuenow", "10");
    release();
    await waitFor(() => expect(shotIn(2)?.from).toBe(10));
    expect(slider).toHaveAttribute("aria-valuenow", "10");
  });

  it("fills the bar and does not move for a video shorter than the slot (the spec's 原片太短)", async () => {
    const shot = shotIn(2);
    if (shot) Object.assign(shot, { sourceDuration: 1.2, speed: 0.6 });
    const panel = await openShot(2);
    expect(within(panel).getByText("源素材只有 1.2 秒，已放慢")).toBeInTheDocument();
    const slider = within(panel).getByRole("slider", { name: messages.inPoint });
    expect(slider).toHaveAttribute("aria-disabled", "true");
    slider.focus();
    await userEvent.keyboard("{ArrowRight}");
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
