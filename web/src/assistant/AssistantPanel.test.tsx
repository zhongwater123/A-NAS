import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AssistantMessage } from "../api.generated";
import { resetCompanionCommands } from "../companion/commands";
import { companionLock, companionPlayback, resetCompanionHost } from "../companion/host";
import { companionState, resetWorkStatus, setCompanionReady, startTurn } from "../companion/workStatus";
import { assistantHandlers, assistantSession, noticesHandlers, tasksHandlers } from "../test/handlers/assistant";
import { http, server } from "../test/server";
import { fixToday } from "../test/today";
import type { Approval } from "./api";

fixToday();

// The window against a stand-in for the member's Hermes: the gateway's events
// are pushed by the test, REST answers come from the test server.
type Handler = (event: { type: string; session_id?: string; payload?: unknown }) => void;
const handlers = new Set<Handler>();
const client = {
  request: vi.fn(async (method: string): Promise<unknown> => {
    if (method === "session.resume") return { session_id: LIVE, running: true };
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
  useAssistantGateway: () => ({
    client,
    generation: 1,
    ready: true,
    problem: "",
  }),
}));

const { AssistantPanel } = await import("./AssistantPanel");

const LIVE = "live0001";
const STORED = "20261021_090000_aaaaaa";

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;
Element.prototype.scrollTo ??= function scrollTo() {};

afterEach(() => {
  handlers.clear();
  resetWorkStatus();
  resetCompanionHost();
  resetCompanionCommands();
  setCompanionReady(false);
});

// What the companion would show: the page's GET /state section the VNAS window feeds.
const shown = () => (companionState.read().sections.workStatus.data as { state?: string } | null)?.state ?? null;
/** The clip the shown step asks for. */
const clip = () => (companionState.read().sections.workStatus.data as { anim?: string } | null)?.anim ?? null;

const history: AssistantMessage[] = [
  { id: 1, role: "user", content: "打开相册", timestamp: 1_760_000_000 },
  {
    id: 2,
    role: "assistant",
    content: "相册已经打开。",
    timestamp: 1_760_000_001,
  },
];

async function open(approvals: Approval[] = [], stored = history, reply = "相册已经打开。") {
  server.use(
    ...assistantHandlers({
      sessions: [assistantSession(STORED, { title: "操作桌面", messageCount: 2 })],
      messages: stored,
      approvals,
    }),
  );
  render(<AssistantPanel username="admin" />);
  const row = await screen.findByText("操作桌面");
  await act(async () => {
    row.click();
  });
  await screen.findByText(reply);
  await waitFor(() => expect(client.request).toHaveBeenCalledWith("session.resume", expect.anything()));
}

const emit = (type: string, payload: unknown = {}) =>
  act(async () => {
    for (const handler of handlers) handler({ type, session_id: LIVE, payload });
  });

describe("the VNAS window", () => {
  it("opens a conversation in which Hermes closed a turn that did not complete", async () => {
    // Hermes's own boundary row after a failed turn (agent/turn_failure_copy.py),
    // which its history serves as a notice rather than the model's answer.
    const stored: AssistantMessage[] = [
      ...history,
      {
        id: 3,
        role: "user",
        content: "把照片都移到共享空间",
        timestamp: 1_760_000_010,
      },
      {
        id: 4,
        role: "assistant",
        content: "",
        timestamp: 1_760_000_011,
        tool_calls: [
          {
            id: "call_00_a",
            type: "function",
            function: { name: "mcp__desktop__snapshot", arguments: "{}" },
          },
        ],
      },
      {
        id: 5,
        role: "tool",
        tool_call_id: "call_00_a",
        tool_name: "mcp__desktop__snapshot",
        content: '- button "相册" [ref=e1]',
        timestamp: 1_760_000_012,
      },
      {
        id: 6,
        role: "assistant",
        display_kind: "failed_turn",
        timestamp: 1_760_000_013,
        content:
          "This turn did not complete. Some actions may already have run; verify their effects before resending.",
      },
    ];
    await open([], stored, "这一轮没有完成，其中一些操作可能已经执行；重新发送前请先确认结果。");
    expect(screen.getByText("相册已经打开。")).toBeTruthy();
    expect(screen.queryByText(/This turn did not complete/)).toBeNull();
    // What ran before the turn failed is still shown.
    expect(screen.getByText("1 个动作")).toBeTruthy();
  });

  it("stays up when a turn reuses a finished tool call's id", async () => {
    await open();
    const crashes: unknown[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((error) => {
      crashes.push(error);
    });
    try {
      // Hermes passes the provider's ids through, and some providers repeat them (#87857).
      for (let step = 0; step < 6; step++) {
        await emit("tool.start", {
          tool_id: "call_0",
          name: "mcp__desktop__snapshot",
        });
        await emit("tool.complete", {
          tool_id: "call_0",
          name: "mcp__desktop__snapshot",
          result: '- button "相册" [ref=e1]',
        });
      }
      await emit("message.delta", { text: "看完了。" });
    } finally {
      spy.mockRestore();
    }
    expect(crashes.map(String).filter((error) => error.includes("Duplicate key"))).toEqual([]);
    expect(await screen.findByText("看完了。")).toBeTruthy();
  });

  it("shows only the cards waiting for the member, and drops one once it is answered", async () => {
    const card = (requestId: string, status: Approval["status"], text: string): Approval => ({
      requestId,
      kind: "command",
      sessionId: LIVE,
      storedSessionId: STORED,
      status,
      createdAt: Date.now() / 1000,
      command: { text },
    });
    await open([
      card("req-1", "approved", "rm -rf 旧草稿"),
      card("req-2", "rejected", "rm 临时文件"),
      card("req-3", "awaiting", "rm -rf 缓存"),
    ]);
    expect(await screen.findByText("rm -rf 缓存")).toBeTruthy();
    expect(screen.queryByText("rm -rf 旧草稿")).toBeNull();
    expect(screen.queryByText("rm 临时文件")).toBeNull();

    // Allowed in another window of the member: the product service tells every window.
    await emit("anas.approval", card("req-3", "approved", "rm -rf 缓存"));
    expect(screen.queryByText("rm -rf 缓存")).toBeNull();
    expect(screen.queryByRole("region", { name: "本对话中等你确认或回答的事" })).toBeNull();
  });

  it("opens the latest conversation when the companion asks to talk, and a new one from its header", async () => {
    const OTHER = "20261021_100000_bbbbbb";
    server.use(
      ...assistantHandlers({
        // The most recent first, as the product service lists them.
        sessions: [
          assistantSession(OTHER, { title: "整理相册", messageCount: 2 }),
          assistantSession(STORED, { title: "操作桌面", messageCount: 2 }),
        ],
        messages: history,
      }),
    );
    render(<AssistantPanel username="admin" intent={{ latest: true }} />);
    expect(await screen.findByRole("heading", { level: 2, name: "整理相册" })).toBeInTheDocument();
    // The header's own: shown only in a narrow window, which drops the sidebar (a container query jsdom does
    // not apply, so here it is hidden).
    const head = screen.getByRole("heading", { level: 2, name: "整理相册" }).parentElement as HTMLElement;
    fireEvent.click(within(head).getByText("新对话"));
    expect(screen.queryByRole("heading", { level: 2, name: "整理相册" })).toBeNull();
    // A new conversation has no header button of its own: the composer is where it starts.
    expect(within(head).queryByText("新对话")).toBeNull();
  });

  it("leads back to the conversation from the tasks in a narrow window, which has no conversation list", async () => {
    server.use(
      ...assistantHandlers({
        sessions: [assistantSession(STORED, { title: "操作桌面", messageCount: 2 })],
        messages: history,
      }),
      ...tasksHandlers([]),
      ...noticesHandlers().handlers,
    );
    const user = userEvent.setup();
    render(<AssistantPanel username="admin" />);
    await user.click(await screen.findByText("操作桌面"));
    await user.click(screen.getByRole("button", { name: /定时任务/ }));
    const head = screen.getByRole("heading", { level: 2, name: "定时任务" }).parentElement as HTMLElement;
    // The header's own: shown only in a narrow window (a container query jsdom does not apply, so here it is
    // hidden).
    fireEvent.click(within(head).getByText("回到对话"));
    expect(screen.getByRole("heading", { level: 2, name: "操作桌面" })).toBeInTheDocument();
    expect(within(head).queryByText("回到对话")).toBeNull();
  });

  it("keeps a conversation asked for before the list is in over the latest one", async () => {
    const OTHER = "20261021_100000_bbbbbb";
    let listIn = () => {};
    const listed = new Promise<void>((resolve) => {
      listIn = resolve;
    });
    server.use(
      // Before assistantHandlers' list: within one server.use call the earlier handler answers.
      http.get("/api/v1/assistant/sessions", async ({ response }) => {
        await listed;
        return response(200).json({
          sessions: [
            assistantSession(OTHER, { title: "整理相册", messageCount: 2 }),
            assistantSession(STORED, { title: "操作桌面", messageCount: 2 }),
          ],
        });
      }),
      ...assistantHandlers({ messages: history }),
    );
    const view = render(<AssistantPanel username="admin" intent={{ latest: true }} />);
    // The companion's card, in a conversation that is not the latest, while the list is still on its way.
    view.rerender(<AssistantPanel username="admin" intent={{ conversationId: STORED }} />);
    listIn();
    expect(await screen.findByRole("heading", { level: 2, name: "操作桌面" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 2, name: "整理相册" })).toBeNull();
  });

  it("keeps a prompt sent before the list is in where it was sent, though its conversation is made after", async () => {
    const OTHER = "20261021_100000_bbbbbb";
    const MADE = "20261021_110000_cccccc";
    let listIn = () => {};
    const listed = new Promise<void>((resolve) => {
      listIn = resolve;
    });
    let made: (session: unknown) => void = () => {};
    const making = new Promise<unknown>((resolve) => {
      made = resolve;
    });
    const before = client.request.getMockImplementation();
    client.request.mockImplementation(async (method: string) => {
      if (method === "session.create") return making;
      return before?.(method);
    });
    try {
      server.use(
        // Before assistantHandlers' list: within one server.use call the earlier handler answers.
        http.get("/api/v1/assistant/sessions", async ({ response }) => {
          await listed;
          return response(200).json({
            sessions: [
              assistantSession(OTHER, { title: "整理相册", messageCount: 2 }),
              assistantSession(STORED, { title: "操作桌面", messageCount: 2 }),
            ],
          });
        }),
        ...assistantHandlers({ messages: history }),
      );
      render(<AssistantPanel username="admin" intent={{ latest: true }} />);
      const user = userEvent.setup();
      await user.type(screen.getByRole("textbox"), "整理下载目录");
      await user.click(screen.getByRole("button", { name: "发送" }));
      await waitFor(() => expect(client.request).toHaveBeenCalledWith("session.create", expect.anything()));
      // The list comes before the gateway has made the prompt's conversation: the window stays with the prompt.
      listIn();
      expect(await screen.findByText("整理相册")).toBeInTheDocument();
      expect(screen.queryByRole("heading", { level: 2, name: "整理相册" })).toBeNull();
      await act(async () => made({ session_id: "live0002", stored_session_id: MADE }));
      expect(screen.queryByRole("heading", { level: 2, name: "整理相册" })).toBeNull();
      expect(screen.getByText("整理下载目录")).toBeInTheDocument();
    } finally {
      client.request.mockImplementation(before!);
    }
  });

  it("opens the conversation whose card waits, at its cards, from another conversation, the memory or the tasks", async () => {
    const OTHER = "20261021_100000_bbbbbb";
    const card: Approval = {
      requestId: "req-7",
      kind: "command",
      // Its turn ran in a window of its own: here only the conversation tells where it is.
      sessionId: "live0002",
      storedSessionId: STORED,
      status: "awaiting",
      createdAt: Date.now() / 1000,
      command: { text: "rm -rf 缓存" },
    };
    server.use(
      ...assistantHandlers({
        sessions: [
          assistantSession(STORED, { title: "操作桌面", messageCount: 2 }),
          assistantSession(OTHER, { title: "整理相册", messageCount: 2 }),
        ],
        messages: history,
        approvals: [card],
      }),
      // The memory and the tasks, whose pages it leaves: what they hold does not matter here.
      ...tasksHandlers([]),
      ...noticesHandlers().handlers,
      http.get("/api/v1/assistant/memory", () => HttpResponse.error()),
    );
    Element.prototype.scrollIntoView ??= function scrollIntoView() {};
    const scrolled = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => undefined);
    try {
      const view = render(<AssistantPanel username="admin" />);
      const user = userEvent.setup();
      const from: [string, () => Promise<void>][] = [
        ["another conversation", () => user.click(screen.getByText("整理相册"))],
        ["the memory", () => user.click(screen.getByRole("button", { name: /记忆/ }))],
        ["the tasks", () => user.click(screen.getByRole("button", { name: /定时任务/ }))],
      ];
      await screen.findByText("整理相册");
      for (const [where, go] of from) {
        await go();
        expect(screen.queryByRole("region", { name: "本对话中等你确认或回答的事" }), where).toBeNull();
        scrolled.mockClear();
        view.rerender(<AssistantPanel username="admin" intent={{ conversationId: STORED }} />);
        const cards = await screen.findByRole("region", { name: "本对话中等你确认或回答的事" });
        expect(within(cards).getByText("rm -rf 缓存"), where).toBeTruthy();
        await waitFor(() => expect(scrolled.mock.contexts, where).toContain(cards));
      }
    } finally {
      scrolled.mockRestore();
    }
  });

  it("moves the companion for the turns this window starts, and stops once the window closes", async () => {
    const card = (status: Approval["status"]): Approval => ({
      requestId: "req-9",
      sessionId: LIVE,
      storedSessionId: STORED,
      kind: "command",
      status,
      createdAt: Date.now() / 1000,
      command: { text: "rm -rf 缓存" },
    });
    // A turn driven from another device, and its card, are not this device's companion's.
    await open([card("awaiting")]);
    await emit("message.start");
    expect(shown()).toBeNull();
    await emit("message.complete", { status: "complete" });

    // This window sends the next prompt: it attaches as the conversation's browser first.
    const user = userEvent.setup();
    await user.type(screen.getByRole("textbox"), "清理缓存");
    await user.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() =>
      expect(client.request).toHaveBeenCalledWith("desktop.attach", expect.objectContaining({ session_id: LIVE })),
    );
    await emit("message.start");
    expect(shown()).toBe("thinking");
    expect(clip()).toBe("工作状态-思考冒泡");
    // Each step with the clip of what it does: looking at the desktop.
    await emit("tool.start", { tool_id: "call_1", name: "mcp__desktop__snapshot" });
    expect(shown()).toBe("working");
    expect(clip()).toBe("东张西望");
    await emit("anas.approval", card("awaiting"));
    expect(shown()).toBe("waiting");
    expect(clip()).toBe("工作状态-原地踱步张望");
    // Answered at the same step: the turn goes on with the card's clip, not the step's again from the start.
    await emit("anas.approval", card("approved"));
    expect(shown()).toBe("working");
    expect(clip()).toBe("工作状态-原地踱步张望");
    await emit("message.complete", { status: "complete" });
    expect(shown()).toBe("success");
    expect(clip()).toBe("放烟花");

    cleanup();
    expect(shown()).toBeNull();
  });

  it("reads the conversations again for a new one's name, unless it is closed first", async () => {
    await open();
    const requests = vi.spyOn(globalThis, "fetch");
    const lists = () =>
      requests.mock.calls.filter(([input]) =>
        new URL(input instanceof Request ? input.url : input, location.href).pathname.endsWith("/assistant/sessions"),
      ).length;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await emit("message.complete", { status: "complete" });
      expect(lists()).toBe(1);
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(lists()).toBe(2);

      await emit("message.complete", { status: "complete" });
      expect(lists()).toBe(3);
      cleanup();
      await vi.advanceTimersByTimeAsync(5000);
      expect(lists()).toBe(3);
    } finally {
      vi.useRealTimers();
      requests.mockRestore();
    }
  });

  it("does not move the companion for a conversation whose prompt from this window did not go in", async () => {
    await open();
    // The turn the conversation was running when it opened ends.
    await emit("message.complete", { status: "complete" });
    const answer = client.request.getMockImplementation();
    client.request.mockImplementation(async (method: string) => {
      if (method === "prompt.submit") throw new Error("busy");
      return answer?.(method);
    });
    try {
      const user = userEvent.setup();
      await user.type(screen.getByRole("textbox"), "清理缓存");
      await user.click(screen.getByRole("button", { name: "发送" }));
      expect(await screen.findByText("VNAS 暂时没有响应，请稍后再试")).toBeTruthy();
      expect(client.request).toHaveBeenCalledWith("desktop.attach", expect.objectContaining({ session_id: LIVE }));
      // A turn in the conversation from another device.
      await emit("message.start");
      expect(shown()).toBeNull();
    } finally {
      if (answer) client.request.mockImplementation(answer);
    }
  });

  it("carries out VNAS's commands to the companion and answers each one", async () => {
    await open();
    setCompanionReady(true);
    // The window started this turn (it attaches before every prompt, as the companion test above shows).
    startTurn(LIVE);
    const results = () => client.request.mock.calls.filter(([method]) => method === "companion.result");
    const command = (command_id: string, action: string, args: Record<string, unknown>) => ({
      command_id,
      action,
      args,
    });

    await emit(
      "anas.companion",
      command("c".repeat(32), "broadcast", {
        text: "照片整理好了",
        duration: 5000,
      }),
    );
    expect(companionState.read().pets.main.say.data).toEqual({
      text: "照片整理好了",
      duration: 5000,
      anim: true,
    });
    await waitFor(() =>
      expect(client.request).toHaveBeenCalledWith("companion.result", {
        session_id: LIVE,
        command_id: "c".repeat(32),
        ok: true,
        result: { status: "ok" },
      }),
    );

    // An animation is answered once it has played to its end.
    await emit("anas.companion", command("a".repeat(32), "anim", { name: "点击回应-元气挥手" }));
    const { playbackId } = companionState.read().pets.main.anim.data as {
      playbackId: string;
    };
    expect(results()).toHaveLength(1);
    companionPlayback.report(playbackId, "ended");
    await waitFor(() =>
      expect(client.request).toHaveBeenCalledWith("companion.result", {
        session_id: LIVE,
        command_id: "a".repeat(32),
        ok: true,
        result: { status: "ended", playbackId },
      }),
    );

    // Another conversation's command is answered, and refused; a malformed one is not answered at all.
    await act(async () => {
      for (const handler of handlers)
        handler({
          type: "anas.companion",
          session_id: "live0002",
          payload: command("b".repeat(32), "wake", {}),
        });
    });
    await waitFor(() =>
      expect(client.request).toHaveBeenCalledWith("companion.result", {
        session_id: "live0002",
        command_id: "b".repeat(32),
        ok: false,
        error: { reason: "not-controlling", message: expect.any(String) },
      }),
    );
    await emit("anas.companion", { action: "wake", args: {} });
    await emit("anas.companion", { command_id: "d".repeat(32), args: {} });
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(results()).toHaveLength(3);

    // A window that closes stops waiting on an animation and answers nothing, and the lock VNAS
    // took goes with it, as the product service can no longer release it.
    await emit("anas.companion", command("e".repeat(32), "anim", { name: "点击回应-元气挥手" }));
    await emit("anas.companion", command("f".repeat(32), "lock", {}));
    await waitFor(() => expect(results()).toHaveLength(4));
    expect(companionLock.locked("main")).toBe(true);
    cleanup();
    expect(companionPlayback.waiterCount()).toBe(0);
    expect(companionLock.locked("main")).toBe(false);
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(results()).toHaveLength(4);
  });

  it("carries out the desktop server's commands for the turns this window starts", async () => {
    await open();
    const calls = (name: string) => client.request.mock.calls.filter(([method]) => method === name).length;
    const answered = calls("desktop.result");
    const command = (command_id: string, action: string, args: Record<string, unknown>) => ({
      command_id,
      action,
      args,
    });
    const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

    // A window that did not send the turn's prompt is not its browser: the command is not its to run.
    await emit("anas.desktop", command("1".repeat(32), "snapshot", {}));
    await settle();
    expect(calls("desktop.result")).toBe(answered);

    // This window sends the next prompt: it attaches as the conversation's browser first.
    await emit("message.complete", { status: "complete" });
    const attached = calls("desktop.attach");
    const user = userEvent.setup();
    await user.type(screen.getByRole("textbox"), "打开相册");
    await user.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(calls("desktop.attach")).toBe(attached + 1));
    expect(client.request).toHaveBeenCalledWith("desktop.attach", {
      session_id: LIVE,
    });
    await settle();

    await emit("anas.desktop", command("2".repeat(32), "snapshot", {}));
    await waitFor(() =>
      expect(client.request).toHaveBeenCalledWith("desktop.result", {
        session_id: LIVE,
        command_id: "2".repeat(32),
        ok: true,
        result: { snapshot: expect.any(String) },
      }),
    );

    // What the page cannot do goes back as the tool's error, in words for the model.
    await emit("anas.desktop", command("3".repeat(32), "click", { ref: "e999" }));
    await waitFor(() =>
      expect(client.request).toHaveBeenCalledWith("desktop.result", {
        session_id: LIVE,
        command_id: "3".repeat(32),
        ok: false,
        error: { message: expect.stringContaining("e999") },
      }),
    );

    // A malformed command is not answered.
    await emit("anas.desktop", { action: "snapshot", args: {} });
    await settle();
    expect(calls("desktop.result")).toBe(answered + 2);

    // Steps take their turn: one the product service gave up on while it waited behind
    // another is not carried out and not answered, and the one after it is.
    await act(async () => {
      for (const [type, payload] of [
        ["anas.desktop", command("4".repeat(32), "snapshot", {})],
        ["anas.desktop", command("5".repeat(32), "snapshot", {})],
        ["anas.desktop.cancel", { command_id: "5".repeat(32) }],
        ["anas.desktop", command("6".repeat(32), "snapshot", {})],
      ] as const) {
        for (const handler of handlers) handler({ type, session_id: LIVE, payload });
      }
    });
    await waitFor(() => expect(calls("desktop.result")).toBe(answered + 4));
    const order = (client.request.mock.calls as unknown[][])
      .filter(([method]) => method === "desktop.result")
      .map(([, params]) => (params as { command_id: string }).command_id[0]);
    expect(order.slice(-2)).toEqual(["4", "6"]);
  });
});
