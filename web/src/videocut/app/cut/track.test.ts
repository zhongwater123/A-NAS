import { act, cleanup, renderHook } from "@testing-library/react";
import { http as anyRequest, HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";

import { setSession } from "../../../api/client";
import { session } from "../../../test/fixtures";
import { server } from "../../../test/server";
import type { AssistantReply, Edit, PageEvent, Project } from "../../api/client";
import { VenusFake } from "../../mocks/fake";
import {
  exportEnded,
  exportStarted,
  HEARTBEAT_EVERY,
  KEEP_AT_MOST,
  LEAVING_BUDGET,
  RESEND_AT_ONCE,
  SEND_AT,
  SEND_WITHIN,
  trackPick,
  trackProjectEvent,
  trackSearch,
  trackShot,
} from "../../model/track";
import { useTracking } from "./track";

// How the film page's events are sent (app/cut/track.ts; the user's decisions
// of 12-05): when, in what batches, and what is sent again.
interface Sent {
  key: string;
  events: PageEvent[];
}
let sent: Sent[];
// keepalive is whether each request to events, as fetched, keeps alive: the
// stand-in's server does not see it.
let fetched: MockInstance<typeof fetch>;
const keepalive = () =>
  fetched.mock.calls
    .map(([input]) => input)
    .filter((input): input is Request => input instanceof Request && input.url.endsWith("/events"))
    .map((request) => request.keepalive);
let answered: number;
let status: number;
let hidden: boolean;
let made = 0;
let base: Project;

const names = () => sent.flatMap((batch) => batch.events.map((event) => event.name));
// beats is the batches with a heartbeat, as the stand-in's server took them.
// Two requests sent in one step of the clock may be taken in either order,
// so a test finds a batch by what it carries, not by its place in sent.
const beats = () => sent.filter((batch) => batch.events.some((event) => event.name === "heartbeat"));
const count = () => void (answered += 1);
// The real clock, taken before the fake one replaces it: sending lets what
// follows an answer run without moving the fake clock.
const realSetTimeout = globalThis.setTimeout;

beforeEach(() => {
  // Only the fake clock moves: the seconds a heartbeat or a leave counts are
  // the ones the test waited, however busy the machine.
  vi.useFakeTimers();
  sent = [];
  answered = 0;
  status = 204;
  hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  base = new VenusFake().made("k", [
    { name: "a.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 8 },
  ]);
  server.use(
    anyRequest.post(`${window.location.origin}/api/v1/videocut/projects/:projectId/events`, async ({ request }) => {
      const body = (await request.json()) as { requestKey: string; events: PageEvent[] };
      sent.push({ key: body.requestKey, events: body.events });
      return status === 204
        ? new HttpResponse(null, { status })
        : HttpResponse.json({ error: { code: "x", message: "x" } }, { status });
    }),
  );
  server.events.on("response:mocked", count);
  fetched = vi.spyOn(globalThis, "fetch");
});

afterEach(async () => {
  // Leave the page here, while this test's clock, spies and handler hold:
  // setup.ts's cleanup runs after this hook (hooks run as a stack), and the
  // leave it sends would reach the next test's handler.
  cleanup();
  await sending(fetched.mock.calls.length);
  server.events.removeListener("response:mocked", count);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// open shows a work's film page: a work of its own for each test, as what
// failed to send stays with the work in this tab.
function open() {
  made += 1;
  const work = { ...base, id: `work-${made}` };
  return { work, view: renderHook(() => useTracking(work)) };
}

// wait moves the clock on; sending waits until n requests were answered,
// and their answers handled: every fetch settled, then what follows it.
// (vi.waitFor moves the fake clock 50 ms each time it looks.)
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
async function sending(n: number) {
  await vi.waitFor(() => expect(answered).toBeGreaterThanOrEqual(n));
  await vi.waitFor(() =>
    expect(fetched.mock.settledResults.every((result) => result.type !== "incomplete")).toBe(true),
  );
  await act(() => new Promise((resolve) => realSetTimeout(resolve, 0)));
}
const edit = (slot: number): Edit => ({ kind: "remove", slot });
// seconds is a heartbeat's or a leave's seconds. Only the fake clock moves,
// but vi.waitFor moves it a little as it waits for the answers: about says
// they are the seconds the test waited, or up to 1.5 more.
const seconds = (event: PageEvent | undefined) => Number(event?.data?.seconds);
function about(event: PageEvent | undefined, waited: number) {
  expect(seconds(event)).toBeGreaterThanOrEqual(waited);
  expect(seconds(event)).toBeLessThan(waited + 1.5);
}

describe("sending the film page's events", () => {
  it("sends an event within 2 seconds, and at once when 50 wait", async () => {
    const { work } = open();
    await wait(SEND_WITHIN - 500);
    expect(sent).toHaveLength(0);
    await wait(500);
    await sending(1);
    expect(names()).toEqual(["page.enter"]);

    for (let i = 0; i < SEND_AT; i++) trackShot(work.id, edit(1));
    await sending(2);
    expect(sent[1].events).toHaveLength(SEND_AT);
    expect(keepalive()).toEqual([false, false]);
  });

  it("keeps a heartbeat every 30 seconds while the page shows, and sends what is left when it is hidden", async () => {
    open();
    await wait(HEARTBEAT_EVERY);
    await sending(2);
    // page.enter (sent at 2 seconds) and the heartbeat go in requests of
    // their own, taken in either order.
    expect(names().sort()).toEqual(["heartbeat", "page.enter"]);
    expect(beats().map((batch) => batch.events.map((e) => e.name))).toEqual([["heartbeat"]]);
    about(beats()[0].events[0], 30);

    await wait(10_000);
    hidden = true;
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    await sending(3);
    // The 10 seconds shown, sent as a closing tab sends.
    expect(beats()[1]).toMatchObject({ events: [{ name: "heartbeat" }] });
    about(beats()[1].events[0], 10);
    expect(keepalive()).toEqual([false, false, true]);

    // Hidden, no heartbeat.
    await wait(HEARTBEAT_EVERY * 2);
    expect(sent).toHaveLength(3);
    hidden = false;
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    await wait(HEARTBEAT_EVERY);
    await sending(4);
    // The heartbeats keep their time: the first after it shows again counts
    // only the seconds shown since.
    expect(beats()[2].events.map((e) => e.name)).toEqual(["heartbeat"]);
    expect(seconds(beats()[2].events[0])).toBeGreaterThan(0);
    expect(seconds(beats()[2].events[0])).toBeLessThan(30);
  });

  it("says when the page was left, with the seconds it showed, and sends it with keepalive", async () => {
    const { view } = open();
    await wait(5_000);
    await sending(1);
    view.unmount();
    await sending(2);
    expect(sent[1]).toMatchObject({
      events: [{ name: "heartbeat" }, { name: "page.leave", data: { page: "cut" } }],
    });
    for (const event of sent[1].events) about(event, 5);
    expect(keepalive()).toEqual([false, true]);
  });

  it("leaving, sends only the newest 60 KiB with keepalive, and the rest when the page opens again", async () => {
    const { work, view } = open();
    // 45 events of 500 characters each, about 70 KiB, all waiting as the page closes.
    const long = (slot: number) => ({ kind: "remove", slot, note: "长".repeat(500) }) as unknown as Edit;
    for (let slot = 1; slot <= 45; slot++) trackShot(work.id, long(slot));
    view.unmount();
    // Closing may send more than one request, all at once (each fetched a few
    // microtasks later): once one is answered all were fetched, so wait for
    // them all, taken in any order.
    await sending(1);
    await sending(fetched.mock.calls.length);
    const closing = [...sent];
    expect(keepalive().every(Boolean)).toBe(true);
    const size = closing.reduce((sum, batch) => sum + new TextEncoder().encode(JSON.stringify(batch)).length, 0);
    expect(size).toBeLessThanOrEqual(LEAVING_BUDGET);
    // The newest go first: the leave is among them.
    expect(closing.flatMap((batch) => batch.events.map((e) => e.name))).toContain("page.leave");

    renderHook(() => useTracking(work));
    await wait(SEND_WITHIN);
    await vi.waitFor(() => {
      const slots = sent.flatMap((batch) => batch.events.map((e) => e.data?.slot)).filter((s) => s !== undefined);
      expect([...slots].sort((a, b) => Number(a) - Number(b))).toEqual(Array.from({ length: 45 }, (_, i) => i + 1));
    });
  });

  it("leaves with the tab (pagehide), and comes back with it from the browser's cache (pageshow)", async () => {
    open();
    await wait(SEND_WITHIN);
    await sending(1);
    act(() => void window.dispatchEvent(new Event("pagehide")));
    await sending(2);
    // The seconds shown since the last heartbeat go with the leave.
    expect(names()).toEqual(["page.enter", "heartbeat", "page.leave"]);
    act(() => void window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true })));
    await wait(SEND_WITHIN);
    await sending(3);
    expect(names()).toEqual(["page.enter", "heartbeat", "page.leave", "page.enter"]);
  });

  it.each([503, 429])("sends again with the same key what failed for a busy server (%i)", async (answer) => {
    const { work } = open();
    status = answer;
    await wait(SEND_WITHIN);
    await sending(1);
    status = 204;
    trackShot(work.id, edit(2));
    await wait(SEND_WITHIN);
    await sending(fetched.mock.calls.length);
    const [failed] = sent;
    const tries = () => sent.filter((batch) => batch.key === failed.key);
    // A busy server's batch goes with the next send; after too many (429),
    // not before the next heartbeat, though the new event goes at once.
    expect(tries()).toHaveLength(answer === 429 ? 1 : 2);
    expect(sent.find((batch) => batch.key !== failed.key)?.events.map((e) => e.name)).toEqual(["shot.remove"]);
    await wait(HEARTBEAT_EVERY);
    await sending(fetched.mock.calls.length);
    expect(tries()).toHaveLength(2);
    expect(tries()[1]).toEqual(failed);
  });

  it("keeps to a few requests a send while the server says too many (429), and loses nothing (#877)", async () => {
    const { work } = open();
    status = 429;
    // Five minutes of a member's work, an operation every 3 seconds, every
    // request answered too many: each failed batch waits.
    const operations = 100;
    const sends: number[] = [];
    for (let slot = 1; slot <= operations; slot++) {
      const before = fetched.mock.calls.length;
      trackShot(work.id, edit(slot));
      await wait(3_000);
      await sending(fetched.mock.calls.length);
      sends.push(fetched.mock.calls.length - before);
    }
    // A step sends at most twice (the operation's send, and a heartbeat's),
    // each its new batch and at most RESEND_AT_ONCE of those that failed.
    const most = 2 * (1 + RESEND_AT_ONCE);
    expect(Math.max(...sends)).toBeLessThanOrEqual(most);
    // Sending every failed batch each time made thousands; after a 429 only
    // a heartbeat takes failed ones again, so it is about one a step.
    const beats = Math.ceil((operations * 3_000) / HEARTBEAT_EVERY);
    expect(fetched.mock.calls.length).toBeLessThanOrEqual(2 * (operations + beats * (1 + RESEND_AT_ONCE)));

    // Taken again, the member still working: all of it arrives, a few at a time.
    status = 204;
    const refused = sent.length;
    for (let slot = 1_001; slot <= 1_000 + operations; slot++) {
      const before = fetched.mock.calls.length;
      trackShot(work.id, edit(slot));
      await wait(3_000);
      await sending(fetched.mock.calls.length);
      expect(fetched.mock.calls.length - before).toBeLessThanOrEqual(most);
    }
    // Every request since was taken (204).
    const taken = new Set(sent.slice(refused).flatMap((batch) => batch.events.map((e) => e.data?.slot)));
    for (let slot = 1; slot <= operations; slot++) expect(taken).toContain(slot);
  });

  it.each([501, 400, 403])("drops what the server answers %i to, unsaid", async (answer) => {
    const { work } = open();
    status = answer;
    await wait(SEND_WITHIN);
    await sending(1);
    status = 204;
    trackShot(work.id, edit(2));
    await wait(SEND_WITHIN);
    await sending(2);
    expect(sent.map((batch) => batch.events.map((e) => e.name))).toEqual([["page.enter"], ["shot.remove"]]);
  });

  it("keeps at most 500 events to send again, the oldest dropped first, 100 to a request", async () => {
    const { work } = open();
    status = 503;
    for (let i = 0; i < 12; i++) {
      for (let n = 0; n < SEND_AT; n++) trackShot(work.id, edit(i * SEND_AT + n + 1));
      await sending(i + 1);
    }
    status = 204;
    sent = [];
    trackShot(work.id, edit(9_999));
    await wait(SEND_WITHIN);
    // The new batch and the oldest failed go first, the rest a few at a time
    // with the heartbeats that follow.
    await vi.waitFor(() => expect(sent.some((batch) => batch.events.some((e) => e.data?.slot === 9_999))).toBe(true));
    for (let beat = 0; beat < Math.ceil(KEEP_AT_MOST / SEND_AT / RESEND_AT_ONCE); beat++) {
      await sending(fetched.mock.calls.length);
      await wait(HEARTBEAT_EVERY);
    }
    await sending(fetched.mock.calls.length);
    const slots = sent.flatMap((batch) => batch.events.map((e) => e.data?.slot)).filter((s) => s !== undefined);
    expect(slots.length).toBeLessThanOrEqual(KEEP_AT_MOST);
    // The first batches failed are the ones gone.
    expect(slots).not.toContain(1);
    expect(slots).toContain(12 * SEND_AT - 1);
    expect(Math.max(...sent.map((batch) => batch.events.length))).toBeLessThanOrEqual(100);
  });
});

describe("what is kept", () => {
  it("names a shot operation by the contract's edit kind: a new kind needs no change", async () => {
    const { work } = open();
    trackShot(work.id, { kind: "place", slot: 4, assetId: "asset:1" });
    trackShot(work.id, { kind: "not_yet", slot: 5 } as unknown as Edit);
    await wait(SEND_WITHIN);
    await sending(1);
    expect(sent[0].events.slice(1).map((e) => [e.name, e.data])).toEqual([
      ["shot.place", { slot: 4, assetId: "asset:1", sinceLast: expect.any(Number) }],
      ["shot.not_yet", { slot: 5, sinceLast: expect.any(Number) }],
    ]);
  });

  it("leaves out what the contract would refuse, so the batch is taken (review round 1)", async () => {
    const { work } = open();
    const odd = { kind: "remove", slot: 2, "bad-name": 1, [`a${"b".repeat(40)}`]: 1, gap: Number.NaN, far: Infinity };
    trackShot(work.id, odd as unknown as Edit);
    await wait(SEND_WITHIN);
    await sending(1);
    expect(sent[0].events[1].data).toEqual({ slot: 2, sinceLast: expect.any(Number) });
  });

  it("keeps a reply that comes once the page is back from the browser's cache, and a result taken of it", async () => {
    const { work } = open();
    await wait(SEND_WITHIN);
    await sending(1);
    const searched = trackSearch(work.id, "找海边");
    act(() => void window.dispatchEvent(new Event("pagehide")));
    act(() => void window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true })));
    // The page shows the reply as it comes, the opening it was asked in gone.
    const reply = {
      id: "reply:1",
      kind: "results",
      group: { title: "海边", items: [{ beat: "a/1" }, { beat: "a/2" }] },
    } as unknown as AssistantReply;
    searched(reply);
    trackPick(work.id, reply.id, "a/2", 3);
    await wait(SEND_WITHIN);
    await vi.waitFor(() => expect(names()).toContain("search.pick"));
    const kept = sent.flatMap((batch) => batch.events);
    expect(kept.find((e) => e.name === "search")?.data).toMatchObject({ query: "找海边", keyword: "海边", results: 2 });
    expect(kept.find((e) => e.name === "search.pick")?.data).toMatchObject({ keyword: "海边", rank: 2, slot: 3 });
  });

  it("keeps nothing of a work whose film page is not open", async () => {
    trackShot("not-open", edit(1));
    await wait(SEND_WITHIN);
    expect(sent).toHaveLength(0);
  });

  it("keeps one export.done for a film 导出 answered with, though new to the page (#1088 review)", async () => {
    made += 1;
    const work: Project = { ...base, id: `work-${made}`, state: "ready", film: undefined };
    const view = renderHook(({ at }: { at: Project }) => useTracking(at), { initialProps: { at: work } });
    // Made on another device since the page read the work: 导出 answers it.
    const film = { duration: 8, exportedAt: "2026-12-11T10:00:00Z", size: 1000 };
    exportStarted(work.id, { reused: true });
    exportEnded(work.id, "export.done", { bytes: film.size, reused: true }, film.exportedAt);
    view.rerender({ at: { ...work, state: "exported", film } });
    await wait(SEND_WITHIN);
    await sending(1);
    const events = sent.flatMap((batch) => batch.events);
    const start = events.filter((event) => event.name === "export.start");
    expect(start.map((event) => event.data)).toEqual([{ reused: true }]);
    const done = events.filter((event) => event.name === "export.done");
    expect(done.map((event) => event.data)).toEqual([expect.objectContaining({ bytes: film.size, reused: true })]);
  });
});

describe("sending draft import events", () => {
  const event = (): PageEvent => ({ name: "import.start", at: new Date().toISOString(), data: { files: 1 } });

  it("drains batches left over after a successful retry pass", async () => {
    const id = "import:queue";
    status = 429;
    for (let i = 1; i <= 4; i++) {
      trackProjectEvent(id, event());
      await wait(SEND_WITHIN);
      await sending(i);
    }
    status = 204;
    await wait(HEARTBEAT_EVERY);
    await sending(7);
    expect(sent).toHaveLength(7);
    await wait(HEARTBEAT_EVERY);
    await sending(8);
    expect(sent[7].key).toBe(sent[3].key);
  });

  it("drops a retried batch after the originating session changes", async () => {
    setSession(session({}, { csrfToken: "draft-before" }));
    try {
      status = 429;
      trackProjectEvent("import:session", event());
      await wait(SEND_WITHIN);
      await sending(1);
      setSession(session({}, { csrfToken: "draft-after" }));
      status = 204;
      await wait(HEARTBEAT_EVERY);
      expect(sent).toHaveLength(1);
    } finally {
      setSession();
    }
  });
});
