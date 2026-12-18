import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import "../../../test/resizeObserver";
import { http, server } from "../../../test/server";
import type { Project } from "../../api/client";
import { CutScreen, type CutState, createCutStore } from "../../app/cut";
import { VenusFake } from "../../mocks/fake";
import { videocutHandlers } from "../../mocks/handlers";
import { messages } from "../../ui/messages";
import { VenusProviders } from "../../VenusProviders";
import { VideoCutPanel } from "../../VideoCutPanel";
import { ExportButtons, FeedbackButton } from "./Export";

// The top bar's export, download and feedback (M9), on the stand-ins.
// 问题反馈 cannot be opened from Venus yet (#784): the tests open it here.
const feedback = vi.hoisted(() => ({ available: false, open: vi.fn() }));
vi.mock("../../app/shell/feedback", async (original) => ({
  ...(await original<typeof import("../../app/shell/feedback")>()),
  useFeedback: () => feedback,
}));

const file = (name: string) => ({ name, size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 });

let fake: VenusFake;
let work: Project;
let downloads: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  fake = new VenusFake();
  server.use(...videocutHandlers(fake, http));
  work = fake.made("k", [file("a.mp4")]);
  // The page moves the export on itself, step by step.
  fake.options.advanceOnRead = false;
  localStorage.clear();
  feedback.available = false;
  // jsdom cannot follow a download's link: the clicks are counted.
  downloads = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
});

afterEach(() => vi.restoreAllMocks());

async function openFilm(name = work.name) {
  render(<VideoCutPanel poll={30} />);
  await userEvent.click(await screen.findByRole("button", { name }));
  await screen.findByRole("button", { name: messages.shot(1) });
}

const exportButton = () => screen.getByRole("button", { name: new RegExp(`^${messages.export}`) });
const line = () => screen.getByRole("progressbar", { name: messages.exportProgress });
const card = (slot: number) => screen.getByRole("button", { name: messages.shot(slot) });
// A toast's action, clicked plainly: its swipe handling asks for pointer capture.
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

describe("导出 (M9-1, M9-2)", () => {
  it("exports at once: 导出中 in the same place, the line left of it and under the bar, read only", async () => {
    await openFilm();
    expect(screen.queryByText(messages.exportingLine)).toBeNull();
    await userEvent.click(exportButton());

    // 导出中, greyed; no dialog asks first.
    await waitFor(() => expect(exportButton()).toHaveTextContent(messages.exporting));
    expect(exportButton()).toBeDisabled();
    expect(screen.queryByRole("dialog")).toBeNull();
    // No estimate yet: 正在导出 1080p · 导出期间不能修改, without 约.
    const note = screen.getByText(messages.exportingLine);
    expect(note).toHaveTextContent(`${messages.exportingLine}${messages.exportReadOnly}`);
    expect(line()).toHaveAttribute("aria-valuenow", "0");

    // Half the shots, 30 seconds left: 约 1 分钟, and the line at half.
    act(() => void fake.step(work.id));
    await waitFor(() => expect(line()).toHaveAttribute("aria-valuenow", "50"));
    expect(screen.getByText(messages.exportingLine)).toHaveTextContent(
      `${messages.exportingLine}${messages.exportMinutes(1)}${messages.exportReadOnly}`,
    );
    expect((line().firstElementChild as HTMLElement).style.width).toBe("50%");
    // Read only: a shot card cannot be clicked, so its candidates cannot be either.
    expect(card(1)).toBeDisabled();

    // Done: the line, 导出中 and its line go; 导出 again.
    act(() => void fake.step(work.id));
    await waitFor(() => expect(screen.queryByRole("progressbar")).toBeNull());
    expect(screen.queryByText(messages.exportingLine)).toBeNull();
    expect(exportButton()).toHaveTextContent(messages.export);
    expect(exportButton()).toBeEnabled();
  });

  it("keeps 约 N 分钟 and 导出期间不能修改 for 1024 wide and more", async () => {
    await openFilm();
    await userEvent.click(exportButton());
    act(() => void fake.step(work.id));
    const note = await screen.findByText(messages.exportingLine);
    await waitFor(() => expect(note).toHaveTextContent(messages.exportMinutes(1)));
    // The part after 正在导出 1080p is the layout's 1024-and-wider class.
    const wide = note.firstElementChild as HTMLElement;
    expect(wide).toHaveTextContent(`${messages.exportMinutes(1)}${messages.exportReadOnly}`.trim());
    expect(wide.className).toMatch(/wideOnly/);
  });
});

describe("排队 (PRD 3.4: one export at a time; 待产品确认)", () => {
  it("waits behind another project's export: 导出中, 排队中 in the line, and the line under the bar still", async () => {
    // Another trip, on another day, so the two cards are named apart.
    const other = fake.made("o", [{ ...file("b.mp4"), modifiedAt: "2026-11-21T08:00:00Z" }]).id;
    fake.export(other, "eo");
    await openFilm();
    await userEvent.click(exportButton());

    expect(await screen.findByText(messages.queued)).toBeInTheDocument();
    expect(exportButton()).toHaveTextContent(messages.exporting);
    expect(exportButton()).toBeDisabled();
    expect(screen.queryByText(messages.exportingLine)).toBeNull();
    expect(line()).toHaveAttribute("aria-valuenow", "0");
    expect(card(1)).toBeDisabled();

    // The other's export done, this one starts: 正在导出 1080p.
    act(() => {
      fake.step(other);
      fake.step(other);
      fake.step(work.id);
    });
    expect(await screen.findByText(messages.exportingLine)).toBeInTheDocument();
    expect(screen.queryByText(messages.queued)).toBeNull();
    act(() => void fake.step(work.id));
    await waitFor(() => expect(line()).toHaveAttribute("aria-valuenow", "50"));
  });
});

describe("导出完成 and 下载 (M9-1)", () => {
  it("downloads by itself, offers it again, and keeps 下载 until the film is changed", async () => {
    await openFilm();
    expect(screen.queryByRole("button", { name: messages.download })).toBeNull();
    await userEvent.click(exportButton());
    await waitFor(() => expect(exportButton()).toBeDisabled());
    act(() => {
      fake.step(work.id);
      fake.step(work.id);
    });

    // 已导出，正在下载到浏览器默认位置 · 1080p · 48 MB, with 点此下载 always.
    expect(await screen.findByText(messages.exported("48 MB"))).toBeInTheDocument();
    expect(downloads).toHaveBeenCalledTimes(1);
    press(messages.downloadHere);
    expect(downloads).toHaveBeenCalledTimes(2);

    // 下载 left of 导出: the same file again, with the prototype's toast.
    const download = await screen.findByRole("button", { name: messages.download });
    expect(download.nextElementSibling).toBe(exportButton());
    expect(download).toHaveAttribute("title", messages.downloadAgain);
    await userEvent.click(download);
    expect(downloads).toHaveBeenCalledTimes(3);
    expect(await screen.findByText(messages.downloading(work.name))).toBeInTheDocument();

    // A shot changed: 已完成 again, and 下载 goes.
    await userEvent.click(
      within(screen.getByRole("region", { name: messages.parts })).getByRole("button", { name: "主歌" }),
    );
    await userEvent.click(card(3));
    const panel = screen.getByRole("region", { name: messages.thisShot });
    await waitFor(() => expect(within(panel).getAllByRole("button", { name: /^候选 \d$/ })).toHaveLength(6));
    await userEvent.click(within(panel).getAllByRole("button", { name: /^候选 \d$/ })[0]);
    await waitFor(() => expect(screen.queryByRole("button", { name: messages.download })).toBeNull());
  });
});

describe("导出失败 (M9-4)", () => {
  it("says why with 重试, back to 已完成 with no 下载; from the third failure, to contact us", async () => {
    await openFilm();
    await userEvent.click(exportButton());
    await waitFor(() => expect(exportButton()).toBeDisabled());
    act(() => void fake.failExport(work.id, "render_failed"));

    const reason = `${messages.exportFailed} · ${messages.exportFailureReason.render_failed}`;
    expect(await screen.findByText(reason)).toBeInTheDocument();
    await waitFor(() => expect(exportButton()).toBeEnabled());
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByText(messages.exportingLine)).toBeNull();
    expect(screen.queryByRole("button", { name: messages.download })).toBeNull();
    expect(card(1)).toBeEnabled();

    // 重试 exports again.
    press(messages.retry);
    await waitFor(() => expect(exportButton()).toHaveTextContent(messages.exporting));

    // The second failure says the same; the third also says to contact us, in the one toast.
    act(() => void fake.failExport(work.id, "no_space"));
    expect(
      await screen.findByText(`${messages.exportFailed} · ${messages.exportFailureReason.no_space}`),
    ).toBeInTheDocument();
    act(() => {
      fake.export(work.id, "again");
      fake.failExport(work.id, "busy");
    });
    expect(
      await screen.findByText(
        `${messages.exportFailed} · ${messages.exportFailureReason.busy} · ${messages.tooManyRetries}`,
      ),
    ).toBeInTheDocument();
  });
});

describe("the sample's 导出", () => {
  it("downloads the film made in advance at once, without 导出中", async () => {
    await openFilm("示例");
    await userEvent.click(exportButton());
    expect(await screen.findByText(messages.exported("48 MB"))).toBeInTheDocument();
    expect(downloads).toHaveBeenCalledTimes(1);
    expect(exportButton()).toHaveTextContent(messages.export);
    expect(exportButton()).toBeEnabled();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByText(messages.exportingLine)).toBeNull();
    press(messages.downloadHere);
    expect(downloads).toHaveBeenCalledTimes(2);
  });
});

describe("反馈 (M9-3)", () => {
  it("is not there while 问题反馈 cannot be opened from Venus", async () => {
    await openFilm();
    expect(screen.queryByRole("button", { name: messages.feedback })).toBeNull();
  });

  it("opens 问题反馈 with the work's name and 成片页, between the line and 导出, still there while exporting", async () => {
    feedback.available = true;
    await openFilm();
    await userEvent.click(exportButton());
    const button = await screen.findByRole("button", { name: messages.feedback });
    // The prototype's order: 小字 · 反馈 · (下载) · 导出.
    await waitFor(() => expect(screen.getByText(messages.exportingLine).nextElementSibling).toBe(button));
    expect(button.nextElementSibling).toBe(exportButton());
    expect(button).toBeEnabled();
    await userEvent.click(button);
    expect(feedback.open).toHaveBeenCalledWith({ text: work.name, source: messages.cutFeedbackSource });
  });
});

// The buttons alone, under a store the test sets: when 导出 is greyed.
describe("when 导出 cannot be clicked (PRD A.5)", () => {
  function renderButtons(state: Partial<CutState>) {
    const store = createCutStore({ mode: "ready", ...state });
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <VenusProviders>
          <CutScreen workId={work.id} store={store}>
            <FeedbackButton work={work} />
            <ExportButtons work={work} />
          </CutScreen>
        </VenusProviders>
      </QueryClientProvider>,
    );
    return store;
  }

  it("greys 导出 while the film is made or failed", () => {
    feedback.available = true;
    for (const mode of ["generating", "failed"] as const) {
      renderButtons({ mode });
      expect(exportButton()).toBeDisabled();
      expect(exportButton()).not.toHaveAttribute("title");
      cleanup();
    }
  });

  // 反馈 is greyed only while the film is made: once it failed to be, the
  // third failure asks to contact us (the user's decision of 12-06, #850 F2).
  it("greys 反馈 while the film is made, not once it failed to be", async () => {
    feedback.available = true;
    feedback.open.mockClear();
    renderButtons({ mode: "generating" });
    expect(screen.getByRole("button", { name: messages.feedback })).toBeDisabled();
    cleanup();

    renderButtons({ mode: "failed" });
    const button = screen.getByRole("button", { name: messages.feedback });
    expect(button).toBeEnabled();
    await userEvent.click(button);
    expect(feedback.open).toHaveBeenCalledWith({ text: work.name, source: messages.cutFeedbackSource });
  });

  it("greys 导出 while a shot's video uploads, saying so on hover", () => {
    renderButtons({ waitingSlots: [4] });
    expect(exportButton()).toBeDisabled();
    expect(exportButton()).toHaveAttribute("title", messages.footageUploading);
  });

  it("greys 导出 while an edit is being made (待产品确认)", () => {
    const store = renderButtons({ busy: true });
    expect(exportButton()).toBeDisabled();
    act(() => store.set({ busy: false }));
    expect(exportButton()).toBeEnabled();
  });
});
