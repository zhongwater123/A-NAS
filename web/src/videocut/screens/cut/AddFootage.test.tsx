import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import "../../../test/resizeObserver";
import { http, server } from "../../../test/server";
import { footageTiming, localFootageServed } from "../../app/localFootage";
import { VenusFake } from "../../mocks/fake";
import { videocutHandlers } from "../../mocks/handlers";
import { messages } from "../../ui/messages";
import { VideoCutPanel } from "../../VideoCutPanel";
import { byDay } from "./AddFootage";

// The photo library stands in for #780's upload (album.ts): it has none of
// the files, and each upload waits until the test settles it.
const album = vi.hoisted(() => ({
  uploads: [] as { file: File; resolve: (assetId: string) => void; reject: (error: Error) => void }[],
  canceled: [] as File[],
}));
vi.mock("../../model/album", () => ({
  photoAlbum: {
    known: async (files: File[]) => files.map(() => undefined),
    upload: (files: File[]) =>
      files.map((file) => new Promise<string>((resolve, reject) => album.uploads.push({ file, resolve, reject }))),
    cancel: (files: File[]) => album.canceled.push(...files),
  },
  heldUpload: () => undefined,
}));

// The picker opens with chooseFiles; here it hands over chosen.
const picked = vi.hoisted(() => ({ files: [] as File[] }));
vi.mock("../../../lib/pickedFiles", async (actual) => ({
  ...(await actual<typeof import("../../../lib/pickedFiles")>()),
  chooseFiles: (_options: unknown, onChosen: (files: File[]) => void) => onChosen(picked.files),
}));

// 添加素材 · 已导入素材 (M7-4), on the stand-ins: a video of the project put in
// the selected shot, undone, and held back for the sample and an export.
let fake: VenusFake;
const poll = footageTiming.poll;

afterEach(() => {
  footageTiming.poll = poll;
  album.uploads.length = 0;
  album.canceled.length = 0;
  picked.files = [];
});
let workId: string;

const file = (name: string, takenAt: string) => ({
  name,
  size: 1000,
  modifiedAt: "2026-11-20T08:00:00Z",
  read: true,
  duration: 12,
  takenAt,
});

beforeEach(() => {
  fake = new VenusFake();
  server.use(...videocutHandlers(fake, http));
  workId = fake.made("k", [
    file("a.mp4", "2026-11-03T09:00:00+08:00"),
    file("b.mp4", "2026-11-02T10:00:00+08:00"),
    file("c.mp4", "2026-11-02T08:00:00+08:00"),
  ]).id;
});

// sentEdits collects the edits posted from here on.
function sentEdits() {
  const bodies: { edit: unknown }[] = [];
  server.events.on("request:start", ({ request }) => {
    if (request.method === "POST" && new URL(request.url).pathname.endsWith("/timeline/edits")) {
      void request
        .clone()
        .json()
        .then((body) => bodies.push(body));
    }
  });
  return bodies;
}

async function openShot(slot: number) {
  render(<VideoCutPanel poll={30} />);
  await userEvent.click(await screen.findByRole("button", { name: fake.project(workId).name }));
  const part = fake.timeline(workId).parts.find((p) => p.slots.some((s) => s.slot === slot));
  if (part) {
    const parts = await screen.findByRole("region", { name: "段落" });
    await userEvent.click(await within(parts).findByRole("button", { name: part.label }));
  }
  await userEvent.click(await screen.findByRole("button", { name: `镜头 ${slot}` }));
  return screen.getByRole("region", { name: messages.thisShot });
}

const stillOf = (panel: HTMLElement) => panel.querySelector("img")?.getAttribute("src");

describe("添加素材 · 已导入素材 (M7-4)", () => {
  it("puts an imported video in the shot from its middle, and undoes it", async () => {
    const edits = sentEdits();
    const panel = await openShot(3);
    const before = stillOf(panel);
    const timeline = fake.timeline(workId);
    const part = timeline.parts.find((p) => p.index === timeline.shots[2].part)?.label ?? "";

    await userEvent.click(within(panel).getByRole("button", { name: messages.addFootage }));
    const dialog = await screen.findByRole("dialog", { name: messages.addFootage });
    expect(dialog).toHaveTextContent(messages.placeInto(3, part));
    const imported = within(dialog).getByRole("region", { name: messages.importedFootage });
    expect(imported).toHaveTextContent(messages.importedByDay);
    // By the day they were shot, in the order shot; videos in the film too.
    const first = await within(imported).findByRole("button", { name: /^11-02 周一 第 1 段(，已在片中)?$/ });
    expect(within(imported).getByRole("button", { name: /^11-02 周一 第 2 段(，已在片中)?$/ })).toBeInTheDocument();
    expect(within(imported).getByRole("button", { name: /^11-03 周二 第 1 段(，已在片中)?$/ })).toBeInTheDocument();
    expect(imported).toHaveTextContent("2 段");

    await userEvent.click(first);
    // The dialog closes, and the shot is the video's middle (12 seconds, a 2-second slot).
    await waitFor(() => expect(screen.queryByRole("dialog", { name: messages.addFootage })).toBeNull());
    expect(await screen.findByText(messages.done.replace(3))).toBeInTheDocument();
    const shot = fake.timeline(workId).shots.find((s) => s.slot === 3);
    const c = fake.assetsOf(workId).find((asset) => asset.takenAt === "2026-11-02T08:00:00+08:00");
    expect(edits.at(-1)).toMatchObject({ edit: { kind: "place", slot: 3, assetId: c?.assetId } });
    expect(shot).toMatchObject({ assetId: c?.assetId, from: 5, to: 7, anchor: true });
    await waitFor(() => expect(stillOf(panel)).not.toBe(before));

    const undo = screen.getByRole("button", { name: messages.undo });
    await waitFor(() => expect(undo).toBeEnabled());
    await userEvent.click(undo);
    expect(await screen.findByText(messages.undone)).toBeInTheDocument();
    await waitFor(() => expect(stillOf(panel)).toBe(before));
  });

  it("shows a day's first five and +N, which shows the rest (confirmed 12-06)", async () => {
    workId = fake.made(
      "seven",
      Array.from({ length: 7 }, (_, i) => file(`d${i}.mp4`, `2026-11-04T0${i}:00:00+08:00`)),
    ).id;
    const panel = await openShot(1);
    await userEvent.click(within(panel).getByRole("button", { name: messages.addFootage }));
    const dialog = await screen.findByRole("dialog", { name: messages.addFootage });
    const day = (n: number) =>
      within(dialog).queryByRole("button", { name: new RegExp(`^11-04 周三 第 ${n} 段(，已在片中)?$`) });
    await waitFor(() => expect(day(5)).toBeInTheDocument());
    expect(day(6)).toBeNull();
    const more = within(dialog).getByRole("button", { name: messages.footageMore("11-04 周三", 2) });
    expect(more).toHaveTextContent("+2");
    await userEvent.click(more);
    expect(day(7)).toBeInTheDocument();
    expect(within(dialog).queryByText("+2")).toBeNull();
    // The dialog stays open: +N puts nothing in.
    expect(screen.getByRole("dialog", { name: messages.addFootage })).toBeInTheDocument();
  });

  // #952 P2-4: a video whose middle is already a shot is refused; the
  // server's reason is said, not 请求失败, and the list marks videos in the film.
  it("marks videos in the film, and says why one cannot go in again", async () => {
    const inFilm = new Set(fake.timeline(workId).shots.map((shot) => shot.assetId));
    const c = fake.assetsOf(workId).find((asset) => asset.takenAt === "2026-11-02T08:00:00+08:00");
    // Another shot of shot 3's part, to put the same video in.
    const shots = fake.timeline(workId).shots;
    const other = shots.find((s) => s.part === shots[2].part && s.slot !== 3)?.slot ?? 0;
    const panel = await openShot(3);
    await userEvent.click(within(panel).getByRole("button", { name: messages.addFootage }));
    let dialog = await screen.findByRole("dialog", { name: messages.addFootage });
    const first = await within(dialog).findByRole("button", { name: /^11-02 周一 第 1 段/ });
    // Marked exactly when a shot uses it.
    expect(first).toHaveAccessibleName(
      inFilm.has(c?.assetId ?? "") ? messages.footageUsedItem("11-02 周一", 1) : messages.footageItem("11-02 周一", 1),
    );
    await userEvent.click(first);
    expect(await screen.findByText(messages.done.replace(3))).toBeInTheDocument();

    // The other shot takes the same video: its middle is shot 3 now.
    await userEvent.click(screen.getByRole("button", { name: `镜头 ${other}` }));
    const next = screen.getByRole("region", { name: messages.thisShot });
    await waitFor(() => expect(within(next).getByRole("button", { name: messages.addFootage })).toBeEnabled());
    await userEvent.click(within(next).getByRole("button", { name: messages.addFootage }));
    dialog = await screen.findByRole("dialog", { name: messages.addFootage });
    const again = await within(dialog).findByRole("button", { name: messages.footageUsedItem("11-02 周一", 1) });
    expect(again).toHaveTextContent(messages.footageUsed);
    await userEvent.click(again);
    expect(await screen.findByText("这段素材已经在成片里了")).toBeInTheDocument();
    expect(screen.queryByText(/请求失败/)).toBeNull();
    expect(fake.timeline(workId).shots.find((s) => s.slot === other)?.assetId).not.toBe(c?.assetId);
  });

  it("closes without a change on 关闭", async () => {
    const edits = sentEdits();
    const panel = await openShot(2);
    await userEvent.click(within(panel).getByRole("button", { name: messages.addFootage }));
    const dialog = await screen.findByRole("dialog", { name: messages.addFootage });
    await userEvent.click(within(dialog).getByRole("button", { name: messages.close }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(edits).toHaveLength(0);
    // Esc closed the dialog alone: the shot is still selected.
    await userEvent.click(within(panel).getByRole("button", { name: messages.addFootage }));
    await screen.findByRole("dialog", { name: messages.addFootage });
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("region", { name: messages.thisShot })).toBeInTheDocument();
  });

  it("says when the videos could not be read, and reads them again", async () => {
    let fail = true;
    server.use(
      http.get("/api/v1/videocut/projects/{projectId}/assets", ({ params, response }) =>
        fail ? response.untyped(HttpResponse.error()) : response(200).json({ items: fake.assetsOf(params.projectId) }),
      ),
    );
    const panel = await openShot(2);
    await userEvent.click(within(panel).getByRole("button", { name: messages.addFootage }));
    const dialog = await screen.findByRole("dialog", { name: messages.addFootage });
    expect(await within(dialog).findByText(messages.importedFailed, {}, { timeout: 5_000 })).toBeInTheDocument();
    fail = false;
    await userEvent.click(within(dialog).getByRole("button", { name: messages.retry }));
    expect(
      await within(dialog).findByRole("button", { name: /^11-02 周一 第 1 段(，已在片中)?$/ }),
    ).toBeInTheDocument();
  });

  it("is greyed for the sample, and says nothing more (PRD A.5)", async () => {
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: "示例" }));
    await userEvent.click(await screen.findByRole("button", { name: "镜头 2" }));
    const panel = screen.getByRole("region", { name: messages.thisShot });
    const add = within(panel).getByRole("button", { name: messages.addFootage });
    expect(add).toBeDisabled();
    expect(within(panel).queryByText(messages.sampleReadOnly)).toBeNull();
  });

  it("goes, dialog and all, when the film starts exporting (PRD A.5)", async () => {
    const edits = sentEdits();
    const panel = await openShot(2);
    await userEvent.click(within(panel).getByRole("button", { name: messages.addFootage }));
    await screen.findByRole("dialog", { name: messages.addFootage });
    // Another tab exports: the page reads it, and takes the selection away.
    act(() => {
      fake.options.advanceOnRead = false;
      fake.export(workId, "e");
    });
    expect(await screen.findByRole("progressbar", { name: messages.exportProgress })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: messages.addFootage })).toBeNull());
    expect(screen.queryByRole("region", { name: messages.thisShot })).toBeNull();
    expect(edits).toHaveLength(0);
  });

  it("is greyed while an edit is being made (PRD A.5 处理中)", async () => {
    const panel = await openShot(2);
    let finish = () => {};
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    server.use(
      http.post("/api/v1/videocut/projects/{projectId}/timeline/edits", async ({ params, request, response }) => {
        const body = await request.json();
        await held;
        return response(200).json(fake.edit(params.projectId, body.baseRevision, body.edit));
      }),
    );
    const add = within(panel).getByRole("button", { name: messages.addFootage });
    await waitFor(() => expect(within(panel).getAllByRole("button", { name: /^候选 \d$/ })).toHaveLength(6));
    await userEvent.click(within(panel).getAllByRole("button", { name: /^候选 \d$/ })[0]);
    await waitFor(() => expect(add).toBeDisabled());
    finish();
    await waitFor(() => expect(add).toBeEnabled());
  });

  it("lists a video whose preview could not be made greyed, 无法预览, and puts nothing in (#848, 12-06)", async () => {
    const c = fake.assetsOf(workId).find((asset) => asset.takenAt === "2026-11-02T08:00:00+08:00");
    if (!c) throw new Error("no c.mp4");
    fake.setProxy(workId, c.assetId, "failed");
    const edits = sentEdits();
    const panel = await openShot(2);
    await userEvent.click(within(panel).getByRole("button", { name: messages.addFootage }));
    const dialog = await screen.findByRole("dialog", { name: messages.addFootage });
    const imported = within(dialog).getByRole("region", { name: messages.importedFootage });

    // Still listed, in its place, and a screen reader hears why it is grey.
    const failed = await within(imported).findByRole("button", { name: "11-02 周一 第 1 段，无法预览" });
    expect(failed).toBeDisabled();
    expect(failed).toHaveTextContent(messages.unpreviewable);
    expect(imported).toHaveTextContent("2 段");
    const other = within(imported).getByRole("button", { name: /^11-02 周一 第 2 段(，已在片中)?$/ });
    expect(other).toBeEnabled();
    expect(other).not.toHaveTextContent(messages.unpreviewable);

    // Neither a click nor the keyboard puts it in: it takes no focus.
    await userEvent.click(failed);
    failed.focus();
    expect(failed).not.toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByRole("dialog", { name: messages.addFootage })).toBeInTheDocument();
    expect(edits).toHaveLength(0);
    expect(fake.timeline(workId).shots.find((s) => s.slot === 2)?.assetId).not.toBe(c.assetId);
  });
});

describe("添加素材 · 本机文件 (M7-4, #880)", () => {
  const local = (name = "new.mp4") => new File([new Uint8Array(10)], name, { type: "video/mp4" });
  const track = () => screen.getByRole("region", { name: messages.shotTrack });
  const card = (slot: number) =>
    within(track()).getByRole("button", { name: messages.shot(slot) }).parentElement as HTMLElement;
  const exportButton = () => screen.getByRole("button", { name: messages.export });

  const servedBefore = localFootageServed.value;
  beforeEach(() => {
    footageTiming.poll = 10;
    localFootageServed.value = true;
  });
  // The network back: TanStack Query's online manager heard it go down too.
  afterEach(() => {
    localFootageServed.value = servedBefore;
    window.dispatchEvent(new Event("online"));
  });

  it("has no 本机文件 tab while VideoCut does not take such a video", async () => {
    localFootageServed.value = false;
    const panel = await openShot(3);
    await userEvent.click(within(panel).getByRole("button", { name: messages.addFootage }));
    const dialog = await screen.findByRole("dialog", { name: messages.addFootage });
    expect(within(dialog).getByRole("tab", { name: messages.importedFootage })).toBeInTheDocument();
    expect(within(dialog).queryByRole("tab", { name: messages.localFiles })).toBeNull();
  });

  // chooseLocal picks a file in the 本机文件 tab for the selected shot.
  async function chooseLocal(panel: HTMLElement, file = local()) {
    picked.files = [file];
    await userEvent.click(within(panel).getByRole("button", { name: messages.addFootage }));
    const dialog = await screen.findByRole("dialog", { name: messages.addFootage });
    await userEvent.click(within(dialog).getByRole("tab", { name: messages.localFiles }));
    const tab = within(dialog).getByRole("region", { name: messages.localFiles });
    expect(tab).toHaveTextContent(messages.placeAfterUpload);
    await userEvent.click(within(tab).getByRole("button", { name: messages.dropFootage }));
    return file;
  }

  it("uploads, says 上传中 then 分析中, and puts it in while other shots change (Venus 规格场景)", async () => {
    const edits = sentEdits();
    const panel = await openShot(3);
    const file = await chooseLocal(panel);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: messages.addFootage })).toBeNull());
    expect(card(3)).toHaveTextContent(messages.shotUploading);
    // 导出 is greyed while it uploads, and says why on hover.
    expect(exportButton()).toBeDisabled();
    expect(exportButton()).toHaveAttribute("title", messages.footageUploading);
    // Not an edit: nothing to undo yet.
    expect(screen.getByRole("button", { name: messages.undo })).toBeDisabled();

    // Meanwhile shot 4, of the same part, is replaced at once.
    await userEvent.click(within(track()).getByRole("button", { name: messages.shot(4) }));
    const candidates = await within(screen.getByRole("region", { name: messages.thisShot })).findAllByRole("button", {
      name: /^候选 \d$/,
    });
    await userEvent.click(candidates[0]);
    expect(await screen.findByText(messages.done.replace(4))).toBeInTheDocument();
    expect(card(3)).toHaveTextContent(messages.shotUploading);

    await waitFor(() => expect(album.uploads).toHaveLength(1));
    expect(album.uploads[0].file).toBe(file);
    act(() => album.uploads[0].resolve("photo:new"));
    await waitFor(() => expect(card(3)).toHaveTextContent(messages.shotAnalysing));
    expect(fake.assetsOf(workId).find((asset) => asset.assetId === "photo:new")).toMatchObject({
      assetId: "photo:new",
    });

    expect(await screen.findByText(messages.done.place(3))).toBeInTheDocument();
    expect(edits.at(-1)).toMatchObject({ edit: { kind: "place", slot: 3, assetId: "photo:new" } });
    expect(fake.timeline(workId).shots.find((s) => s.slot === 3)).toMatchObject({ assetId: "photo:new", anchor: true });
    await waitFor(() => expect(card(3)).not.toHaveTextContent(messages.shotAnalysing));
    expect(exportButton()).toBeEnabled();

    // Put in, it is one step to undo.
    const undo = screen.getByRole("button", { name: messages.undo });
    await waitFor(() => expect(undo).toBeEnabled());
    await userEvent.click(undo);
    expect(await screen.findByText(messages.undone)).toBeInTheDocument();
    await waitFor(() => expect(fake.timeline(workId).shots.find((s) => s.slot === 3)?.assetId).not.toBe("photo:new"));
  });

  it("keeps the shot when the network goes down while uploading (规格场景：断网)", async () => {
    const edits = sentEdits();
    const panel = await openShot(3);
    const before = fake.timeline(workId).shots.find((s) => s.slot === 3);
    const file = await chooseLocal(panel);
    await waitFor(() => expect(card(3)).toHaveTextContent(messages.shotUploading));
    expect(exportButton()).toBeDisabled();

    act(() => {
      window.dispatchEvent(new Event("offline"));
    });
    expect(await screen.findByText(messages.footageInterrupted)).toBeInTheDocument();
    expect(card(3)).not.toHaveTextContent(messages.shotUploading);
    expect(album.canceled).toContain(file);
    expect(fake.timeline(workId).shots.find((s) => s.slot === 3)).toEqual(before);
    expect(edits).toHaveLength(0);
    await waitFor(() => expect(exportButton()).toBeEnabled());
  });

  it("says the upload was interrupted when the library fails it", async () => {
    const panel = await openShot(3);
    await chooseLocal(panel);
    await waitFor(() => expect(album.uploads).toHaveLength(1));
    act(() => album.uploads[0].reject(new Error("failed")));
    expect(await screen.findByText(messages.footageInterrupted)).toBeInTheDocument();
    expect(card(3)).not.toHaveTextContent(messages.shotUploading);
  });

  it("says the project's refusal when an export began before the video was given (review 1, M1)", async () => {
    const edits = sentEdits();
    const panel = await openShot(3);
    const before = fake.timeline(workId).shots.find((s) => s.slot === 3);
    await chooseLocal(panel);
    await waitFor(() => expect(album.uploads).toHaveLength(1));
    // Another tab exports, then the upload ends: POST .../assets is refused (project_state).
    act(() => {
      fake.options.advanceOnRead = false;
      fake.export(workId, "e");
    });
    act(() => album.uploads[0].resolve("photo:new"));
    expect(await screen.findByText("作品的状态已经变化，页面已刷新")).toBeInTheDocument();
    expect(screen.queryByText(messages.footageInterrupted)).toBeNull();
    expect(card(3)).not.toHaveTextContent(messages.shotUploading);
    expect(card(3)).not.toHaveTextContent(messages.shotAnalysing);
    expect(fake.assetsOf(workId).some((asset) => asset.assetId === "photo:new")).toBe(false);
    expect(fake.timeline(workId).shots.find((s) => s.slot === 3)).toEqual(before);
    expect(edits).toHaveLength(0);
  });

  it("gives up on the card's ×, saying nothing", async () => {
    const edits = sentEdits();
    const panel = await openShot(3);
    const file = await chooseLocal(panel);
    await userEvent.click(within(card(3)).getByRole("button", { name: messages.cancelUpload(3) }));
    expect(card(3)).not.toHaveTextContent(messages.shotUploading);
    expect(album.canceled).toContain(file);
    expect(screen.queryByText(messages.footageInterrupted)).toBeNull();
    expect(exportButton()).toBeEnabled();
    // Settled after all, nothing more is done.
    act(() => album.uploads[0]?.resolve("photo:late"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(edits).toHaveLength(0);
    expect(fake.assetsOf(workId).some((asset) => asset.assetId === "photo:late")).toBe(false);
  });

  it("leaves a slot changed meanwhile as it is, the video in 已导入素材 (默认做法)", async () => {
    const edits = sentEdits();
    const panel = await openShot(3);
    await chooseLocal(panel);
    const candidates = await within(screen.getByRole("region", { name: messages.thisShot })).findAllByRole("button", {
      name: /^候选 \d$/,
    });
    await userEvent.click(candidates[0]);
    expect(await screen.findByText(messages.done.replace(3))).toBeInTheDocument();
    await waitFor(() => expect(album.uploads).toHaveLength(1));
    act(() => album.uploads[0].resolve("photo:new"));
    expect(await screen.findByText(messages.footageKept(3))).toBeInTheDocument();
    expect(edits.some((body) => (body.edit as { kind: string }).kind === "place")).toBe(false);
    expect(fake.assetsOf(workId).find((asset) => asset.assetId === "photo:new")?.analysis).toBe("done");
    expect(card(3)).not.toHaveTextContent(messages.shotAnalysing);
  });

  it("puts in, one after another, two videos analysed while another edit is made (review of #895)", async () => {
    const edits = sentEdits();
    const panel = await openShot(3);
    await chooseLocal(panel, local("a.mp4"));
    // Another shot of the same part, besides 4, waits for a video too.
    const other = fake
      .timeline(workId)
      .parts.find((p) => p.slots.some((s) => s.slot === 3))
      ?.slots.map((s) => s.slot)
      .find((slot) => slot !== 3 && slot !== 4);
    if (other === undefined) throw new Error("the part of shot 3 has no third shot");
    await userEvent.click(within(track()).getByRole("button", { name: messages.shot(other) }));
    await chooseLocal(screen.getByRole("region", { name: messages.thisShot }), local("b.mp4"));
    await waitFor(() => expect(album.uploads).toHaveLength(2));

    // Shot 4 is replaced, and its edit holds the page's lock until released.
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post("/api/v1/videocut/projects/{projectId}/timeline/edits", async ({ params, request, response }) => {
        await held;
        const body = await request.json();
        return response(200).json(fake.edit(params.projectId, body.baseRevision, body.edit));
      }),
    );
    await userEvent.click(within(track()).getByRole("button", { name: messages.shot(4) }));
    const candidates = await within(screen.getByRole("region", { name: messages.thisShot })).findAllByRole("button", {
      name: /^候选 \d$/,
    });
    await userEvent.click(candidates[0]);

    // Both are given and analysed meanwhile: the reads see them done.
    act(() => {
      album.uploads[0].resolve("photo:a");
      album.uploads[1].resolve("photo:b");
    });
    await waitFor(() => expect(card(3)).toHaveTextContent(messages.shotAnalysing));
    await waitFor(() => expect(card(other)).toHaveTextContent(messages.shotAnalysing));
    await waitFor(() =>
      expect(fake.assetsOf(workId).filter((asset) => asset.assetId.startsWith("photo:"))).toEqual([
        expect.objectContaining({ analysis: "done" }),
        expect.objectContaining({ analysis: "done" }),
      ]),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(edits.some((body) => (body.edit as { kind: string }).kind === "place")).toBe(false);

    act(() => release());
    expect(await screen.findByText(messages.done.replace(4))).toBeInTheDocument();
    expect(await screen.findByText(messages.done.place(3))).toBeInTheDocument();
    expect(await screen.findByText(messages.done.place(other))).toBeInTheDocument();
    expect(screen.queryByText(messages.busy)).toBeNull();
    const shots = fake.timeline(workId).shots;
    expect(shots.find((s) => s.slot === 3)?.assetId).toBe("photo:a");
    expect(shots.find((s) => s.slot === other)?.assetId).toBe("photo:b");
    expect(edits.filter((body) => (body.edit as { kind: string }).kind === "place")).toHaveLength(2);
    await waitFor(() => expect(exportButton()).toBeEnabled());
  });

  it("reads the project's videos only while one is analysed", async () => {
    const reads: string[] = [];
    server.events.on("request:start", ({ request }) => {
      if (request.method === "GET" && /\/projects\/[^/]+\/assets$/.test(new URL(request.url).pathname)) {
        reads.push(request.url);
      }
    });
    const panel = await openShot(3);
    await chooseLocal(panel);
    await waitFor(() => expect(album.uploads).toHaveLength(1));
    // Uploading: nothing to read yet (the dialog's own read is its own).
    const beforeGiven = reads.length;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reads).toHaveLength(beforeGiven);

    act(() => album.uploads[0].resolve("photo:new"));
    expect(await screen.findByText(messages.done.place(3))).toBeInTheDocument();
    expect(reads.length).toBeGreaterThan(beforeGiven);
    // Put in: the reads stop.
    await waitFor(() => expect(card(3)).not.toHaveTextContent(messages.shotAnalysing));
    const afterPut = reads.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(reads).toHaveLength(afterPut);
  });

  it("says the upload was interrupted when the page is left", async () => {
    const panel = await openShot(3);
    const file = await chooseLocal(panel);
    await userEvent.click(screen.getByRole("button", { name: messages.back }));
    expect(await screen.findByText(messages.footageInterrupted)).toBeInTheDocument();
    expect(album.canceled).toContain(file);
  });

  it("does not take a file Venus cannot use, as the start page says it", async () => {
    const panel = await openShot(3);
    await chooseLocal(panel, new File(["x"], "notes.txt", { type: "text/plain" }));
    expect(await screen.findByText(messages.skippedFormat(1))).toBeInTheDocument();
    expect(album.uploads).toHaveLength(0);
    // The dialog stays open for another file.
    const dialog = screen.getByRole("dialog", { name: messages.addFootage });
    await userEvent.click(within(dialog).getByRole("button", { name: messages.close }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(card(3)).not.toHaveTextContent(messages.shotUploading);
  });
});

describe("byDay", () => {
  const video = (assetId: string, takenAt?: string, analysis: "done" | "running" | "skipped" = "done") => ({
    assetId,
    analysis,
    proxy: "ready" as const,
    addedAt: "2026-12-01T00:00:00Z",
    ...(takenAt && { takenAt }),
  });

  it("lists the analysed videos by the day shot, in order, 未知日期 last", () => {
    const days = byDay([
      video("late", "2026-11-03T09:00:00+08:00"),
      video("none"),
      video("second", "2026-11-02T10:00:00+08:00"),
      video("first", "2026-11-02T08:00:00+08:00"),
      // 09:30 there, 01:30 UTC: after first, before second, though its text sorts first.
      video("between", "2026-11-02T01:30:00Z"),
      video("running", "2026-11-02T09:00:00+08:00", "running"),
      video("skipped", "2026-11-02T09:00:00+08:00", "skipped"),
    ]);
    expect(days.map(({ day, videos }) => [day, videos.map((v) => v.assetId)])).toEqual([
      ["2026-11-02", ["first", "between", "second"]],
      ["2026-11-03", ["late"]],
      [undefined, ["none"]],
    ]);
  });
});
