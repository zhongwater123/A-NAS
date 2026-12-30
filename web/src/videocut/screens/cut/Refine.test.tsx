import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { frameURL } from "../../app/shell";
import "../../../test/resizeObserver";

import { apiError, http, server } from "../../../test/server";
import { VenusFake } from "../../mocks/fake";
import { videocutHandlers } from "../../mocks/handlers";
import { messages as m } from "../../ui/messages";
import { filmText as t } from "../../ui/messages/refine";
import { VideoCutPanel } from "../../VideoCutPanel";
import { zoomOffset } from "./Composition";
import s from "./refine.module.css";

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
async function openFilm(poll = 60_000, files = [input]) {
  return openProject(fake.made("film", files), poll);
}
async function openProject(project: ReturnType<VenusFake["made"]>, poll = 60_000) {
  render(<VideoCutPanel poll={poll} />);
  await userEvent.click(await screen.findByRole("button", { name: project.name }));
  await screen.findByRole("button", { name: m.shot(1) });
  return project;
}

function mockTrack() {
  const row = button(m.shot(1)).parentElement as HTMLElement;
  const rail = row.parentElement?.parentElement as HTMLElement;
  vi.spyOn(rail, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 180));
  vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 40, 1500, 64));
  for (const [index, node] of [...row.children].entries())
    vi.spyOn(node, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(index * 100 - rail.scrollLeft, 40, 100, 64),
    );
  return rail;
}
function drag(source: HTMLElement, x: number, y = 55, cancel = false) {
  const pointer = { pointerId: 1, isPrimary: true, button: 0 };
  fireEvent.pointerDown(source, { ...pointer, clientX: 5, clientY: 5 });
  // Pressing another button blurs the previously focused child of the window.
  fireEvent.blur(button(t.next));
  fireEvent.pointerMove(window, { ...pointer, clientX: x, clientY: y });
  if (cancel) fireEvent.keyDown(window, { key: "Escape" });
  fireEvent.pointerUp(window, { ...pointer, clientX: x, clientY: y });
  fireEvent.click(source, { detail: 1 });
}

describe("editing one timeline", () => {
  it("restores the server's undo stack on reopening and follows the affected shots", async () => {
    const work = fake.made("reopen", [input]);
    fake.edit(work.id, 1, { kind: "set_in_point", slot: 2, from: 1 });
    fake.edit(work.id, 2, { kind: "set_in_point", slot: 4, from: 2 });
    render(<VideoCutPanel poll={60_000} />);
    await userEvent.click(await screen.findByRole("button", { name: work.name }));
    await screen.findByRole("button", { name: m.shot(1) });
    for (const slot of [4, 2]) {
      await userEvent.click(button(m.undo));
      await waitFor(() => expect(button(m.shot(slot))).toHaveAttribute("aria-pressed", "true"));
      expect(fake.timeline(work.id).shots[slot - 1].from).toBe(0);
    }
    expect(button(m.undo)).toBeDisabled();
    expect(button(m.redo)).toBeEnabled();
  });
  it("follows each insertion through undo and redo and ignores cancelled or unchanged drops", async () => {
    const work = await openFilm();
    const rail = mockTrack();
    const beat = fake.timeline(work.id).shots[0].beat;
    const source = button(m.shot(1));
    const edit = vi.spyOn(fake, "edit");
    drag(source, 130);
    drag(source, 270, 120);
    drag(source, 270, 55, true);
    expect(edit).not.toHaveBeenCalled();
    const selected = async (slot: number) => {
      await waitFor(() => expect(button(m.shot(slot))).toHaveAttribute("aria-pressed", "true"));
      expect(fake.timeline(work.id).shots[slot - 1].beat).toBe(beat);
    };
    drag(source, 270);
    await selected(3);
    drag(button(m.shot(3)), 430);
    await selected(4);
    for (const [action, slot] of [
      [m.undo, 3],
      [m.undo, 1],
      [m.redo, 3],
      [m.redo, 4],
    ] as const) {
      await userEvent.click(button(action));
      await selected(slot);
    }
    expect(fake.timeline(work.id).revision).toBe(7);
    await userEvent.click(button(t.zoomIn));
    Object.defineProperties(rail, { clientWidth: { value: 600 }, scrollWidth: { value: 1200 } });
    fireEvent.wheel(rail, { shiftKey: true, deltaY: 75 });
    expect(rail.scrollLeft).toBe(75);
  });
  it("drops an adjusted candidate into another shot and undoes it in one step", async () => {
    const work = await openFilm(60_000, [input, { ...input, name: "lake.mp4" }]);
    mockTrack();
    const [, other, original] = fake.timeline(work.id).shots;
    const option = await screen.findByLabelText(t.option(1));
    fireEvent.load(within(option).getByRole("presentation", { hidden: true }));
    await userEvent.click(await screen.findByRole("button", { name: t.option(1) }));
    const videos = document.querySelectorAll("video");
    fireEvent.loadedData(videos[videos.length - 1]);
    fireEvent.change(screen.getByRole("slider", { name: t.start }), { target: { value: "2.5" } });
    drag(button(t.option(1)), 250);
    await waitFor(() => expect(button(m.shot(3))).toHaveAttribute("aria-pressed", "true"));
    expect(fake.timeline(work.id).shots[2]).toMatchObject({
      assetId: other.assetId,
      from: 2.5,
      start: original.start,
      end: original.end,
    });
    expect(fake.timeline(work.id).revision).toBe(2);
    await userEvent.click(button(m.undo));
    await waitFor(() => expect(fake.timeline(work.id).shots[2]).toEqual(original));
  });
  it("keeps the query after dropping a search result onto the selected shot and discards it when changing shots", async () => {
    const work = await openFilm(60_000, [input, { ...input, name: "lake.mp4" }]);
    const edit = vi.spyOn(fake, "edit");
    mockTrack();
    const { shots } = fake.timeline(work.id);
    const field = screen.getByRole("textbox", { name: t.search });
    fireEvent.change(field, { target: { value: "lake" } });
    fireEvent.keyDown(field, { key: "Enter" });
    const load = async () => {
      const option = await screen.findByLabelText(t.option(1));
      fireEvent.load(within(option).getByRole("presentation", { hidden: true }));
      return screen.findByRole("button", { name: t.option(1) });
    };
    const first = await load();
    drag(first, 150);
    expect(edit).not.toHaveBeenCalled();
    drag(first, 50);
    await waitFor(() => expect(fake.timeline(work.id).shots[0].assetId).toEqual(shots[1].assetId));
    expect(edit.mock.calls[0][2]).toMatchObject({ kind: "replace", slot: 1, at: expect.any(Number) });
    await waitFor(() => expect(button(m.undo)).toBeEnabled());
    expect(field).toHaveValue("lake");
    drag(await load(), 350);
    await waitFor(() => expect(button(m.shot(4))).toHaveAttribute("aria-pressed", "true"));
    expect(fake.timeline(work.id).shots[3].assetId).toEqual(shots[0].assetId);
    expect(screen.getByRole("textbox", { name: t.search })).toHaveValue("");
  });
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
    expect(screen.queryByRole("button", { name: t.startExport })).toBeNull();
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
  it("reads the film again after a conflicting export, and leaves this opening nothing to undo", async () => {
    const work = await openFilm();
    // Another window moved the film on; the export names the revision shown here.
    fake.edit(work.id, 1, { kind: "set_in_point", slot: 1, from: 1.25 });
    server.use(
      http.post("/api/v1/videocut/projects/{projectId}/export", ({ response }) =>
        response(409).json(apiError("timeline_conflict")),
      ),
    );
    expect(screen.getByRole("slider", { name: t.start })).toHaveValue("0");
    await userEvent.click(button(m.export));
    fireEvent.load(document.querySelector("figure img") as HTMLImageElement);
    await userEvent.click(button(t.startExport));
    await screen.findByRole("button", { name: m.export });
    expect(screen.queryByRole("button", { name: t.startExport })).toBeNull();
    await waitFor(() => expect(screen.getByRole("slider", { name: t.start })).toHaveValue("1.25"));
    expect(fake.timeline(work.id).canUndo).toBe(true);
    expect(button(m.undo)).toBeDisabled();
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
    const field = screen.getByRole("textbox", { name: t.search });
    fireEvent.compositionStart(field);
    fireEvent.change(field, { target: { value: "日落" } });
    fireEvent.compositionEnd(field);
    fireEvent.keyDown(field, { key: "Enter" });
    await screen.findByText(t.noHits);
    fireEvent.keyDown(field, { key: "Escape" });
    expect(field).toHaveValue("");
    await screen.findByLabelText(t.option(1));
    fireEvent.load(candidateImage(1));
    expect(button(t.option(1))).toHaveAttribute("aria-pressed", "true");
    expect(button(t.apply)).toBeEnabled();
    await userEvent.click(button(t.option(1)));
    expect(screen.queryByRole("button", { name: t.apply })).toBeNull();
  });
});

// The panel stays with the shot chosen while the film plays (docs/specs/venus-cut.md).
describe("the chosen shot and the shot playing", () => {
  const clips = [input, { ...input, name: "lake.mp4" }, { ...input, name: "sea.mp4" }];
  const audio = () => document.querySelector("audio") as HTMLAudioElement;
  const field = () => screen.getByRole("textbox", { name: t.search });
  const pressed = (slot: number) => expect(button(m.shot(slot))).toHaveAttribute("aria-pressed", "true");
  const panel = (slot: number) =>
    expect(
      within(screen.getByRole("complementary", { name: t.adjust })).getByText(`${m.shots} 0${slot}`),
    ).toBeVisible();
  // The song is the film's clock: it plays on to seconds into the film.
  const playTo = (seconds: number) => {
    audio().currentTime = seconds;
    fireEvent.timeUpdate(audio());
  };
  const thumbnail = async (index: number) => {
    const option = await screen.findByLabelText(t.option(index));
    fireEvent.load(within(option).getByRole("presentation", { hidden: true }));
    return screen.findByRole("button", { name: t.option(index) });
  };
  const loadAll = async () => {
    await screen.findByLabelText(t.option(1));
    for (const option of screen.getAllByLabelText(/^候选片段 \d$/))
      fireEvent.load(within(option).getByRole("presentation", { hidden: true }));
  };
  const loading = () => screen.queryByText(t.loading) ?? screen.queryByText(t.waiting);
  const spyCandidates = () => vi.spyOn(fake, "candidates");

  it("keeps the panel, its candidates and what is typed while the film plays past cuts", async () => {
    const asked = spyCandidates();
    const work = await openFilm(60_000, clips);
    const { shots } = fake.timeline(work.id);
    await loadAll();
    const option = button(t.option(1));
    asked.mockClear();
    await userEvent.click(button(m.play));
    playTo(shots[1].start + 0.1);
    playTo(shots[2].start + 0.1);
    await waitFor(() => expect(button(m.shot(3))).toHaveAttribute("aria-current", "true"));
    pressed(1);
    panel(1);
    expect(button(t.option(1))).toBe(option);
    expect(asked).not.toHaveBeenCalled();
    await userEvent.type(field(), "zzz");
    playTo(shots[3].start + 0.1);
    await waitFor(() => expect(button(m.shot(4))).toHaveAttribute("aria-current", "true"));
    expect(field()).toHaveValue("zzz");
    await userEvent.click(button(m.pause));
    pressed(4);
    panel(4);
    expect(field()).toHaveValue("");
  });
  it("keeps an unapplied trial through playback, showing the film meanwhile", async () => {
    const work = await openFilm(60_000, clips);
    const { shots } = fake.timeline(work.id);
    await userEvent.click(await thumbnail(1));
    const preview = Array.from(document.querySelectorAll("video")).at(-1) as HTMLVideoElement;
    fireEvent.loadedData(preview);
    expect(preview).toHaveAttribute("data-front", "true");
    expect(button(t.apply)).toBeEnabled();
    // The play button plays the trial; a media key plays the film.
    // jsdom's never plays: it says it does, as a song started so would.
    const paused = vi.spyOn(audio(), "paused", "get").mockReturnValue(false);
    fireEvent.play(audio());
    paused.mockRestore();
    playTo(shots[1].start + 0.1);
    await waitFor(() => expect(button(m.shot(2))).toHaveAttribute("aria-current", "true"));
    expect(preview).toBeInTheDocument();
    expect(preview).toHaveAttribute("data-front", "false");
    expect(button(t.apply)).toBeEnabled();
    expect(button(t.option(1))).toHaveAttribute("aria-pressed", "true");
    // Exporting asks to settle the trial first, on the shot it is for.
    await userEvent.click(button(m.export));
    expect(await screen.findByText(t.unapplied)).toBeInTheDocument();
    pressed(1);
    fireEvent.loadedData(preview); // jsdom decodes nothing: it waits for the picture again
    expect(button(t.apply)).toBeEnabled();
    expect(preview).toHaveAttribute("data-front", "true");
  });
  it("tries a candidate on the chosen shot while another plays", async () => {
    const work = await openFilm(60_000, clips);
    const { shots } = fake.timeline(work.id);
    const option = await thumbnail(1);
    await userEvent.click(button(m.play));
    playTo(shots[2].start + 0.1);
    await waitFor(() => expect(button(m.shot(3))).toHaveAttribute("aria-current", "true"));
    await userEvent.click(option);
    pressed(1);
    expect(option).toHaveAttribute("aria-pressed", "true");
    expect(audio().currentTime).toBe(shots[0].start);
    fireEvent.loadedData(Array.from(document.querySelectorAll("video")).at(-1) as HTMLVideoElement);
    await userEvent.click(button(t.apply));
    await waitFor(() => expect(fake.timeline(work.id).revision).toBe(2));
    expect(fake.timeline(work.id).shots[0].assetId).not.toBe(shots[0].assetId);
    expect(fake.timeline(work.id).shots[2]).toEqual(shots[2]);
  });
  it("drags a candidate, or a shot, while another shot plays", async () => {
    const work = await openFilm(60_000, clips);
    mockTrack();
    const { shots } = fake.timeline(work.id);
    const option = await thumbnail(1);
    await userEvent.click(button(m.play));
    playTo(shots[2].start + 0.1);
    await waitFor(() => expect(button(m.shot(3))).toHaveAttribute("aria-current", "true"));
    drag(option, 350);
    await waitFor(() => expect(fake.timeline(work.id).revision).toBe(2));
    expect(fake.timeline(work.id).shots[3].beat).not.toBe(shots[3].beat);
    await waitFor(() => pressed(4));
    await waitFor(() => expect(button(m.undo)).toBeEnabled());
    await userEvent.click(button(m.play));
    playTo(shots[5].start + 0.1);
    await waitFor(() => expect(button(m.shot(6))).toHaveAttribute("aria-current", "true"));
    drag(button(m.shot(1)), 270);
    await waitFor(() => expect(fake.timeline(work.id).shots[2].beat).toBe(shots[0].beat));
    await waitFor(() => pressed(3));
  });
  it("turns to a shot clicked, or stepped to, while the film plays", async () => {
    const work = await openFilm(60_000, clips);
    const { shots } = fake.timeline(work.id);
    await userEvent.click(button(m.play));
    playTo(shots[3].start + 0.1);
    await waitFor(() => expect(button(m.shot(4))).toHaveAttribute("aria-current", "true"));
    await userEvent.click(button(m.shot(2)));
    pressed(2);
    panel(2);
    await userEvent.click(button(m.play));
    playTo(shots[3].start + 0.1);
    await waitFor(() => expect(button(m.shot(4))).toHaveAttribute("aria-current", "true"));
    pressed(2);
    // The step is from the shot on screen.
    await userEvent.click(button(t.next));
    pressed(5);
    panel(5);
  });
  it("turns to the shot under the playhead once it is let go", async () => {
    await openFilm(60_000, clips);
    const strip = button(m.shot(1)).parentElement?.parentElement as HTMLElement;
    vi.spyOn(strip, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1500, 180));
    const ruler = strip.firstElementChild as HTMLElement;
    fireEvent.pointerDown(ruler, { button: 0, pointerId: 1, clientX: 150 });
    expect(button(m.shot(2))).toHaveAttribute("aria-current", "true");
    pressed(1);
    fireEvent.pointerUp(ruler, { pointerId: 1 });
    pressed(2);
    panel(2);
  });
  it("follows an undo made while another shot plays", async () => {
    const work = await openFilm(60_000, clips);
    const { shots } = fake.timeline(work.id);
    await userEvent.click(button(t.next));
    fireEvent.change(screen.getByRole("slider", { name: t.start }), { target: { value: "1.5" } });
    await userEvent.click(button(t.apply));
    await waitFor(() => expect(button(m.undo)).toBeEnabled());
    await userEvent.click(button(t.prev));
    await userEvent.click(button(m.play));
    playTo(shots[4].start + 0.1);
    await waitFor(() => expect(button(m.shot(5))).toHaveAttribute("aria-current", "true"));
    pressed(1);
    await userEvent.click(button(m.undo));
    await waitFor(() => pressed(2));
    expect(fake.timeline(work.id).shots[1].from).toBe(0);
  });
  it("shows a shot's candidates again without loading, and reads them again after an edit", async () => {
    const work = await openFilm(60_000, clips);
    await loadAll();
    const shown = screen.getAllByRole("button", { name: /^候选片段 \d$/ }).length;
    await userEvent.click(button(t.next));
    await loadAll();
    await userEvent.click(button(t.prev));
    expect(loading()).toBeNull();
    expect(screen.getAllByRole("button", { name: /^候选片段 \d$/ })).toHaveLength(shown);
    const asked = spyCandidates();
    await userEvent.click(button(t.option(1)));
    fireEvent.loadedData(Array.from(document.querySelectorAll("video")).at(-1) as HTMLVideoElement);
    await userEvent.click(button(t.apply));
    await waitFor(() => expect(fake.timeline(work.id).revision).toBe(2));
    await waitFor(() => expect(asked).toHaveBeenCalledWith(work.id, 1, true, undefined));
    asked.mockClear();
    await userEvent.click(button(t.next));
    await waitFor(() => expect(asked).toHaveBeenCalledWith(work.id, 2, true, undefined));
  });
  it("reads a shot's candidates again once its in point is moved: they are like what it plays now", async () => {
    const work = await openFilm(60_000, clips);
    await loadAll();
    const asked = spyCandidates();
    fireEvent.change(screen.getByRole("slider", { name: t.start }), { target: { value: "1.5" } });
    await userEvent.click(button(t.apply));
    await waitFor(() => expect(fake.timeline(work.id).shots[0].from).toBe(1.5));
    await waitFor(() => expect(asked).toHaveBeenCalledWith(work.id, 1, true, undefined));
  });
  it("changes only the pictures when another shot is chosen", async () => {
    await openFilm(60_000, clips);
    await loadAll();
    const panel = screen.getByRole("complementary", { name: t.adjust });
    const axis = () => screen.getByRole("slider", { name: t.start });
    const frames = () => [...(axis().parentElement?.querySelectorAll("img") ?? [])];
    // The places the candidates take: a picture's, or a blank one until it comes.
    const places = () =>
      [...(panel.querySelector("[data-count]")?.children ?? [])].filter((node) => !node.matches("[hidden]"));
    const before = [field(), axis(), ...frames()];
    fireEvent.change(field(), { target: { value: "lake" } });
    fireEvent.change(field(), { target: { value: "" } });
    const count = places().length;
    fireEvent.click(button(t.next));
    expect(within(panel).getByText(`${m.shots} 02`)).toBeVisible();
    expect([field(), axis(), ...frames()]).toEqual(before);
    for (const [i, node] of [field(), axis(), ...frames()].entries()) expect(node).toBe(before[i]);
    expect(panel.querySelector("[aria-busy=true]")).not.toBeNull();
    expect(places().length).toBeGreaterThanOrEqual(count);
    // Each picture comes into its own place; none moves.
    await screen.findByLabelText(t.option(1));
    expect(places()).toHaveLength(count);
    fireEvent.load(within(screen.getByLabelText(t.option(1))).getByRole("presentation", { hidden: true }));
    expect(places()).toHaveLength(count);
    expect(panel.querySelector("[data-count]")).toHaveAttribute("data-count", String(count));
  });
  it("shows the search box at once, and clearing it goes back to the recommended", async () => {
    await openFilm(60_000, clips);
    expect(field()).toBeVisible();
    expect(field()).not.toHaveFocus();
    expect(screen.queryByRole("button", { name: t.clear })).toBeNull();
    await loadAll();
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    play.mockClear();
    await userEvent.type(field(), "没有 这个{Enter}");
    expect(play).not.toHaveBeenCalled();
    expect(await screen.findByText(t.noHits)).toBeInTheDocument();
    await userEvent.click(button(t.clear));
    expect(field()).toHaveValue("");
    expect(field()).toHaveFocus();
    expect(screen.queryByRole("button", { name: t.clear })).toBeNull();
    expect(button(t.option(1))).toBeVisible();
    await userEvent.type(field(), "没有{Enter}");
    await screen.findByText(t.noHits);
    await userEvent.keyboard("{Escape}");
    expect(field()).toHaveValue("");
    expect(button(t.option(1))).toBeVisible();
  });
});

// 候选片段有三种看法，最后一次操作说了算 (docs/specs/venus-candidate-tags.md).
describe("the tags above the candidates", () => {
  // Twenty videos, of which the film's fifteen shots use the first fifteen.
  const clips = Array.from({ length: 20 }, (_, i) => ({ ...input, name: `clip${i}.mp4` }));
  let videos: string[];
  const field = () => screen.getByRole("textbox", { name: t.search });
  const row = () => screen.getByRole("group", { name: t.tags });
  const names = () =>
    within(row())
      .getAllByRole("button")
      .map((node) => node.textContent);
  const tag = (name: string) => within(row()).getByRole("button", { name });
  const on = (name: string) => expect(tag(name)).toHaveAttribute("aria-pressed", "true");
  const noneOn = () => expect(within(row()).queryByRole("button", { pressed: true })).toBeNull();
  // The videos offered, by the pictures asked for, once they have come.
  const offered = async () => {
    await waitFor(() => expect(document.querySelector("[data-scrolls] [aria-busy=true]")).toBeNull());
    const options = screen.queryAllByLabelText(/^候选片段 \d+$/);
    for (const option of options) fireEvent.load(within(option).getByRole("presentation", { hidden: true }));
    return options.map((option) => {
      const src = within(option).getByRole("presentation", { hidden: true }).getAttribute("src") ?? "";
      return videos.findIndex((id) => src.includes(`/${encodeURIComponent(id)}/`));
    });
  };
  const open = async () => {
    const work = await openFilm(60_000, clips);
    return work;
  };
  beforeEach(() => {
    const made = VenusFake.prototype.made;
    vi.spyOn(VenusFake.prototype, "made").mockImplementation(function (this: VenusFake, ...given) {
      const project = made.apply(this, given);
      videos = this.assetsOf(project.id).map(({ assetId }) => assetId);
      const of = (...at: number[]) => at.map((i) => videos[i]);
      this.tagged = {
        精选: of(16, 17, 18, 1, 2),
        人物: of(15, 16, 17, 18, 19, 1, 2, 3),
        湖: of(15, 16, 17, 0, 1, 2),
        美食: of(17, 18, 19, 0, 5),
        公路: of(15, 16, 17, 18),
        船: of(15, 18, 19),
      };
      return project;
    });
  });

  it("shows a tag's pictures, all of them, and goes back to the shot's with another click", async () => {
    await open();
    expect(await screen.findByRole("group", { name: t.tags })).toBeVisible();
    expect(names()).toEqual(["精选", "人物", "湖", "美食", "公路", t.more]);
    expect(screen.getByText(t.likeShot)).toBeVisible();
    const first = await offered();
    expect(first).toHaveLength(6);
    await userEvent.click(tag("人物"));
    on("人物");
    expect(screen.getByText(t.ofTag("人物"))).toBeVisible();
    expect(await offered()).toEqual([15, 16, 17, 18, 19, 1, 2, 3]);
    // The film uses the last three of them.
    expect(screen.getAllByText(m.footageUsed)).toHaveLength(3);
    expect(button(t.option(5))).not.toHaveAccessibleDescription();
    expect(button(t.option(6))).toHaveAttribute("aria-description", m.footageUsed);
    // Not the shot's own video, which has the tag too.
    await userEvent.click(tag("美食"));
    on("美食");
    expect(await offered()).toEqual([17, 18, 19, 5]);
    await userEvent.click(tag("美食"));
    noneOn();
    expect(screen.getByText(t.likeShot)).toBeVisible();
    expect(await offered()).toEqual(first);
  });
  it("lets the last thing done say what is shown", async () => {
    await open();
    await screen.findByRole("group", { name: t.tags });
    await userEvent.click(tag("湖"));
    // Another shot: the tag goes, and nothing else of the row changes.
    const before = [...row().children];
    await userEvent.click(button(m.shot(5)));
    noneOn();
    expect(screen.getByText(t.likeShot)).toBeVisible();
    expect([...row().children]).toEqual(before);
    for (const [i, node] of before.entries()) expect(row().children[i]).toBe(node);
    // A search: the tag goes.
    await userEvent.click(tag("湖"));
    await userEvent.type(field(), "直升机{Enter}");
    noneOn();
    expect(await screen.findByText(t.likeText("直升机"))).toBeVisible();
    expect((await offered()).length).toBeLessThanOrEqual(6);
    // A tag: the search goes.
    await userEvent.click(tag("湖"));
    expect(field()).toHaveValue("");
    on("湖");
    expect(await offered()).toEqual([15, 16, 17, 0, 1, 2]);
  });
  it("gives a tag's pictures for a word that names it, and keeps the word", async () => {
    await open();
    await screen.findByRole("group", { name: t.tags });
    await userEvent.type(field(), " 食物 {Enter}");
    await screen.findByText(t.ofTag("美食"));
    on("美食");
    expect(field()).toHaveValue(" 食物 ");
    expect(await offered()).toEqual([17, 18, 19, 5]);
    // More than a search's six; one of those behind 更多 shows with the rest.
    await userEvent.clear(field());
    noneOn();
    await userEvent.type(field(), "人像{Enter}");
    await screen.findByText(t.ofTag("人物"));
    expect(await offered()).toHaveLength(8);
    expect(within(row()).queryByRole("button", { name: "船" })).toBeNull();
    await userEvent.clear(field());
    await userEvent.type(field(), "船只{Enter}");
    await waitFor(() => on("船"));
    expect(names()).toEqual(["精选", "人物", "湖", "美食", "公路", "船", t.less]);
    await userEvent.click(within(row()).getByRole("button", { name: t.less }));
    expect(names()).toEqual(["精选", "人物", "湖", "美食", "公路", t.more]);
    await userEvent.click(within(row()).getByRole("button", { name: t.more }));
    // A click on it goes back to the shot, the word with it.
    await userEvent.click(tag("船"));
    noneOn();
    expect(field()).toHaveValue("");
    // Longer texts are searched for as they are.
    await userEvent.type(field(), "吃的虾{Enter}");
    expect(await screen.findByText(t.likeText("吃的虾"))).toBeVisible();
    noneOn();
  });
  it("stays with the tag once one of its pictures is applied, and leaves it on an undo", async () => {
    const work = await open();
    await screen.findByRole("group", { name: t.tags });
    await userEvent.click(tag("美食"));
    expect(await offered()).toEqual([17, 18, 19, 5]);
    await userEvent.click(button(t.option(1)));
    fireEvent.loadedData(Array.from(document.querySelectorAll("video")).at(-1) as HTMLVideoElement);
    const edit = vi.spyOn(fake, "edit");
    await userEvent.click(button(t.apply));
    await waitFor(() => expect(fake.timeline(work.id).shots[0].assetId).toBe(videos[17]));
    expect(edit.mock.calls[0][2]).toMatchObject({ kind: "replace", slot: 1, from: 1, at: expect.any(Number) });
    on("美食");
    // The video put in is the shot's own now; the one taken out is offered.
    await waitFor(async () => expect(await offered()).toEqual([18, 19, 0, 5]));
    await waitFor(() => expect(button(m.undo)).toBeEnabled());
    await userEvent.click(button(m.undo));
    await waitFor(() => noneOn());
    expect(screen.getByText(t.likeShot)).toBeVisible();
  });
  it("adds the tags once they are made, and changes none after", async () => {
    fake.tagging = true;
    const asked = vi.spyOn(fake, "tags");
    await open();
    await screen.findByRole("group", { name: t.tags });
    expect(names()).toEqual(["精选"]);
    await userEvent.click(tag("精选"));
    await offered();
    fake.tagging = false;
    await waitFor(() => expect(names()).toHaveLength(6), { timeout: 4000 });
    on("精选");
    const before = names();
    asked.mockClear();
    fake.tagged = { 精选: [], 船: fake.tagged.船 };
    await userEvent.click(button(m.shot(3)));
    await offered();
    expect(names()).toEqual(before);
    expect(asked).not.toHaveBeenCalled();
  });
  it("says a word's search is a search where it did not give the tag", async () => {
    fake.tagging = true;
    await open();
    await screen.findByRole("group", { name: t.tags });
    // The server gave up waiting for the tags and searched for the word.
    await userEvent.type(field(), "食物{Enter}");
    expect(await screen.findByText(t.likeText("食物"))).toBeVisible();
    expect((await offered()).length).toBeLessThanOrEqual(6);
    fake.tagging = false;
    await waitFor(() => expect(names()).toHaveLength(6), { timeout: 4000 });
    // What is shown is still that search: a click on the tag shows the tag.
    noneOn();
    await userEvent.click(tag("美食"));
    on("美食");
    expect(await offered()).toEqual([17, 18, 19, 5]);
  });
  it("shows the tag searched for among the rest though the tags come after it", async () => {
    server.use(
      http.get("/api/v1/videocut/projects/{projectId}/tags", ({ params, response }) =>
        response(200).json({ ...fake.tags(params.projectId), ...(late ? { pending: true, items: [] } : {}) }),
      ),
    );
    let late = true;
    await open();
    await userEvent.type(field(), "船只{Enter}");
    await screen.findByText(t.ofTag("船"));
    await offered();
    late = false;
    await screen.findByRole("group", { name: t.tags }, { timeout: 4000 });
    expect(names()).toContain("船");
    on("船");
  });
  // On a phone the panel is as tall as its content, and the page scrolls.
  it.each(["panel", "page"])(
    "loads a long tag's pictures as the %s is scrolled to them, each in its own place",
    async (what) => {
      let near = () => undefined as void;
      let root: unknown;
      vi.stubGlobal(
        "IntersectionObserver",
        class {
          constructor(call: IntersectionObserverCallback, options?: IntersectionObserverInit) {
            root = options?.root;
            near = () => call([{ isIntersecting: true } as IntersectionObserverEntry], this as never);
          }
          observe() {}
          disconnect() {}
        },
      );
      try {
        const work = fake.made(
          "film",
          Array.from({ length: 45 }, (_, i) => ({ ...input, name: `clip${i}.mp4` })),
        );
        fake.tagged = { ...fake.tagged, 人物: videos };
        await openProject(work);
        await screen.findByRole("group", { name: t.tags });
        const panel = document.querySelector<HTMLElement>("[data-scrolls]");
        if (!panel) throw new Error("no panel");
        const scroller = what === "panel" ? panel : panel.closest<HTMLElement>(`.${s.film}`);
        if (!scroller) throw new Error("no page");
        vi.spyOn(scroller, "clientHeight", "get").mockReturnValue(600);
        vi.spyOn(scroller, "scrollHeight", "get").mockReturnValue(3000);
        await userEvent.click(tag("人物"));
        await screen.findByLabelText(t.option(1));
        const list = panel.querySelector("[data-count]") as HTMLElement;
        const asked = () => list.querySelectorAll("img").length;
        // All but the shot's own video have a place from the start.
        const places = () => [...list.children].filter((node) => !node.matches("[hidden]")).length;
        expect([asked(), places()]).toEqual([18, 44]);
        expect(root).toBe(scroller);
        act(near);
        expect([asked(), places()]).toEqual([36, 44]);
        act(near);
        expect([asked(), places()]).toEqual([44, 44]);
        fireEvent.load(list.querySelectorAll("img")[40]);
        expect(places()).toBe(44);
        expect(list).toHaveAttribute("data-count", "44");
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );
  it("leaves the tags where they are for a shorter list, and starts another tag's at its top", async () => {
    await open();
    await screen.findByRole("group", { name: t.tags });
    const choosing = row().parentElement as HTMLElement;
    const results = choosing.nextElementSibling as HTMLElement;
    const panel = choosing.parentElement as HTMLElement;
    vi.spyOn(panel, "clientHeight", "get").mockReturnValue(600);
    vi.spyOn(panel, "offsetTop", "get").mockReturnValue(40);
    vi.spyOn(choosing, "offsetHeight", "get").mockReturnValue(100);
    vi.spyOn(results, "offsetTop", "get").mockReturnValue(500);
    await userEvent.click(tag("人物"));
    await offered();
    panel.scrollTop = 700;
    fireEvent.scroll(panel);
    // Room for the panel to stay scrolled so, whatever comes.
    expect(results).toHaveStyle({ minHeight: "500px" });
    await userEvent.click(button(m.shot(5)));
    await offered();
    expect(results).toHaveStyle({ minHeight: "500px" });
    expect(panel.scrollTop).toBe(700);
    // The list is at 500 in a panel at 40, under 100 of search and tags.
    await userEvent.click(tag("湖"));
    expect(panel.scrollTop).toBe(360);
    panel.scrollTop = 0;
    fireEvent.scroll(panel);
    expect(results.style.minHeight).toBe("");
    await userEvent.click(tag("美食"));
    expect(panel.scrollTop).toBe(0);
  });
  it("shows no row where there are no tags", async () => {
    server.use(
      http.get("/api/v1/videocut/projects/{projectId}/tags", ({ response }) =>
        response(200).json({ pending: false, items: [] }),
      ),
    );
    await open();
    expect(await offered()).toHaveLength(6);
    expect(screen.queryByRole("group", { name: t.tags })).toBeNull();
    // Nor is its place kept: what is shown is said right under the title.
    const said = screen.getByText(t.likeShot);
    await waitFor(() => expect(said.previousElementSibling?.tagName).toBe("H3"));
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
