import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { http, server } from "../../test/server";
import { VenusFake } from "../mocks/fake";
import { videocutHandlers } from "../mocks/handlers";
import { messages } from "../ui/messages";
import { CutProvider, createCutStore, select } from "./cutStore";
import { useAssistant, useAssistantLeave, useAssistantWarm, useKeepAssistantWarm, WARM_AGAIN } from "./features";
import { ShownProvider } from "./shown";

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

  it("names each opening of the page anew, as the contract's VideoCutAssistantConversationId", () => {
    const first = createCutStore().get().opening;
    expect(first).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(createCutStore().get().opening).not.toBe(first);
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
    // The panel is gone before the answer: the failure is still told in the
    // conversation, a 503 as 搜索暂不可用 (#952 P2-2).
    panel.unmount();
    await act(() => expect(sent).rejects.toBeInstanceOf(Error));
    expect(store.get().chat).toEqual([
      { from: "member", text: "找一段海" },
      { from: "assistant", failed: messages.chat.searchUnavailable },
    ]);
  });

  it("asks every sentence of one opening of the page as one conversation, and says when the page leaves it", async () => {
    const workId = fake.made("k3", [
      { name: "c.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
    ]).id;
    const named: unknown[] = [];
    server.use(
      http.post("/api/v1/videocut/projects/{projectId}/assistant", async ({ params, request, response }) => {
        const body = await request.json();
        named.push(body.conversationId);
        return response(200).json(fake.ask(params.projectId, body.text, body.slot));
      }),
    );
    const store = createCutStore({ mode: "ready" });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={new QueryClient()}>
        <CutProvider store={store}>{children}</CutProvider>
      </QueryClientProvider>
    );
    const page = renderHook(
      () => {
        useAssistantLeave(workId);
        return useAssistant(workId);
      },
      { wrapper },
    );
    await act(() => page.result.current.send({ text: "撤销" }));
    await act(() => page.result.current.send({ text: "找一段海" }));
    expect(named).toEqual([store.get().opening, store.get().opening]);
    expect(fake.left).toEqual([]);
    page.unmount();
    await vi.waitFor(() => expect(fake.left).toEqual([store.get().opening]));
  });

  it("says nothing on leaving when no sentence was sent, and says it when the tab closes", async () => {
    const workId = fake.made("k4", [
      { name: "d.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
    ]).id;
    const store = createCutStore({ mode: "ready" });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={new QueryClient()}>
        <CutProvider store={store}>{children}</CutProvider>
      </QueryClientProvider>
    );
    const quiet = renderHook(() => useAssistantLeave(workId), { wrapper });
    quiet.unmount();
    const page = renderHook(
      () => {
        useAssistantLeave(workId);
        return useAssistant(workId);
      },
      { wrapper },
    );
    await act(() => page.result.current.send({ text: "撤销" }));
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(fake.left).toEqual([store.get().opening]));
    // Leaving after it says so again, which the server takes as the same.
    page.unmount();
    await vi.waitFor(() => expect(fake.left).toHaveLength(2));
  });

  it("reaches the model ahead once a half minute at most, and leaves a warmed opening though nothing was asked", async () => {
    const workId = fake.made("k6", [
      { name: "f.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
    ]).id;
    const store = createCutStore({ mode: "ready" });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <CutProvider store={store}>{children}</CutProvider>
      </QueryClientProvider>
    );
    const page = renderHook(
      () => {
        useAssistantLeave(workId);
        return useAssistantWarm(workId);
      },
      { wrapper },
    );
    await vi.waitFor(() => expect(fake.warmed).toEqual([store.get().opening]));
    // The box focused within the half minute: answered already.
    act(() => page.result.current());
    await new Promise((settled) => setTimeout(settled, 20));
    expect(fake.warmed).toHaveLength(1);
    page.unmount();
    await vi.waitFor(() => expect(fake.left).toEqual([store.get().opening]));
  });

  it("tries the warm-up again when the box is focused after one failed (#963 review)", async () => {
    const workId = fake.made("k8", [
      { name: "h.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
    ]).id;
    let refused = 1;
    server.use(
      http.put("/api/v1/videocut/projects/{projectId}/assistant/conversations/{conversationId}", ({ response }) =>
        refused-- > 0 ? response(503).json({ error: { code: "videocut_unavailable", message: "x" } }) : undefined,
      ),
    );
    const store = createCutStore({ mode: "ready" });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <CutProvider store={store}>{children}</CutProvider>
      </QueryClientProvider>
    );
    const page = renderHook(() => useAssistantWarm(workId), { wrapper });
    await vi.waitFor(() => expect(refused).toBe(0));
    expect(fake.warmed).toEqual([]);
    act(() => page.result.current());
    await vi.waitFor(() => expect(fake.warmed).toEqual([store.get().opening]));
    page.unmount();
  });

  it("keeps the model warm while the film page is shown, and not before the film is made", async () => {
    const workId = fake.made("k7", [
      { name: "g.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
    ]).id;
    const store = createCutStore({ mode: "ready" });
    // One client for the page: the wrapper renders again with the hook.
    const client = new QueryClient();
    let shown = true;
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <ShownProvider value={shown}>
          <CutProvider store={store}>{children}</CutProvider>
        </ShownProvider>
      </QueryClientProvider>
    );
    const page = renderHook(({ made }) => useKeepAssistantWarm(workId, made), {
      wrapper,
      initialProps: { made: false },
    });
    expect(fake.warmed).toEqual([]);
    page.rerender({ made: true });
    await vi.waitFor(() => expect(fake.warmed).toHaveLength(1));
    // The tab shown again past the half minute reaches it again.
    const later = Date.now() + WARM_AGAIN + 1;
    vi.spyOn(Date, "now").mockReturnValue(later);
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await vi.waitFor(() => expect(fake.warmed).toHaveLength(2));
    // The 剪辑中心 window minimized: the tab shown again reaches nothing
    // (#963 review).
    shown = false;
    page.rerender({ made: true });
    vi.spyOn(Date, "now").mockReturnValue(later + WARM_AGAIN + 1);
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await new Promise((settled) => setTimeout(settled, 50));
    expect(fake.warmed).toHaveLength(2);
    focusManager.setFocused(undefined);
    page.unmount();
  });

  it("names the opening anew when the browser shows a page it kept, so its next sentence begins another conversation", async () => {
    const workId = fake.made("k5", [
      { name: "e.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
    ]).id;
    const named: unknown[] = [];
    server.use(
      http.post("/api/v1/videocut/projects/{projectId}/assistant", async ({ params, request, response }) => {
        const body = await request.json();
        named.push(body.conversationId);
        return response(200).json(fake.ask(params.projectId, body.text, body.slot));
      }),
    );
    const store = createCutStore({ mode: "ready" });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={new QueryClient()}>
        <CutProvider store={store}>{children}</CutProvider>
      </QueryClientProvider>
    );
    const page = renderHook(
      () => {
        useAssistantLeave(workId);
        return useAssistant(workId);
      },
      { wrapper },
    );
    await act(() => page.result.current.send({ text: "撤销" }));
    const first = store.get().opening;
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    await vi.waitFor(() => expect(fake.left).toEqual([first]));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    expect(store.get().opening).not.toBe(first);
    await act(() => page.result.current.send({ text: "找一段海" }));
    expect(named).toEqual([first, store.get().opening]);
  });
});
