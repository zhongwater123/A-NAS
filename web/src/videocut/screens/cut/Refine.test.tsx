import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../../test/resizeObserver";

import { apiError, http, server } from "../../../test/server";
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
async function openFilm(poll = 60_000) {
  const project = fake.made("film", [input]);
  render(<VideoCutPanel poll={poll} />);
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
    expect(screen.getByRole("status", { name: m.playhead })).toHaveTextContent("00:02.00");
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
    const audio = document.querySelector("audio") as HTMLAudioElement;
    fireEvent.error(audio);
    expect(button(t.startExport)).toBeDisabled();
    fireEvent.canPlay(audio);
    expect(button(t.startExport)).toBeEnabled();
    await userEvent.click(button(t.back));
    expect(screen.getByRole("slider", { name: t.zoom })).toHaveValue("3");
    expect(button(m.shot(2))).toHaveAttribute("aria-pressed", "true");
    expect(button(t.mute)).toHaveAttribute("aria-pressed", "true");
  });
  it("explains a locked short clip on keyboard focus and tap", async () => {
    const project = fake.made("short", [input]);
    Object.assign(fake.timeline(project.id).shots[0], { sourceDuration: 1, from: 0, to: 1, speed: 0.5, fitted: true });
    render(<VideoCutPanel poll={60_000} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: project.name }));
    const rate = await screen.findByRole("button", { name: "0.5×" });
    expect(screen.getByRole("slider", { name: t.start })).toBeDisabled();
    fireEvent.focus(rate);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(t.slowReason);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("tooltip")).toBeNull();
    await user.pointer({ keys: "[TouchA]", target: rate });
    expect(await screen.findByRole("tooltip")).toHaveTextContent(t.slowReason);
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
  it("keeps playback at the chosen shot when reloading audio while the waveform is pending", async () => {
    let release = () => {};
    const pending = new Promise<void>((done) => {
      release = done;
    });
    server.use(
      http.get("/api/v1/videocut/projects/{projectId}/song", async ({ params, response }) => {
        await pending;
        return response(200).json({ ...fake.songStructure(params.projectId), from: 4 });
      }),
    );
    try {
      await openFilm();
      await userEvent.click(button(t.next));
      const audio = document.querySelector("audio") as HTMLAudioElement;
      expect(audio.currentTime).toBe(2);
      release();
      await waitFor(() => expect(audio.currentTime).toBe(6));
      vi.spyOn(audio, "load").mockImplementation(() => {
        audio.currentTime = 0;
      });
      fireEvent.error(audio);
      await userEvent.click(button(m.retry));
      expect(audio.currentTime).toBe(6);
      expect(button(m.shot(2))).toHaveAttribute("aria-pressed", "true");
    } finally {
      release();
    }
  });
  it("downloads the named export once and returns to the selected shot and zoom", async () => {
    localStorage.clear();
    const downloads: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.href);
    });
    await openFilm(50);
    await userEvent.click(button(t.next));
    await userEvent.click(button(t.zoomIn));
    await userEvent.click(button(m.export));
    fireEvent.load(document.querySelector("figure img") as HTMLImageElement);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "我的电影.mp4" } });
    fake.options.advanceOnRead = true;
    await userEvent.click(button(t.startExport));
    await screen.findByText(t.exportDone);
    expect(screen.getByText(/总时长 00:30/)).toBeInTheDocument();
    await waitFor(() => expect(downloads).toHaveLength(1));
    expect(new URL(downloads[0]).searchParams.get("filename")).toBe("我的电影");
    await userEvent.click(button(t.back));
    expect(button(m.shot(2))).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("slider", { name: t.zoom })).toHaveValue("2");
  });
  it("retries a failed render with the latest name, once, in the initiating window", async () => {
    const downloads: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.href);
    });
    const work = await openFilm(50);
    await userEvent.click(button(m.export));
    fireEvent.load(document.querySelector("figure img") as HTMLImageElement);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "第一次" } });
    await userEvent.click(button(t.startExport));
    await screen.findByText(t.exportWait);
    fake.failExport(work.id, "render_failed");
    await screen.findByText(/导出失败/);
    expect(screen.getByRole("textbox")).toHaveValue("第一次");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "第二次" } });
    fake.options.advanceOnRead = true;
    await userEvent.click(button(m.retry));
    await screen.findByText(t.exportDone);
    expect(screen.getByText(/总时长 00:30/)).toBeInTheDocument();
    await waitFor(() => expect(downloads).toHaveLength(1));
    expect(new URL(downloads[0]).searchParams.get("filename")).toBe("第二次");
  });
  it("does not download a render started by another window", async () => {
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const work = await openFilm(50);
    fake.export(work.id, "another");
    await screen.findByText(t.exportWait);
    fake.options.advanceOnRead = true;
    await waitFor(() => expect(screen.queryByText(t.exportWait)).toBeNull());
    expect(download).not.toHaveBeenCalled();
  });
  it("requires the displayed revision and returns to editing on a conflicting export", async () => {
    const work = await openFilm();
    const seen: number[] = [];
    server.use(
      http.post("/api/v1/videocut/projects/{projectId}/export", async ({ request, response }) => {
        const body = await request.json();
        if ("baseRevision" in body) seen.push(Number(body.baseRevision));
        return response(409).json(apiError("timeline_conflict"));
      }),
    );
    await userEvent.click(button(m.export));
    fireEvent.load(document.querySelector("figure img") as HTMLImageElement);
    await userEvent.click(button(t.startExport));
    await screen.findByRole("button", { name: m.export });
    expect(seen).toEqual([fake.timeline(work.id).revision]);
  });
  it("excludes the applied asset, de-duplicates candidates and keeps a trial while searching", async () => {
    server.use(
      http.get("/api/v1/videocut/projects/{projectId}/assets", ({ response }) =>
        response(200).json({
          items: ["new", "other"].map((assetId) => ({
            assetId,
            duration: 17,
            width: 800,
            height: 600,
            analysis: "done" as const,
            proxy: "ready" as const,
            addedAt: new Date().toISOString(),
          })),
        }),
      ),
    );
    const source = { beat: "a/0", from: 0, to: 3, duration: 3, fitted: false, assetId: "new" };
    server.use(
      http.get("/api/v1/videocut/projects/{projectId}/slots/{slot}/candidates", ({ params, response, request }) => {
        expect(new URL(request.url).searchParams.get("distinctAssets")).toBe("true");
        return response(200).json({
          slot: Number(params.slot),
          items: [source, { ...source, beat: "a/1" }, { ...source, beat: "b/1", assetId: "other" }],
        });
      }),
    );
    await openFilm();
    const candidateImage = (index: number) =>
      within(screen.getByLabelText(t.option(index))).getByRole("presentation", { hidden: true });
    await screen.findByLabelText(t.option(1));
    expect(screen.queryByRole("button", { name: t.option(1) })).toBeNull();
    fireEvent.load(candidateImage(1));
    expect(screen.getByText(t.waiting)).toBeInTheDocument();
    fireEvent.load(candidateImage(2));
    await userEvent.click(await screen.findByRole("button", { name: t.option(1) }));
    expect(screen.queryByRole("button", { name: t.option(3) })).toBeNull();
    expect(button(t.apply)).toBeDisabled();
    const preview = () => Array.from(document.querySelectorAll("video")).at(-1) as HTMLVideoElement;
    fireEvent.loadedData(preview());
    expect(button(t.apply)).toBeEnabled();
    expect(screen.getByRole("slider", { name: t.start })).toHaveAttribute("max", "15");
    const firstPreview = preview();
    await userEvent.click(button(t.option(2)));
    expect(firstPreview).toBeInTheDocument();
    expect(button(t.apply)).toBeDisabled();
    fireEvent.error(preview());
    expect(preview()).toBe(firstPreview);
    expect(button(t.option(1))).toHaveAttribute("aria-pressed", "true");
    fireEvent.loadedData(preview());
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
    fireEvent.keyDown(field, { key: "Enter" });
    await screen.findByText(t.noHits);
    fireEvent.keyDown(field, { key: "Escape" });
    expect(button(t.search)).toHaveFocus();
    await screen.findByLabelText(t.option(1));
    fireEvent.load(candidateImage(1));
    expect(button(t.option(1))).toHaveAttribute("aria-pressed", "true");
    expect(button(t.apply)).toBeEnabled();
    await userEvent.click(button(t.option(1)));
    expect(screen.queryByRole("button", { name: t.apply })).toBeNull();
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
    expect(screen.getByText(t.making)).toHaveAttribute("aria-current", "step");
    expect(screen.getAllByRole("progressbar")).toHaveLength(1);
    expect(screen.queryByRole("region", { name: m.shotTrack })).toBeNull();
    await userEvent.click(button(t.works));
    expect(await screen.findByRole("button", { name: project.name })).toBeInTheDocument();
    expect(fake.project(project.id).state).toBe("generating");
  });
  it("submits once when retry is double-clicked after a confirmed failure", async () => {
    const { project } = fake.create("job", [input]);
    fake.generate(project.id, "generate");
    fake.step(project.id);
    fake.fail(project.id, "generate", "too_few_assets");
    const retry = vi.spyOn(fake, "retry");
    render(<VideoCutPanel poll={60_000} />);
    await userEvent.click(await screen.findByRole("button", { name: project.name }));
    expect(await screen.findByText(t.failed)).toBeInTheDocument();
    expect(button(t.prepare)).toBeEnabled();
    const again = button(t.again);
    // Both clicks can arrive before the pending state renders.
    fireEvent.click(again);
    fireEvent.click(again);
    await screen.findByText(t.canLeave);
    expect(retry).toHaveBeenCalledTimes(1);
  });
});
