import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { HttpResponse } from "msw";
import type { ReactNode } from "react";
import { expect, it } from "vitest";

import { http, server } from "../../test/server";
import type { Timeline } from "../api/client";
import { VenusFake } from "../mocks/fake";
import { messages } from "../ui/messages";
import { ToastProvider } from "../ui/Toast";
import { CutProvider, createCutStore } from "./cutStore";
import { projectSongURL } from "./media";
import { useFollowSelection, usePlayerMedia } from "./player";
import { keys } from "./works";

const shot = (slot: number) => ({
  slot,
  part: 1,
  start: (slot - 1) * 2,
  end: slot * 2,
  beat: `a/${slot}`,
  assetId: "a",
  from: 0,
  to: 2,
  speed: 1,
  anchor: false,
  fitted: false,
});

it("moves the playhead to a shot when it is selected, and not again when the film changes", () => {
  const client = new QueryClient();
  const timeline = { revision: 1, duration: 10, parts: [], shots: [1, 2, 3, 4, 5].map(shot), canUndo: false };
  client.setQueryData(keys.timeline("w"), timeline as unknown as Timeline);
  const store = createCutStore({ mode: "ready" });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <CutProvider store={store}>{children}</CutProvider>
    </QueryClientProvider>
  );
  renderHook(() => useFollowSelection("w"), { wrapper });
  act(() => store.set({ selectedSlot: 3 }));
  expect(store.get().playhead).toBe(4);
  // An edit plays again from another shot, and the timeline changes.
  act(() => {
    store.set({ playhead: 8 });
    client.setQueryData(keys.timeline("w"), {
      ...timeline,
      revision: 2,
      shots: [...timeline.shots],
    } as unknown as Timeline);
  });
  expect(store.get().playhead).toBe(8);
});

it.each([
  { songStatus: "unusable", failure: null, message: messages.originalSongUnavailable },
  { songStatus: "ready", failure: { code: "song_unusable", status: 422 }, message: messages.originalSongUnavailable },
  { songStatus: "ready", failure: { code: "internal", status: 500 }, message: messages.songFailed },
] as const)(
  "shows $message for song status $songStatus and structure failure $failure",
  async ({ songStatus, failure, message }) => {
    const fake = new VenusFake();
    const made = fake.made("k", [
      { name: "a.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
    ]);
    const structure = fake.songStructure(made.id);
    const work = { ...made, settings: { ...made.settings, song: { ...structure.song, status: songStatus } } };
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    client.setQueryData(keys.work(work.id), work);
    client.setQueryData(keys.timeline(work.id), { ...fake.timeline(work.id), shots: [] });
    client.setQueryData(keys.imported(work.id), []);
    server.use(http.get("/api/v1/videocut/projects/{projectId}", ({ response }) => response(200).json(work)));
    if (failure) {
      server.use(
        http.get("/api/v1/videocut/projects/{projectId}/song", () =>
          HttpResponse.json({ error: { code: failure.code, message: failure.code } }, { status: failure.status }),
        ),
      );
    } else {
      client.setQueryData(keys.song(work.id), structure);
    }
    const store = createCutStore({ mode: "ready" });
    const Media = () => {
      const { audio, pictures } = usePlayerMedia(work.id);
      return (
        <>
          <audio ref={audio} />
          {pictures.map((picture, index) => (
            <video key={index} ref={picture} />
          ))}
        </>
      );
    };
    const { container } = render(
      <QueryClientProvider client={client}>
        <ToastProvider>
          <CutProvider store={store}>
            <Media />
          </CutProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );
    const audio = container.querySelector("audio");
    if (!audio) throw new Error("no player audio");
    await waitFor(() => expect(audio).toHaveAttribute("src", projectSongURL(work.id)));
    fireEvent.error(audio);
    expect(screen.getByText(message)).toBeVisible();
  },
);
