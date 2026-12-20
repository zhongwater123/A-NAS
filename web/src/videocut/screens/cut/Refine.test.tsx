import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../../test/resizeObserver";

import { http, server } from "../../../test/server";
import { frameURL } from "../../app/media";
import { VenusFake } from "../../mocks/fake";
import { videocutHandlers } from "../../mocks/handlers";
import { messages as m } from "../../ui/messages";
import { filmText as t } from "../../ui/messages/refine";
import { VideoCutPanel } from "../../VideoCutPanel";
import { zoomOffset } from "./Composition";

let fake: VenusFake;
const input = { name: "snow.mp4", size: 100, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 };
beforeEach(() => {
  fake = new VenusFake({ advanceOnRead: false });
  server.use(...videocutHandlers(fake, http));
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
});
afterEach(() => vi.restoreAllMocks());

const button = (name: string) => screen.getByRole("button", { name });
async function openFilm() {
  const project = fake.made("film", [input]);
  render(<VideoCutPanel poll={60_000} />);
  await userEvent.click(await screen.findByRole("button", { name: project.name }));
  await screen.findByRole("button", { name: m.shot(1) });
  return project;
}

describe("editing one timeline", () => {
  it("keeps the playhead on screen or anchors the viewport centre when changing zoom", () => {
    expect(zoomOffset(600, 0, 0.5, 1, 3)).toBe(600);
    expect(zoomOffset(600, 0, 0.5, 3, 5)).toBe(200);
    expect(zoomOffset(600, 2400, 14 / 15, 5, 3)).toBe(1200);
    expect(zoomOffset(600, 2000, 0.4, 5, 1)).toBe(0);
  });
  it("selects the next shot at a cut and preserves position across zoom and export", async () => {
    const work = await openFilm();
    const first = fake.timeline(work.id).shots[0];
    await userEvent.click(button(t.next));
    expect(button(m.shot(2))).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("status", { name: m.playhead })).toHaveTextContent("0:02.0");
    await userEvent.click(button(t.zoomIn));
    await userEvent.click(button(t.zoomIn));
    await userEvent.click(button(t.mute));
    expect(document.querySelector("audio")?.muted).toBe(true);
    await userEvent.click(button(m.export));
    const cover = document.querySelector("figure img") as HTMLImageElement;
    expect(cover.getAttribute("src")).toBe(frameURL(work.id, first.assetId, first.from));
    expect(button(t.startExport)).toBeDisabled();
    fireEvent.error(cover);
    expect(screen.getByText(t.coverFailed)).toBeInTheDocument();
    await userEvent.click(button(m.retry));
    fireEvent.load(document.querySelector("figure img") as HTMLImageElement);
    expect(button(t.startExport)).toBeEnabled();
    await userEvent.click(button(t.back));
    expect(screen.getByRole("slider", { name: t.zoom })).toHaveValue("3");
    expect(button(m.shot(2))).toHaveAttribute("aria-pressed", "true");
    expect(button(t.mute)).toHaveAttribute("aria-pressed", "true");
  });
  it("waits for apply, discards preview on reset and records one in-point edit", async () => {
    const work = await openFilm();
    const edit = vi.spyOn(fake, "edit");
    const axis = screen.getByRole("slider", { name: t.start });
    fireEvent.change(axis, { target: { value: "1.25" } });
    await userEvent.click(button(m.export));
    expect(await screen.findByText(t.unapplied)).toBeInTheDocument();
    await userEvent.click(button(t.reset));
    expect(edit).not.toHaveBeenCalled();
    fireEvent.change(axis, { target: { value: "1.5" } });
    await userEvent.click(button(t.apply));
    await waitFor(() => expect(fake.timeline(work.id).shots[0].from).toBe(1.5));
    expect(edit).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(button(m.undo)).toBeEnabled());
    await userEvent.click(button(m.undo));
    await waitFor(() => expect(fake.timeline(work.id).shots[0].from).toBe(0));
  });
  it("excludes the applied asset, de-duplicates candidates and keeps a trial while searching", async () => {
    const source = { beat: "a/0", from: 0, to: 3, duration: 3, fitted: false, assetId: "new" };
    server.use(
      http.get("/api/v1/videocut/projects/{projectId}/slots/{slot}/candidates", ({ params, response }) =>
        response(200).json({
          slot: Number(params.slot),
          items: [source, { ...source, beat: "a/1" }, { ...source, beat: "b/1", assetId: "other" }],
        }),
      ),
    );
    await openFilm();
    await userEvent.click(await screen.findByRole("button", { name: t.option(1) }));
    expect(screen.queryByRole("button", { name: t.option(3) })).toBeNull();
    expect(button(t.apply)).toBeEnabled();
    const image = within(button(t.option(2))).getByRole("presentation");
    fireEvent.error(image);
    expect(screen.getByText(t.partial)).toBeInTheDocument();
    await userEvent.click(button(m.retry));
    expect(button(t.option(1))).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(button(t.search));
    const field = screen.getByRole("textbox", { name: t.search });
    expect(field).toHaveFocus();
    fireEvent.compositionStart(field);
    fireEvent.change(field, { target: { value: "日落" } });
    fireEvent.compositionEnd(field);
    fireEvent.keyDown(field, { key: "Escape" });
    expect(button(t.search)).toHaveFocus();
    expect(button(t.apply)).toBeEnabled();
    await userEvent.click(button(t.option(1)));
    expect(button(t.apply)).toBeDisabled();
  });
});

describe("progress", () => {
  it("shows one bar without the timeline, and leaves a background job running", async () => {
    const { project } = fake.create("job", [input]);
    fake.generate(project.id, "generate");
    fake.step(project.id);
    render(<VideoCutPanel poll={60_000} />);
    await userEvent.click(await screen.findByRole("button", { name: project.name }));
    expect(await screen.findByText(t.canLeave)).toBeInTheDocument();
    expect(screen.getAllByRole("progressbar")).toHaveLength(1);
    expect(screen.queryByRole("region", { name: m.shotTrack })).toBeNull();
    await userEvent.click(button(t.works));
    expect(await screen.findByRole("button", { name: project.name })).toBeInTheDocument();
    expect(fake.project(project.id).state).toBe("generating");
  });
  it("provides a retry only on a confirmed failure", async () => {
    const { project } = fake.create("job", [input]);
    fake.generate(project.id, "generate");
    fake.step(project.id);
    fake.fail(project.id, "generate", "too_few_assets");
    const retry = vi.spyOn(fake, "retry");
    render(<VideoCutPanel poll={60_000} />);
    await userEvent.click(await screen.findByRole("button", { name: project.name }));
    expect(await screen.findByText(t.failed)).toBeInTheDocument();
    expect(button(t.prepare)).toBeEnabled();
    await userEvent.click(button(t.again));
    await waitFor(() => expect(retry).toHaveBeenCalledTimes(1));
  });
});
