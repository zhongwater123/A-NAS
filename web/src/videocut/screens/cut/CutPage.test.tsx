import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http as anyRequest, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import "../../../test/resizeObserver";
import { http, server } from "../../../test/server";
import { VenusFake } from "../../mocks/fake";
import { videocutHandlers } from "../../mocks/handlers";
import { messages } from "../../ui/messages";
import { VideoCutPanel } from "../../VideoCutPanel";
import layout from "../layout.module.css";

// The film page's skeleton (#843): the inspector's two tabs, 处理中, the
// export shown in the top bar only, and the window's least width. Names come
// from ui/messages, so renaming a tab changes no test.
let fake: VenusFake;
let workId: string;

beforeEach(() => {
  fake = new VenusFake();
  server.use(...videocutHandlers(fake, http));
  workId = fake.made("k", [
    { name: "a.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
  ]).id;
  // An export seen to finish downloads by itself; jsdom cannot follow the link.
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
});

afterEach(() => vi.restoreAllMocks());

async function openFilm() {
  render(<VideoCutPanel poll={30} />);
  await userEvent.click(await screen.findByRole("button", { name: fake.project(workId).name }));
  await screen.findByRole("button", { name: messages.shot(1) });
}

const tab = (name: string) => screen.getByRole("tab", { name });
const card = (slot: number) => screen.getByRole("button", { name: messages.shot(slot) });
const shotPanel = () => screen.getByRole("region", { name: messages.thisShot });
const inspector = () => screen.getByRole("complementary", { name: messages.inspector });
const candidatesIn = (panel: HTMLElement) => within(panel).getAllByRole("button", { name: /^候选 \d$/ });
// showPart turns the shot track to a part: it shows one part's cards at a time (M6-2).
const showPart = (label: string) =>
  userEvent.click(within(screen.getByRole("region", { name: "段落" })).getByRole("button", { name: label }));

describe("the inspector's tabs (M8-1)", () => {
  it("turns to 分镜 on a shot card, and back to 助手 keeping the selection", async () => {
    await openFilm();
    // Nothing selected: 助手, and 分镜 greyed.
    expect(tab(messages.assistant)).toHaveAttribute("aria-selected", "true");
    expect(tab(messages.thisShot)).toBeDisabled();
    expect(screen.getByRole("region", { name: messages.assistant })).toBeInTheDocument();

    await showPart("主歌");
    await userEvent.click(card(3));
    expect(tab(messages.thisShot)).toHaveAttribute("aria-selected", "true");
    expect(within(shotPanel()).getByText(messages.shot(3))).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: messages.assistant })).toBeNull();

    // 助手: the selection stays, the card still marked.
    await userEvent.click(tab(messages.assistant));
    expect(screen.getByRole("region", { name: messages.assistant })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: messages.thisShot })).toBeNull();
    expect(card(3)).toHaveAttribute("aria-pressed", "true");
    expect(tab(messages.thisShot)).toBeEnabled();

    await userEvent.click(tab(messages.thisShot));
    expect(within(shotPanel()).getByText(messages.shot(3))).toBeInTheDocument();

    // Another card from 助手 turns to 分镜 again.
    await userEvent.click(tab(messages.assistant));
    await userEvent.click(card(5));
    expect(within(shotPanel()).getByText(messages.shot(5))).toBeInTheDocument();
  });

  it("moves between the tabs with the arrow keys, one tab stop for both (#843 A1)", async () => {
    await openFilm();
    // Nothing selected: → passes over the greyed 分镜 and stays on 助手.
    act(() => tab(messages.assistant).focus());
    await userEvent.keyboard("{ArrowRight}");
    expect(tab(messages.assistant)).toHaveFocus();
    expect(tab(messages.assistant)).toHaveAttribute("aria-selected", "true");

    await showPart("主歌");
    await userEvent.click(card(3));
    // A shot card turns the tabs without focusing them: the stop follows.
    expect(tab(messages.thisShot)).toHaveAttribute("tabindex", "0");
    expect(tab(messages.assistant)).toHaveAttribute("tabindex", "-1");
    await userEvent.click(tab(messages.assistant));
    expect(tab(messages.assistant)).toHaveFocus();
    // One tab stop for the tablist: the shown tab's.
    expect(tab(messages.assistant)).toHaveAttribute("tabindex", "0");
    expect(tab(messages.thisShot)).toHaveAttribute("tabindex", "-1");

    await userEvent.keyboard("{ArrowRight}");
    expect(tab(messages.thisShot)).toHaveFocus();
    expect(tab(messages.thisShot)).toHaveAttribute("aria-selected", "true");
    expect(within(shotPanel()).getByText(messages.shot(3))).toBeInTheDocument();
    expect(tab(messages.thisShot)).toHaveAttribute("tabindex", "0");
    expect(tab(messages.assistant)).toHaveAttribute("tabindex", "-1");

    await userEvent.keyboard("{ArrowLeft}");
    expect(tab(messages.assistant)).toHaveFocus();
    expect(screen.getByRole("region", { name: messages.assistant })).toBeInTheDocument();
    expect(card(3)).toHaveAttribute("aria-pressed", "true");

    // Tab leaves the tablist: it does not stop on 分镜.
    await userEvent.tab();
    expect(tab(messages.thisShot)).not.toHaveFocus();
    expect(tab(messages.assistant)).not.toHaveFocus();
  });

  it("folds into the rail's icons under 1200 wide: 分镜 greyed but says why", async () => {
    await openFilm();
    // jsdom applies the stylesheet's base rules but no container query, so
    // the rail and 收起, shown only under 1200 wide, count as hidden here.
    const assistantIcon = screen.getByRole("button", { name: messages.assistant, hidden: true });
    const shotIcon = screen.getByRole("button", { name: messages.thisShot, hidden: true });
    expect(shotIcon).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(shotIcon);
    expect(await screen.findByText(messages.pickShotFirst)).toBeInTheDocument();
    expect(inspector()).toHaveAttribute("data-open", "false");

    await userEvent.click(assistantIcon);
    expect(inspector()).toHaveAttribute("data-open", "true");
    expect(assistantIcon).toHaveAttribute("aria-pressed", "true");
    // jsdom has no container queries, so 收起 is display: none here and a
    // role query gives it no name: found by its aria-label instead.
    await userEvent.click(screen.getByLabelText(messages.collapse));
    expect(inspector()).toHaveAttribute("data-open", "false");

    // A shot card opens the panel on 分镜 (the prototype's selectClip).
    await userEvent.click(card(2));
    expect(shotIcon).toHaveAttribute("aria-disabled", "false");
    expect(inspector()).toHaveAttribute("data-open", "true");
    expect(shotIcon).toHaveAttribute("aria-pressed", "true");
    expect(within(shotPanel()).getByText(messages.shot(2))).toBeInTheDocument();
    // The open tab's icon keeps it open (the prototype's railOpen); the other
    // icon turns the open panel to its tab; only 收起 closes it.
    await userEvent.click(shotIcon);
    expect(inspector()).toHaveAttribute("data-open", "true");
    expect(within(shotPanel()).getByText(messages.shot(2))).toBeInTheDocument();
    await userEvent.click(assistantIcon);
    expect(inspector()).toHaveAttribute("data-open", "true");
    expect(assistantIcon).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("region", { name: messages.assistant })).toBeInTheDocument();
    await userEvent.click(assistantIcon);
    expect(inspector()).toHaveAttribute("data-open", "true");
    await userEvent.click(screen.getByLabelText(messages.collapse));
    expect(inspector()).toHaveAttribute("data-open", "false");
  });

  it("opens the folded panel on every shot card clicked, from 助手 or closed", async () => {
    await openFilm();
    expect(inspector()).toHaveAttribute("data-open", "false");
    await userEvent.click(card(1));
    expect(inspector()).toHaveAttribute("data-open", "true");
    expect(within(shotPanel()).getByText(messages.shot(1))).toBeInTheDocument();

    // Closed, then another card: open again, on that shot.
    await userEvent.click(screen.getByLabelText(messages.collapse));
    expect(inspector()).toHaveAttribute("data-open", "false");
    await userEvent.click(card(2));
    expect(inspector()).toHaveAttribute("data-open", "true");
    expect(within(shotPanel()).getByText(messages.shot(2))).toBeInTheDocument();

    // Taking the selection away (the same card again) leaves the panel open, on 助手.
    await userEvent.click(card(2));
    expect(inspector()).toHaveAttribute("data-open", "true");
    expect(screen.getByRole("region", { name: messages.assistant })).toBeInTheDocument();
  });

  it("while the film is made, folds into one icon that only opens it, and 收起 closes it (PRD M6-6)", async () => {
    const { project } = fake.create("m", [
      { name: "b.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
    ]);
    // One project only: both would have the day as their name.
    fake.remove(workId);
    fake.options.advanceOnRead = false;
    fake.generate(project.id, "g");
    fake.step(project.id);
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: project.name }));
    expect(await screen.findByRole("region", { name: messages.makingInspector })).toBeInTheDocument();
    // The parts say their lengths (PRD A.2 生成中态), and the top bar no film length yet.
    const intro = await within(screen.getByRole("region", { name: "段落" })).findByRole("button", { name: /^前奏/ });
    expect(within(intro).getByText("0:04")).toBeInTheDocument();
    expect(screen.getByText(messages.status.generating)).toBeInTheDocument();
    expect(within(screen.getByRole("banner")).queryByText(/^· \d+:\d\d$/)).toBeNull();
    // The head is there for under 1200 wide: the title and 收起; wider the stylesheet hides it.
    // The head's title, not M5-2's own line (shown 1200 wide and more).
    const title = within(inspector()).getByText(messages.makingInspector, { selector: "span" });
    // jsdom takes the base rules only: the head is hidden, as at 1200 wide and more.
    expect(getComputedStyle(title.parentElement as HTMLElement).display).toBe("none");
    const icon = screen.getByRole("button", { name: messages.inspector, hidden: true });
    expect(inspector()).toHaveAttribute("data-open", "false");
    await userEvent.click(icon);
    expect(inspector()).toHaveAttribute("data-open", "true");
    expect(icon).toHaveAttribute("aria-expanded", "true");
    // Pressed again it stays open; only 收起 closes it.
    await userEvent.click(icon);
    expect(inspector()).toHaveAttribute("data-open", "true");
    await userEvent.click(within(inspector()).getByLabelText(messages.collapse));
    expect(inspector()).toHaveAttribute("data-open", "false");
  });

  it("says 处理中 in its head once an edit has taken a second", async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Holds the edit, then lets the stand-in answer it.
    server.use(
      anyRequest.post(`${window.location.origin}/api/v1/videocut/projects/:projectId/timeline/edits`, async () => {
        await held;
      }),
    );
    await openFilm();
    await showPart("主歌");
    await userEvent.click(card(3));
    await waitFor(() => expect(candidatesIn(shotPanel())).toHaveLength(6));
    await userEvent.click(candidatesIn(shotPanel())[0]);
    expect(screen.queryByText(messages.processing)).toBeNull();
    expect(await screen.findByText(messages.processing)).toBeInTheDocument();
    release();
    expect(await screen.findByText(messages.done.replace(3))).toBeInTheDocument();
    expect(screen.queryByText(messages.processing)).toBeNull();
  });
});

describe("exporting, in the top bar only (M9-2)", () => {
  it("draws the line under the top bar, with no banner, and keeps the page read only", async () => {
    await openFilm();
    await userEvent.click(card(2));
    await waitFor(() => expect(candidatesIn(shotPanel())).toHaveLength(6));
    act(() => {
      fake.options.advanceOnRead = false;
      fake.export(workId, "e");
    });
    expect(await screen.findByRole("progressbar", { name: messages.exportProgress })).toBeInTheDocument();
    // No status label: 导出中 is the export button's alone (M9-1), and the
    // 导出中 line (M9-2) is in the top bar, not an overlay.
    expect(screen.getAllByText(messages.exporting)).toHaveLength(1);
    expect(screen.getByRole("button", { name: messages.exporting })).toBeDisabled();
    expect(screen.getByText(messages.exportingLine).closest("header")).not.toBeNull();
    // The export takes the selection away (the prototype's startExport): 助手 shows.
    await waitFor(() => expect(card(2)).toHaveAttribute("aria-pressed", "false"));
    expect(screen.queryByRole("region", { name: messages.thisShot })).toBeNull();
    expect(tab(messages.assistant)).toHaveAttribute("aria-selected", "true");
    // Read only: the inspector, its rail and the timeline cannot be clicked;
    // the player stays.
    expect(tab(messages.assistant)).toBeDisabled();
    expect(tab(messages.thisShot)).toBeDisabled();
    for (const name of [messages.assistant, messages.thisShot]) {
      expect(screen.getByRole("button", { name, hidden: true })).toBeDisabled();
    }
    expect(card(1)).toBeDisabled();
    expect(card(2)).toBeDisabled();
    for (const part of within(screen.getByRole("region", { name: "段落" })).getAllByRole("button")) {
      expect(part).toBeDisabled();
    }
    expect(screen.getByRole("region", { name: messages.player })).toBeInTheDocument();
    // Grey as the prototype draws it: the inspector, the rail and the tracks
    // whole at 0.6; inside, the tabs look as they do otherwise (助手 full,
    // 分镜 with no shot its usual 0.4), not brighter than usual.
    const rail = screen.getByRole("button", { name: messages.assistant, hidden: true }).parentElement as HTMLElement;
    expect(getComputedStyle(inspector()).opacity).toBe("0.6");
    expect(getComputedStyle(rail).opacity).toBe("0.6");
    expect(
      getComputedStyle(screen.getByRole("region", { name: "段落" }).closest(`.${layout.tracks}`) as HTMLElement)
        .opacity,
    ).toBe("0.6");
    expect(["", "1"]).toContain(getComputedStyle(screen.getByRole("tabpanel")).opacity);
    expect(["", "1"]).toContain(getComputedStyle(tab(messages.assistant)).opacity);
    expect(getComputedStyle(tab(messages.thisShot)).opacity).toBe("0.4");
    expect(["", "1"]).toContain(getComputedStyle(card(1)).opacity);

    // Done: the line goes, and the page can be changed again.
    act(() => {
      fake.step(workId);
      fake.step(workId);
    });
    await waitFor(() => expect(screen.queryByRole("progressbar")).toBeNull());
    expect(tab(messages.assistant)).toBeEnabled();
    expect(card(1)).toBeEnabled();
    expect(["", "1"]).toContain(getComputedStyle(inspector()).opacity);
  });
});

describe("the top bar (M6-6, M9, PRD A.2)", () => {
  it("says the film's length after its name once made, from 1024 wide, and no status label", async () => {
    await openFilm();
    const length = screen.getByText(messages.topBarLength("0:30"));
    expect(length).toHaveClass(layout.wideOnly);
    expect(length.previousElementSibling?.tagName).toBe("H1");
    expect(screen.queryByText(messages.status.generating)).toBeNull();
    // 导出 ends the bar: the order of the rest is screens/cut/Export.test.tsx's.
    expect(screen.getByRole("button", { name: messages.export }).closest("header")?.lastElementChild).toHaveTextContent(
      messages.export,
    );
  });

  it("while the network is down, says so under the top bar once, with 重试", async () => {
    let online = true;
    Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => online });
    try {
      await openFilm();
      expect(screen.queryByText(messages.offline)).toBeNull();
      act(() => {
        online = false;
        window.dispatchEvent(new Event("offline"));
      });
      const line = screen.getByText(messages.offline).parentElement as HTMLElement;
      expect(line).toHaveAttribute("role", "status");
      // It hangs under the bar: it takes no room in the page. Its 重试 is
      // 刷新 (useRefresh, #847's); the reads it asks for wait for the network.
      expect(getComputedStyle(line).position).toBe("absolute");
      // Over the player's column only: the inspector's head stays clear.
      expect(getComputedStyle(line).right).toBe("320px");
      expect(within(line).getByRole("button", { name: messages.retry })).toBeEnabled();
      // Back up, the project read again on its own: the line goes.
      const reads = countReads(`/projects/${encodeURIComponent(workId)}`);
      act(() => {
        online = true;
        window.dispatchEvent(new Event("online"));
      });
      expect(screen.queryByText(messages.offline)).toBeNull();
      await waitFor(() => expect(reads()).toBeGreaterThan(0));
    } finally {
      delete (window.navigator as { onLine?: boolean }).onLine;
      // The query client's own idea of the network is the whole test run's.
      window.dispatchEvent(new Event("online"));
    }
  });
});

// countReads counts the GETs from here on whose path ends with path.
function countReads(path: string) {
  let count = 0;
  server.events.on("request:start", ({ request }) => {
    if (request.method === "GET" && new URL(request.url).pathname.endsWith(path)) count++;
  });
  return () => count;
}

// displayAt is the display the page's stylesheets give a class in a window
// of width: the container queries on the window's root (venus) measure the
// content, 2 px narrower than the window (screens/layout.module.css). jsdom
// lays nothing out, so the rules are read as the browser would pick them;
// a width rule that is not the venus container's (another container, a
// @media) is not the window's, and counts for nothing here.
function displayAt(className: string, width: number): string | undefined {
  const content = width - 2;
  let display: string | undefined;
  const visit = (rules: CSSRuleList) => {
    for (const rule of Array.from(rules)) {
      if (rule instanceof CSSStyleRule) {
        const named = rule.selectorText.split(",").some((selector) => selector.trim() === `.${className}`);
        if (named && rule.style.display) display = rule.style.display;
      } else if ("conditionText" in rule && "cssRules" in rule && /^@container\s+venus\s/.test(rule.cssText)) {
        const widest = /\(max-width:\s*(\d+)px\)/.exec(String(rule.conditionText));
        if (widest && content <= Number(widest[1])) visit(rule.cssRules as CSSRuleList);
      }
    }
  };
  for (const sheet of Array.from(document.styleSheets)) visit(sheet.cssRules);
  return display;
}

describe("the shot track before the timeline comes", () => {
  it("holds its room, so the player over it does not shrink when the cards come", async () => {
    let answer = () => {};
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    server.use(
      http.get("/api/v1/videocut/projects/{projectId}/timeline", async ({ params, response }) => {
        await held;
        return response(200).json(fake.timeline(params.projectId));
      }),
    );
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: fake.project(workId).name }));
    const waiting = await screen.findByRole("region", { name: messages.shotTrack });
    expect(waiting).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByRole("button", { name: messages.shot(1) })).toBeNull();

    answer();
    expect(await screen.findByRole("button", { name: messages.shot(1) })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: messages.shotTrack })).not.toHaveAttribute("aria-busy");
  });

  it("is not held for a timeline that failed", async () => {
    server.use(
      http.get("/api/v1/videocut/projects/{projectId}/timeline", ({ response }) =>
        response.untyped(HttpResponse.error()),
      ),
    );
    render(<VideoCutPanel poll={30} />);
    await userEvent.click(await screen.findByRole("button", { name: fake.project(workId).name }));
    await waitFor(() => expect(screen.queryByRole("region", { name: messages.shotTrack })).toBeNull(), {
      timeout: 10_000,
    });
  });
});

describe("the narrow window (M6-6)", () => {
  it("keeps the pages visible and uses the compact controls below 900", async () => {
    render(<VideoCutPanel poll={30} />);
    // The start page; the film and prepare pages are under the same root.
    await screen.findByRole("button", { name: fake.project(workId).name });
    for (const width of [719, 850, 899, 900, 950]) {
      expect(displayAt(layout.content, width)).not.toBe("none");
      expect(displayAt(layout.wideOnly, width)).toBe("none");
    }
    await userEvent.click(screen.getByRole("button", { name: fake.project(workId).name }));
    expect(await screen.findByRole("button", { name: messages.shot(1) })).toBeInTheDocument();
    expect(displayAt(layout.wideOnly, 1023)).toBe("none");
    expect(displayAt(layout.wideOnly, 1024)).toBeUndefined();
    // Under 1200 the inspector folds into the rail: its icons instead of the tabs.
    expect(displayAt(layout.rail, 1199)).toBe("grid");
    expect(displayAt(layout.tabs, 1199)).toBe("none");
    expect(displayAt(layout.rail, 1200)).toBe("none");
    expect(displayAt(layout.tabs, 1200)).toBe("flex");
  });
});
