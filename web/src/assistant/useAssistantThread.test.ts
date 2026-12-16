import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { assistantHandlers } from "../test/handlers/assistant";
import { apiError, http, server } from "../test/server";
import type { SessionMessage } from "./hermes/types/hermes";
import type { AssistantGateway } from "./useAssistantGateway";
import { fromTranscript, useAssistantThread } from "./useAssistantThread";

// Two turns as Hermes stores them: the second with tool calls and no answer of
// its own, closed by Hermes's failed-turn notice.
const rows = [
  { id: 11, role: "user", content: "打开相册", timestamp: 1_760_000_000 },
  { id: 12, role: "assistant", content: "相册已经打开。", timestamp: 1_760_000_001 },
  { id: 13, role: "user", content: "再打开文件管理", timestamp: 1_760_000_010 },
  {
    id: 14,
    role: "assistant",
    content: "",
    timestamp: 1_760_000_011,
    tool_calls: [
      { id: "call_00_b", type: "function", function: { name: "mcp__desktop__click", arguments: '{"ref":"e2"}' } },
    ],
  },
  {
    id: 15,
    role: "tool",
    tool_call_id: "call_00_b",
    tool_name: "mcp__desktop__click",
    content: "ok",
    timestamp: 1_760_000_012,
  },
  { id: 16, role: "user", content: "继续", timestamp: 1_760_000_020 },
  { id: 17, role: "assistant", content: "文件管理也打开了。", timestamp: 1_760_000_021 },
] as SessionMessage[];

describe("a stored conversation", () => {
  it("keeps each message's id when the page Hermes serves starts later", () => {
    const whole = fromTranscript(rows);
    // Past 500 rows Hermes serves the latest ones: the oldest drop out of the page.
    const later = fromTranscript(rows.slice(2));
    const ids = (messages: typeof whole) => messages.map((message) => message.id);
    expect(ids(later)).toEqual(ids(whole).slice(2));
    expect(new Set(ids(whole)).size).toBe(whole.length);
  });
});

// openThread shows the conversation "s1" over a stand-in connection whose live
// session is "live1"; emit sends that session an event.
function openThread() {
  let listener: (event: unknown) => void = () => undefined;
  const client = {
    request: (method: string) => Promise.resolve(method === "session.resume" ? { session_id: "live1" } : {}),
    onEvent: (next: typeof listener) => {
      listener = next;
      return () => undefined;
    },
    on: () => () => undefined,
  };
  const gateway = { client, generation: 1, ready: true, problem: "" } as unknown as AssistantGateway;
  const callbacks = { onCreated: vi.fn(), onChanged: vi.fn() };
  const { result } = renderHook(() => useAssistantThread(gateway, "s1", callbacks));
  const emit = (type: string, payload: object = {}) => act(() => listener({ session_id: "live1", type, payload }));
  return { result, emit };
}

const shownTexts = (messages: ReturnType<typeof fromTranscript>) =>
  messages.map((message) => [
    message.role,
    message.parts.map((part) => (part.type === "text" ? part.text : part.type)).join(""),
  ]);

describe("a conversation on screen", () => {
  it("closes the reply at the end of its turn even when the history cannot be read again", async () => {
    server.use(...assistantHandlers());
    const { result, emit } = openThread();
    await waitFor(() => expect(result.current.liveId).toBe("live1"));
    await waitFor(() => expect(result.current.loading).toBe(false));
    server.use(
      http.get("/api/v1/assistant/sessions/{sessionId}/messages", ({ response }) =>
        response(503).json(apiError("assistant_unavailable")),
      ),
    );
    await act(() => result.current.send("你好"));
    emit("message.start");
    emit("message.delta", { text: "在的" });
    emit("message.complete", { status: "complete" });
    expect(result.current.running).toBe(false);
    expect(shownTexts(result.current.messages)).toEqual([
      ["user", "你好"],
      ["assistant", "在的"],
    ]);
    expect(result.current.messages[1].pending).toBe(false);
  });

  it("ignores the last turn's history when the next one has already loaded", async () => {
    server.use(...assistantHandlers());
    const { result, emit } = openThread();
    await waitFor(() => expect(result.current.liveId).toBe("live1"));
    await waitFor(() => expect(result.current.loading).toBe(false));
    let release: (messages: SessionMessage[]) => void = () => undefined;
    const older = new Promise<SessionMessage[]>((resolve) => {
      release = resolve;
    });
    const read = vi
      .spyOn(await import("./api"), "sessionMessages")
      .mockReturnValueOnce(older)
      .mockResolvedValueOnce([...rows.slice(0, 2), ...rows.slice(-2)]);
    try {
      for (const question of ["打开相册", "再打开文件管理"]) {
        await act(() => result.current.send(question));
        emit("message.complete", { status: "complete" });
      }
      await waitFor(() => expect(result.current.messages.at(-1)?.id).toBe("row-17"));
      const current = result.current.messages;
      await act(async () => {
        release(rows.slice(0, 2));
        await older;
      });
      expect(result.current.messages).toEqual(current);
    } finally {
      read.mockRestore();
    }
  });

  it("keeps a message sent while the history of the last turn is still being read", async () => {
    server.use(...assistantHandlers());
    const { result, emit } = openThread();
    await waitFor(() => expect(result.current.liveId).toBe("live1"));
    await waitFor(() => expect(result.current.loading).toBe(false));
    let answer: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    let reads = 0;
    server.use(
      http.get("/api/v1/assistant/sessions/{sessionId}/messages", async ({ response }) => {
        reads += 1;
        await held;
        return response(200).json({ messages: rows.slice(0, 2) as never });
      }),
    );
    await act(() => result.current.send("打开相册"));
    emit("message.delta", { text: "相册已经打开。" });
    emit("message.complete", { status: "complete" });
    await waitFor(() => expect(reads).toBe(1));
    await act(() => result.current.send("再打开文件管理"));
    await act(async () => answer());
    await waitFor(() => expect(result.current.messages[0].id).toBe("row-11"));
    expect(shownTexts(result.current.messages)).toEqual([
      ["user", "打开相册"],
      ["assistant", "相册已经打开。"],
      ["user", "再打开文件管理"],
      ["assistant", ""],
    ]);
    expect(result.current.running).toBe(true);
  });
});
