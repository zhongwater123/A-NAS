import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { apiFetch } from "../api/client";
import type { AssistantMessage } from "../api.generated";
import { resetWorkStatus } from "../companion/workStatus";
import { assistantHandlers, assistantSession } from "../test/handlers/assistant";
import { apiError, http, pathOf, server } from "../test/server";

// The window, the real WebosController and the API client together: whether a
// write VNAS causes on the desktop reaches the NAS is decided by all three, and
// each one's own tests put a stand-in in place of the others.
type Handler = (event: { type: string; session_id?: string; payload?: unknown }) => void;
const handlers = new Set<Handler>();
const client = {
  request: vi.fn(async (method: string, _params?: unknown): Promise<unknown> => {
    if (method === "session.resume") return { session_id: LIVE, running: false };
    if (method === "session.active_list") return { sessions: [] };
    return {};
  }),
  onEvent: (handler: Handler) => {
    handlers.add(handler);
    return () => handlers.delete(handler);
  },
  on: () => () => undefined,
};
vi.mock("./useAssistantGateway", () => ({
  useAssistantGateway: () => ({ client, generation: 1, ready: true, problem: "" }),
}));

const { AssistantPanel } = await import("./AssistantPanel");

const LIVE = "live0001";

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;
Element.prototype.scrollTo ??= function scrollTo() {};

const history: AssistantMessage[] = [
  { id: 1, role: "user", content: "打开相册", timestamp: 1_760_000_000 },
  { id: 2, role: "assistant", content: "相册已经打开。", timestamp: 1_760_000_001 },
];

// The writes that reached the NAS.
let sent: string[] = [];

beforeEach(() => {
  sent = [];
  client.request.mockClear();
  server.use(
    ...assistantHandlers({
      sessions: [assistantSession("20261021_090000_aaaaaa", { title: "操作桌面", messageCount: 2 })],
      messages: history,
    }),
    // What arrived is all that counts here; the file does not exist.
    http.delete("/api/v1/files/{fileId}", ({ request, response }) => {
      sent.push(`${request.method} ${pathOf(request)}`);
      return response(404).json(apiError("not_found"));
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  handlers.clear();
  resetWorkStatus();
});

/** A desktop with the file manager and VNAS, whose window has just sent a prompt and so runs VNAS's steps. */
async function desktop() {
  render(
    <>
      <section data-window-id="files" role="dialog" aria-label="文件管理">
        <button type="button" onClick={() => void apiFetch("/api/v1/files/f-1", { method: "DELETE" }).catch(() => {})}>
          清空
        </button>
      </section>
      <section data-window-id="assistant" role="dialog" aria-label="VNAS">
        <AssistantPanel username="admin" />
      </section>
    </>,
  );
  const user = userEvent.setup();
  await user.click(await screen.findByText("操作桌面"));
  await screen.findByText("相册已经打开。");
  await waitFor(() => expect(client.request).toHaveBeenCalledWith("session.resume", expect.anything()));
  await user.type(screen.getByRole("textbox"), "清空文件");
  await user.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(client.request).toHaveBeenCalledWith("desktop.attach", { session_id: LIVE }));
  return user;
}

const emit = (type: string, payload: unknown) =>
  act(async () => {
    for (const handler of handlers) handler({ type, session_id: LIVE, payload });
  });

/** What went back to VNAS for a command, once it has. */
async function answerTo(commandId: string) {
  const find = () =>
    client.request.mock.calls
      .filter(([method]) => method === "desktop.result")
      .map(([, params]) => params as { command_id: string; ok: boolean; result?: unknown; error?: { message: string } })
      .find((params) => params.command_id === commandId);
  await waitFor(() => expect(find()).toBeTruthy());
  return find()!;
}

/** VNAS looks at the desktop and clicks 清空, which deletes; the card that asks about it is open. */
async function clickDelete() {
  await emit("anas.desktop", { command_id: "look", action: "snapshot", args: {} });
  const { snapshot } = (await answerTo("look")).result as { snapshot: string };
  const ref = snapshot.match(/button "清空" \[ref=(e\d+)\]/)?.[1];
  expect(ref, snapshot).toBeTruthy();
  await emit("anas.desktop", { command_id: "click", action: "click", args: { ref } });
  return screen.findByRole("alertdialog", { name: /VNAS 想点击“清空”/ });
}

describe("a step of VNAS on the desktop that deletes", () => {
  it("is not sent while the member has not answered, and goes once they allow it", async () => {
    const user = await desktop();
    const card = await clickDelete();
    // Longer than a step takes to settle.
    await act(() => new Promise((resolve) => setTimeout(resolve, 600)));
    expect(sent).toEqual([]);
    await user.click(within(card).getByRole("button", { name: "允许" }));
    await waitFor(() => expect(sent).toEqual(["DELETE /api/v1/files/f-1"]));
    expect(await answerTo("click")).toMatchObject({ ok: true });
  });

  it("is not sent when the member does not allow it, and VNAS is told so", async () => {
    const user = await desktop();
    const card = await clickDelete();
    await user.click(within(card).getByRole("button", { name: "不允许" }));
    expect(await answerTo("click")).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("成员没有允许") },
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(sent).toEqual([]);
  });

  it("is not sent when nobody answers", async () => {
    await desktop();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await clickDelete();
    await act(() => vi.advanceTimersByTimeAsync(25_000));
    expect(await answerTo("click")).toMatchObject({ ok: false });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(sent).toEqual([]);
  });

  it("is not sent once VNAS has stopped waiting for it", async () => {
    await desktop();
    await clickDelete();
    await emit("anas.desktop.cancel", { command_id: "click" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(await answerTo("click")).toMatchObject({ ok: false });
    expect(sent).toEqual([]);
  });

  it("does not show VNAS its own window, where it could allow itself", async () => {
    await desktop();
    await emit("anas.desktop", { command_id: "look", action: "snapshot", args: { full: true } });
    const { snapshot } = (await answerTo("look")).result as { snapshot: string };
    expect(snapshot).toContain('window "文件管理"');
    expect(snapshot).not.toMatch(/VNAS|发送|相册已经打开/);
  });
});
