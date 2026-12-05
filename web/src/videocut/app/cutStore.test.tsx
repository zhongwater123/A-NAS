import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it } from "vitest";

import { http, server } from "../../test/server";
import { VenusFake } from "../mocks/fake";
import { videocutHandlers } from "../mocks/handlers";
import { messages } from "../ui/messages";
import { CutProvider, createCutStore, select } from "./cutStore";
import { useAssistant } from "./features";

let fake: VenusFake;
beforeEach(() => {
  fake = new VenusFake();
  server.use(...videocutHandlers(fake, http));
});

describe("the film page's shared state", () => {
  it("turns the inspector to 分镜 on selecting a shot, and to 助手 on taking it away", () => {
    const store = createCutStore({ mode: "ready" });
    store.set(select(4));
    expect(store.get()).toMatchObject({ selectedSlot: 4, inspectorTab: "shot" });
    // A tab alone keeps the selection.
    store.set({ inspectorTab: "assistant" });
    expect(store.get()).toMatchObject({ selectedSlot: 4, inspectorTab: "assistant" });
    store.set(select(null));
    expect(store.get()).toMatchObject({ selectedSlot: null, inspectorTab: "assistant" });
  });

  it("keeps the conversation with the assistant, even once its panel is gone", async () => {
    const workId = fake.made("k", [
      { name: "a.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
    ]).id;
    const store = createCutStore({ mode: "ready" });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={new QueryClient()}>
        <CutProvider store={store}>{children}</CutProvider>
      </QueryClientProvider>
    );
    const panel = renderHook(() => useAssistant(workId), { wrapper });
    let sent: Promise<unknown> = Promise.resolve();
    act(() => {
      sent = panel.result.current.send({ text: "找一段海", slot: 2 });
    });
    // The member turns to 分镜 before the reply comes: the panel goes.
    panel.unmount();
    await act(() => sent);
    const [said, reply] = store.get().chat;
    expect(said).toEqual({ from: "member", text: "找一段海", slot: 2 });
    expect(reply).toMatchObject({ from: "assistant", reply: { kind: "results" } });
  });

  it("leaves why in the conversation when the assistant could not answer", async () => {
    const workId = fake.made("k2", [
      { name: "b.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
    ]).id;
    server.use(
      http.post("/api/v1/videocut/projects/{projectId}/assistant", ({ response }) =>
        response(503).json({ error: { code: "videocut_unavailable", message: "x" } }),
      ),
    );
    const store = createCutStore({ mode: "ready" });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={new QueryClient()}>
        <CutProvider store={store}>{children}</CutProvider>
      </QueryClientProvider>
    );
    const panel = renderHook(() => useAssistant(workId), { wrapper });
    let sent: Promise<unknown> = Promise.resolve();
    act(() => {
      sent = panel.result.current.send({ text: "找一段海" });
    });
    // The panel is gone before the answer: the failure is still told in the conversation.
    panel.unmount();
    await act(() => expect(sent).rejects.toBeInstanceOf(Error));
    expect(store.get().chat).toEqual([
      { from: "member", text: "找一段海" },
      { from: "assistant", failed: messages.chat.failed },
    ]);
  });
});
