import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import "../../../test/resizeObserver";

import { publishFocusedWindow } from "../../../desktop/focusedWindow";
import { WINDOW_ID } from "../../../desktop/windowSnapshot";
import { http, server } from "../../../test/server";
import { CutScreen, createCutStore } from "../../app/cut";
import { VenusFake } from "../../mocks/fake";
import { videocutHandlers } from "../../mocks/handlers";
import { keys } from "../../model/works";
import { messages } from "../../ui/messages";
import { VenusProviders } from "../../VenusProviders";
import { VideoCutPanel } from "../../VideoCutPanel";
import { ThisShot } from "./ThisShot";

// The sample chain of M7-1 (#699), on the stand-ins: select a shot, replace
// it with a candidate, undo it, and find the shot gone while the film
// exports.
let fake: VenusFake;
let workId: string;

beforeEach(() => {
  fake = new VenusFake();
  server.use(...videocutHandlers(fake, http));
  workId = fake.made("k", [
    { name: "a.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
  ]).id;
});

afterEach(() => publishFocusedWindow(null));

// inWindow puts the panel in a desktop window, as the desktop does.
const inWindow = ({ children }: { children: ReactNode }) => (
  <section role="dialog" aria-label="剪辑中心" {...{ [WINDOW_ID]: "videocut" }}>
    {children}
  </section>
);

async function openShot(slot: number, wrapper?: typeof inWindow) {
  render(<VideoCutPanel poll={30} />, { wrapper });
  await userEvent.click(await screen.findByRole("button", { name: fake.project(workId).name }));
  // The shot track shows one part at a time (M6-2): the slot's part first.
  const part = fake.timeline(workId).parts.find((p) => p.slots.some((s) => s.slot === slot));
  if (part) {
    const parts = await screen.findByRole("region", { name: "段落" });
    await userEvent.click(await within(parts).findByRole("button", { name: part.label }));
  }
  await userEvent.click(await screen.findByRole("button", { name: `镜头 ${slot}` }));
  return screen.getByRole("region", { name: "分镜" });
}

// countUndos counts the undo requests sent from here on.
function countUndos() {
  let undos = 0;
  server.events.on("request:start", ({ request }) => {
    if (request.url.endsWith("/timeline/undo")) undos++;
  });
  return () => undos;
}

const stillOf = (panel: HTMLElement) => panel.querySelector("img")?.getAttribute("src");
const candidatesIn = (panel: HTMLElement) => within(panel).getAllByRole("button", { name: /^候选 \d$/ });

describe("分镜: replacing a shot with a candidate (M7-1)", () => {
  it("shows the shot, replaces it, puts the beat taken out first, and undoes it", async () => {
    const panel = await openShot(3);
    const facts = within(panel).getByText("0:04–0:06").parentElement;
    expect(facts).toHaveTextContent("2秒");
    expect(facts).toHaveTextContent("1 小节");
    await waitFor(() => expect(candidatesIn(panel)).toHaveLength(6));
    // The frame alone: the shot keeps the slot's length whichever goes in (PRD 3.1).
    expect(within(panel).getByRole("region", { name: messages.candidates })).not.toHaveTextContent("秒");
    const before = stillOf(panel);
    const undo = screen.getByRole("button", { name: "撤销" });
    expect(undo).toBeDisabled();

    await userEvent.click(candidatesIn(panel)[0]);
    expect(await screen.findByText("已替换镜头 3")).toBeInTheDocument();
    await waitFor(() => expect(stillOf(panel)).not.toBe(before));
    // The beat taken out is the first candidate now.
    await waitFor(() => expect(candidatesIn(panel)[0].querySelector("img")?.getAttribute("src")).toBe(before));
    // The player plays again from the shot changed.
    expect(screen.getByRole("status", { name: "播放头" })).toHaveTextContent("0:04.0");

    await waitFor(() => expect(undo).toBeEnabled());
    await userEvent.click(undo);
    expect(await screen.findByText("已撤销")).toBeInTheDocument();
    await waitFor(() => expect(stillOf(panel)).toBe(before));
    expect(undo).toBeDisabled();
  });

  it("undoes with Ctrl+Z from the page", async () => {
    const panel = await openShot(5);
    await waitFor(() => expect(candidatesIn(panel)).toHaveLength(6));
    const before = stillOf(panel);
    await userEvent.click(candidatesIn(panel)[1]);
    expect(await screen.findByText("已替换镜头 5")).toBeInTheDocument();
    await userEvent.keyboard("{Control>}z{/Control}");
    expect(await screen.findByText("已撤销")).toBeInTheDocument();
    await waitFor(() => expect(stillOf(panel)).toBe(before));
  });

  it("goes with the selection when the film exports, and keeps the player", async () => {
    const panel = await openShot(2);
    await waitFor(() => expect(candidatesIn(panel)).toHaveLength(6));
    act(() => {
      fake.options.advanceOnRead = false;
      fake.export(workId, "e");
    });
    expect(await screen.findByRole("progressbar", { name: messages.exportProgress })).toBeInTheDocument();
    // An export takes the selection away (#843, the prototype's startExport):
    // no candidate is left to click while it runs.
    await waitFor(() => expect(screen.queryByRole("region", { name: "分镜" })).toBeNull());
    expect(screen.getByRole("region", { name: "播放器" })).toBeInTheDocument();
  });

  it("says nothing of the export above the candidates: the top bar alone says it (PRD M9-2)", async () => {
    // The page takes the selection away as the film exports, so the panel
    // is drawn here by itself, under an exporting page's state.
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(keys.timeline(workId), fake.timeline(workId));
    render(
      <QueryClientProvider client={client}>
        <VenusProviders>
          <CutScreen workId={workId} store={createCutStore({ mode: "exporting" })}>
            <ThisShot workId={workId} slot={2} />
          </CutScreen>
        </VenusProviders>
      </QueryClientProvider>,
    );
    const panel = screen.getByRole("region", { name: "分镜" });
    await waitFor(() => expect(candidatesIn(panel)).toHaveLength(6));
    expect(within(panel).queryByText(messages.readOnly)).toBeNull();
  });

  it("shows the sample's candidates greyed, and nothing more (PRD A.5)", async () => {
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: "示例" }));
    await userEvent.click(await screen.findByRole("button", { name: "镜头 2" }));
    const panel = screen.getByRole("region", { name: "分镜" });
    await waitFor(() => expect(candidatesIn(panel)).toHaveLength(6));
    for (const candidate of candidatesIn(panel)) expect(candidate).toBeDisabled();
    expect(within(panel).queryByText(messages.sampleReadOnly)).toBeNull();
  });

  it("says so when the shot has no candidate left, as the prototype: 搜索 turns to 助手", async () => {
    server.use(
      http.get("/api/v1/videocut/projects/{projectId}/slots/{slot}/candidates", ({ params, response }) =>
        response(200).json({ slot: Number(params.slot), items: [] }),
      ),
    );
    const panel = await openShot(4);
    const search = await within(panel).findByRole("button", { name: messages.noCandidates.search });
    expect(search.parentElement).toHaveTextContent(/^没有更多候选，试试搜索或添加素材$/);
    await userEvent.click(search);
    // 助手 shows; the shot stays selected.
    expect(screen.getByRole("region", { name: messages.assistant })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "镜头 4" })).toHaveAttribute("aria-pressed", "true");
  });

  it("sends nothing on Ctrl+Z with nothing to undo, or while a dialog is open", async () => {
    const undos = countUndos();
    const panel = await openShot(3);
    await waitFor(() => expect(candidatesIn(panel)).toHaveLength(6));
    await userEvent.keyboard("{Control>}z{/Control}");
    expect(undos()).toBe(0);
    await userEvent.click(candidatesIn(panel)[0]);
    expect(await screen.findByText("已替换镜头 3")).toBeInTheDocument();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.append(dialog);
    try {
      await userEvent.keyboard("{Control>}z{/Control}");
      await userEvent.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
    } finally {
      dialog.remove();
    }
    // A key something in the page already took is not the film's.
    const taken = (event: KeyboardEvent) => event.preventDefault();
    document.addEventListener("keydown", taken, { capture: true });
    try {
      await userEvent.keyboard("{Control>}z{/Control}");
    } finally {
      document.removeEventListener("keydown", taken, { capture: true });
    }
    expect(undos()).toBe(0);
  });

  it("reads the candidates again when another tab changed the film first", async () => {
    let reads = 0;
    server.events.on("request:start", ({ request }) => {
      if (request.method === "GET" && request.url.endsWith("/slots/3/candidates")) reads++;
    });
    const panel = await openShot(3);
    await waitFor(() => expect(candidatesIn(panel)).toHaveLength(6));
    const before = reads;
    // Another tab edits the film: this page's revision is behind.
    act(() => {
      fake.edit(workId, fake.timeline(workId).revision, { kind: "remove", slot: 4 });
    });
    await userEvent.click(candidatesIn(panel)[0]);
    await waitFor(() => expect(reads).toBeGreaterThan(before));
  });

  it("leaves Ctrl+Z pressed elsewhere on the desktop, or over a desktop dialog, alone", async () => {
    const undos = countUndos();
    publishFocusedWindow({ id: "videocut" });
    const panel = await openShot(3, inWindow);
    await waitFor(() => expect(candidatesIn(panel)).toHaveLength(6));
    await userEvent.click(candidatesIn(panel)[0]);
    expect(await screen.findByText("已替换镜头 3")).toBeInTheDocument();

    // Outside the window: a button on the desktop (the companion, the rail),
    // a desktop dialog, and another window with a dialog of its own.
    const outside = document.createElement("button");
    const desktopDialog = document.createElement("div");
    desktopDialog.setAttribute("role", "dialog");
    const other = document.createElement("section");
    other.setAttribute(WINDOW_ID, "files");
    other.append(desktopDialog.cloneNode());
    try {
      document.body.append(outside);
      outside.focus();
      await userEvent.keyboard("{Control>}z{/Control}");
      outside.blur();
      document.body.append(desktopDialog);
      await userEvent.keyboard("{Control>}z{/Control}");
      expect(undos()).toBe(0);

      // Another window's dialog is that window's: the film's window still has the key.
      desktopDialog.remove();
      document.body.append(other);
      await userEvent.keyboard("{Control>}z{/Control}");
      expect(await screen.findByText("已撤销")).toBeInTheDocument();
      expect(undos()).toBe(1);
    } finally {
      for (const element of [outside, desktopDialog, other]) element.remove();
    }
  });

  it("says when the candidates could not be read, and reads them again", async () => {
    let fail = true;
    server.use(
      http.get("/api/v1/videocut/projects/{projectId}/slots/{slot}/candidates", ({ params, response }) =>
        fail ? response.untyped(HttpResponse.error()) : response(200).json({ slot: Number(params.slot), items: [] }),
      ),
    );
    const panel = await openShot(4);
    expect(await within(panel).findByText("没能读取候选片段", {}, { timeout: 5_000 })).toBeInTheDocument();
    fail = false;
    await userEvent.click(within(panel).getByRole("button", { name: "重试" }));
    expect(await within(panel).findByRole("button", { name: messages.noCandidates.search })).toBeInTheDocument();
  });
});

describe("分镜's head (the prototype's .clip-sub)", () => {
  it("names the shot and its part, and × takes the selection away", async () => {
    const panel = await openShot(3);
    // The part is a span of its own, so getByText(镜头 3) still finds the head;
    // dom-accessibility-api trims the span's leading space from the name. A
    // part's name may have a number after a space (主歌 2).
    expect(within(panel).getByRole("heading", { name: /^镜头 3\s*· .+$/ })).toBeInTheDocument();
    await userEvent.click(within(panel).getByRole("button", { name: messages.chat.untarget }));
    expect(screen.getByRole("button", { name: "镜头 3" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("tab", { name: messages.assistant })).toHaveAttribute("aria-selected", "true");
    // The × goes with the panel: the focus goes to 助手's box, not the page's top.
    expect(screen.getByRole("textbox", { name: messages.chat.input })).toHaveFocus();
  });

  it("puts the focus in 助手 when Esc takes the selection away from a focused candidate", async () => {
    const panel = await openShot(3);
    await waitFor(() => expect(candidatesIn(panel)).toHaveLength(6));
    candidatesIn(panel)[0].focus();
    await userEvent.keyboard("{Escape}");
    expect(screen.getByRole("button", { name: "镜头 3" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("textbox", { name: messages.chat.input })).toHaveFocus();
  });
});
