import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../../../test/resizeObserver";

import { http, server } from "../../../test/server";
import { VenusFake } from "../../mocks/fake";
import { videocutHandlers } from "../../mocks/handlers";
import { venusUpload } from "../../model/venusUpload";
import { messages as m } from "../../ui/messages";
import { filmText as t } from "../../ui/messages/refine";
import { VideoCutPanel } from "../../VideoCutPanel";

afterEach(() => vi.restoreAllMocks());

it("holds the last progress offline, reconnects to the same task once and waits for its first frame", async () => {
  const fake = new VenusFake({ advanceOnRead: false });
  server.use(...videocutHandlers(fake, http));
  const { project } = fake.create("draft", [
    { name: "snow.mp4", size: 100, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
  ]);
  fake.generate(project.id, "start");
  fake.step(project.id);
  expect(fake.step(project.id).progress.percent).toBe(50);
  render(<VideoCutPanel poll={60_000} />);
  await userEvent.click(await screen.findByRole("button", { name: project.name }));
  const progress = await screen.findByRole("progressbar", { name: t.generating });
  expect(progress).toHaveAttribute("aria-valuenow", "50");
  expect(screen.getByText(t.eta(30))).toBeInTheDocument();

  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  fireEvent(window, new Event("offline"));
  expect(screen.queryByText(t.eta(30))).toBeNull();
  const retry = await screen.findByRole("button", { name: t.reconnect });
  expect(screen.getByRole("button", { name: t.works })).toBeEnabled();
  await userEvent.click(retry);
  expect(await screen.findByText(t.retry)).toBeInTheDocument();
  expect(progress).toHaveAttribute("aria-valuenow", "50");
  expect(screen.queryByRole("button", { name: t.again })).toBeNull();

  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const read = vi.fn();
  server.use(
    http.get("/api/v1/videocut/projects/{projectId}", async ({ params, response }) => {
      read(params.projectId);
      await held;
      return response(200).json(fake.step(params.projectId));
    }),
  );
  online.mockReturnValue(true);
  fireEvent(window, new Event("online"));
  await userEvent.click(retry);
  expect(await screen.findByRole("button", { name: t.connecting })).toBeDisabled();
  await userEvent.click(retry);
  await waitFor(() => expect(read).toHaveBeenCalledWith(project.id));
  release();
  const first = await waitFor(() => {
    const frame = document.querySelector<HTMLVideoElement>('video[data-front="true"][src]');
    if (!frame) throw new Error("No first frame");
    return frame;
  });
  expect(read).toHaveBeenCalledOnce();
  expect(screen.getAllByRole("progressbar")).toHaveLength(1);
  expect(screen.queryByRole("region", { name: m.player })).toBeNull();
  expect(screen.queryByText(m.generated)).toBeNull();
  expect(screen.queryByText(t.eta(30))).toBeNull();
  Object.defineProperty(first, "readyState", { value: 4 });
  fireEvent.loadedData(first);
  expect(await screen.findByRole("region", { name: m.player })).toBeInTheDocument();
  expect(screen.queryByRole("progressbar", { name: t.generating })).toBeNull();
  expect(await screen.findByText(m.generated)).toBeInTheDocument();
});

it("says what is being done now", async () => {
  const fake = new VenusFake({ advanceOnRead: false });
  server.use(...videocutHandlers(fake, http));
  const { project } = fake.create("draft", [
    { name: "snow.mp4", size: 100, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
  ]);
  fake.generate(project.id, "start");
  fake.step(project.id);
  delete fake.project(project.id).progress.stage;
  render(<VideoCutPanel poll={20} />);
  await userEvent.click(await screen.findByRole("button", { name: project.name }));
  expect(await screen.findByText(t.generating)).toBeInTheDocument();
  for (const stage of ["picking", "planning", "arranging"] as const) {
    fake.project(project.id).progress.stage = stage;
    expect(await screen.findByText(m.makingStage[stage])).toBeInTheDocument();
  }
});

describe("while this tab uploads", () => {
  // The desktop's upload stands in: what it is doing is the test's to say.
  // Its snapshot stays the same object until it changes, as the real one's.
  async function openUploading(failure?: { message: string }) {
    const fake = new VenusFake({ advanceOnRead: false });
    server.use(...videocutHandlers(fake, http));
    const { project } = fake.create("draft", [
      { name: "snow.mp4", size: 100, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
    ]);
    fake.generate(project.id, "start");
    expect(fake.project(project.id).state).toBe("uploading");
    let snapshot = { [project.id]: { files: 1, given: 0, missing: 0, failure } };
    const listeners = new Set<() => void>();
    vi.spyOn(venusUpload, "start").mockImplementation(() => undefined);
    vi.spyOn(venusUpload, "getSnapshot").mockImplementation(() => snapshot);
    vi.spyOn(venusUpload, "subscribe").mockImplementation((listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    });
    const say = (next?: { message: string }) => {
      snapshot = { [project.id]: { files: 1, given: 0, missing: 0, failure: next } };
      for (const listener of listeners) listener();
    };
    render(<VideoCutPanel poll={60_000} />);
    await userEvent.click(await screen.findByRole("button", { name: project.name }));
    await screen.findByText(t.stay);
    return { project, say };
  }
  const closes = () => window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

  it("asks before leaving, stays on 留在此页, and leaves the upload to go on later on 仍要离开", async () => {
    const leave = vi.spyOn(venusUpload, "leave").mockResolvedValue(undefined);
    const { project } = await openUploading();
    expect(closes()).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: m.back }));
    expect(await screen.findByText(t.leaveCopy)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: t.stayHere }));
    expect(screen.queryByText(t.leaveCopy)).toBeNull();
    expect(screen.getByText(t.stay)).toBeInTheDocument();
    expect(leave).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: m.back }));
    await userEvent.click(await screen.findByRole("button", { name: t.leaveNow }));
    expect(leave).toHaveBeenCalledExactlyOnceWith(project.id);
    expect(await screen.findByRole("button", { name: project.name })).toBeInTheDocument();
    expect(screen.queryByText(t.stay)).toBeNull();
    expect(closes()).toBe(true);
  });

  it("says an upload that failed is paused, and 重试 tries it again until it goes on", async () => {
    const { project, say } = await openUploading({ message: "offline" });
    const again = vi.spyOn(venusUpload, "retry").mockResolvedValue(undefined);
    expect(screen.getByText(t.offlineUpload)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: m.retry }));
    await waitFor(() => expect(again).toHaveBeenCalledExactlyOnceWith(project.id));
    expect(screen.getByText(t.offlineUpload)).toBeInTheDocument();
    again.mockImplementation(async () => act(() => say()));
    await userEvent.click(await screen.findByRole("button", { name: m.retry }));
    await waitFor(() => expect(screen.queryByText(t.offlineUpload)).toBeNull());
    expect(screen.queryByRole("button", { name: m.retry })).toBeNull();
    expect(again).toHaveBeenCalledTimes(2);
  });
});
