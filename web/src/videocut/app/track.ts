// The film page's events as its member did them (PRD 3.6, M10-2;
// docs/specs/venus.md#埋点), sent in batches to POST .../events. Only the
// film page tracks: useTracking opens a work's tracking while its page shows,
// and what is tracked for a work whose page is not open is left out.
//
// Names are made from what they are about, never listed here, so a new
// operation is tracked without a change here (the user's rule: 配套代码别写死
// 功能): a shot operation is shot.<the contract's edit kind> (shot.replace,
// shot.set_in_point, shot.remove, shot.reorder_parts, shot.place), and
// shot.undo, shot.redo, shot.refresh; a sentence to the assistant is search,
// with the reply's kind and category as the server sent them, and a result
// taken from it search.pick. Besides: page.enter, page.leave, heartbeat,
// export.start, export.done and export.fail.
//
// Sending (the user's decisions of 12-05): while the page shows, a heartbeat
// every 30 seconds with the seconds it was seen, sent as it comes, with
// whatever waits; an event is sent within 2 seconds, at once when 50 wait.
// Hidden or
// left, the page sends what is left with keepalive, as workspace/PageView
// does, so a closing tab does not wait for the answer (sendBeacon cannot
// carry the CSRF header): only the newest 60 KiB, what browsers take, and
// the rest the next time the page sends in this tab. A batch that failed for
// the network or a busy server is sent again with its key, three at a time,
// the oldest first, and after a 429 (too many) not before the next
// heartbeat (#877); at most 500 events kept, the oldest dropped first. One
// the server refuses, or does not take yet (501), is dropped, unsaid.
import { useEffect, useRef } from "react";

import { APIError, currentSessionEpoch } from "../../api/client";
import { requestKey } from "../../api/requestKey";
import { type AssistantReply, type Edit, type PageEvent, type Project, reportEvents } from "../api/client";
import type { Page } from "../lib/pages";

export const HEARTBEAT_EVERY = 30_000;
export const SEND_WITHIN = 2_000;
export const SEND_AT = 50;
export const KEEP_AT_MOST = 500;
// RESEND_AT_ONCE is how many batches that failed a send takes again, the
// oldest first: all of them each time would be hundreds of requests a
// minute once the network is back, against a server that limits them (429).
export const RESEND_AT_ONCE = 3;
// The contract's bounds: events in one request, fields of one event, and
// characters of one value.
const BATCH = 100;
const FIELDS = 20;
const TEXT = 500;
// The contract's names of an event's fields (VideoCutEvent.data).
const FIELD_NAME = /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/;
// LEAVING_BUDGET is how many bytes a page closing sends with keepalive:
// browsers take about 64 KiB of keepalive bodies in flight in all, and
// refuse the rest. A batch is never bigger, so one always fits.
export const LEAVING_BUDGET = 60 * 1024;

const encoder = new TextEncoder();
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;

const page: Page = "cut";

type Value = string | number | boolean;

interface Batch {
  key: string;
  events: PageEvent[];
  made: number; // the order batches were made in: failed ones come back in any order
  size: number; // the request's body, in bytes
  attempts: number;
}

// again is whether a batch that failed may be taken the next time: the
// network was down, or the server busy (429, 5xx). Not when it refused the
// batch, or does not take events yet (501).
const again = (error: unknown) =>
  !(error instanceof APIError) ||
  error.status === 0 ||
  error.status === 429 ||
  (error.status >= 500 && error.status !== 501);

// How a send is made: soon after an event, as a heartbeat, or as the page
// is hidden or left.
type Sending = "soon" | "heartbeat" | "leaving";

// Outbox is a work's events not sent yet, and the batches to send again. It
// outlives the page in this tab: a batch that failed as the member left goes
// the next time the page sends.
class Outbox {
  private waiting: PageEvent[] = [];
  private failed: Batch[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private made = 0;
  // limited is whether the server said too many (429) since the last
  // heartbeat: until the next, what failed is not sent again.
  private limited = false;

  private inFlight = 0;

  constructor(
    private readonly workId: string,
    private readonly idle?: () => void,
    private readonly session?: number,
  ) {}

  matchesSession() {
    return this.session === undefined || this.session === currentSessionEpoch();
  }

  private scheduleImportRetry() {
    if (this.idle && this.failed.length > 0) this.retryTimer ??= setTimeout(() => this.send("heartbeat"), 30_000);
  }

  private releaseIfIdle() {
    if (this.waiting.length === 0 && this.failed.length === 0 && this.inFlight === 0) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
      this.idle?.();
    }
  }

  add(event: PageEvent, soon: boolean) {
    this.waiting.push(event);
    this.trim();
    if (this.waiting.length >= SEND_AT) this.send();
    else if (soon) this.timer ??= setTimeout(() => this.send(), SEND_WITHIN);
  }

  // send sends what waits, and RESEND_AT_ONCE of the batches that failed,
  // the oldest first; none of those after a 429 until the next heartbeat.
  // leaving, the page is closing: it sends the newest batches within
  // LEAVING_BUDGET with keepalive, the failed among them, and keeps the rest
  // for the next time the page sends in this tab.
  send(sending: Sending = "soon") {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (sending !== "soon") {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    if (!this.matchesSession()) {
      this.waiting = [];
      this.failed = [];
      this.releaseIfIdle();
      return;
    }
    const leaving = sending === "leaving";
    if (sending === "heartbeat") this.limited = false;
    const batches = leaving ? this.failed.splice(0) : this.limited ? [] : this.failed.splice(0, RESEND_AT_ONCE);
    try {
      while (this.waiting.length > 0) batches.push(this.batch());
    } catch {
      // No key can be made (requestKey): nothing can be sent.
      this.waiting = [];
    }
    let now = batches;
    if (leaving) {
      now = [];
      let budget = LEAVING_BUDGET;
      for (const batch of batches.sort((a, b) => b.made - a.made)) {
        if (batch.size > budget) {
          this.failed.push(batch);
          continue;
        }
        now.push(batch);
        budget -= batch.size;
      }
      this.failed.sort((a, b) => a.made - b.made);
    }
    for (const batch of now) {
      this.inFlight++;
      batch.attempts++;
      void reportEvents(this.workId, batch.key, batch.events, leaving)
        .catch((error: unknown) => {
          if (!this.matchesSession() || !again(error) || (this.idle && batch.attempts >= 4)) return;
          if (error instanceof APIError && error.status === 429) this.limited = true;
          this.failed.push(batch);
          this.failed.sort((a, b) => a.made - b.made);
          this.trim();
          // A draft has no film-page heartbeat to retry its transient errors.
          this.scheduleImportRetry();
        })
        .finally(() => {
          this.inFlight--;
          this.releaseIfIdle();
        });
    }
    this.scheduleImportRetry();
    this.releaseIfIdle();
  }

  // batch takes the oldest events waiting into one request: at most BATCH,
  // and no more than LEAVING_BUDGET bytes (one event always goes).
  private batch(): Batch {
    const key = requestKey();
    const events: PageEvent[] = [];
    let size = bytes({ requestKey: key, events });
    while (this.waiting.length > 0 && events.length < BATCH) {
      const more = bytes(this.waiting[0]) + 1;
      if (events.length > 0 && size + more > LEAVING_BUDGET) break;
      events.push(this.waiting.shift() as PageEvent);
      size += more;
    }
    return { key, events, made: this.made++, size, attempts: 0 };
  }

  // trim keeps at most KEEP_AT_MOST events, dropping the oldest: whole
  // batches that failed first, then the events waiting.
  private trim() {
    const count = () => this.failed.reduce((sum, batch) => sum + batch.events.length, 0) + this.waiting.length;
    while (count() > KEEP_AT_MOST && this.failed.length > 0) this.failed.shift();
    const over = count() - KEEP_AT_MOST;
    if (over > 0) this.waiting.splice(0, over);
  }
}

// A group of search results shown (M8-2), to know which one a pick took.
interface Group {
  messageId: string; // the reply that showed it
  beats: string[];
  keyword: string;
}

// Opening is one opening of a work's film page.
interface Opening {
  outbox: Outbox;
  shownSince: number | undefined; // since when the page shows, while it does
  beat: number; // milliseconds shown since the last heartbeat
  shown: number; // milliseconds shown in all
  lastOp: number; // when the last shot operation was made, or the page opened
  exportFrom: number | undefined; // when the export now running was started
  doneAt: string | undefined; // the film 导出 last answered with, kept done (useExport)
  groups: Group[]; // the search results shown, oldest first
  untaken: boolean; // results were shown and none taken since
  rewrites: number; // sentences sent since, with none taken
}

const outboxes = new Map<string, Outbox>();
const openings = new Map<string, Opening>();

const importOutboxes = new Map<string, Outbox>();
let importListeners = false;

// Import events share the bounded batching but have their own flushing
// opportunities because there may never be a film page for this draft.
export function trackProjectEvent(workId: string, event: PageEvent) {
  if (!importListeners) {
    importListeners = true;
    window.addEventListener("online", () => {
      for (const outbox of importOutboxes.values()) outbox.send("heartbeat");
    });
    window.addEventListener("pagehide", () => {
      for (const outbox of importOutboxes.values()) outbox.send("leaving");
    });
  }
  let outbox = importOutboxes.get(workId);
  if (!outbox?.matchesSession()) {
    const session = currentSessionEpoch();
    const current = new Outbox(
      workId,
      () => {
        if (importOutboxes.get(workId) === current) importOutboxes.delete(workId);
      },
      session,
    );
    importOutboxes.set(workId, current);
    outbox = current;
  }
  outbox.add({ ...event, data: fields(event.data ?? {}) }, true);
}

function projectOutbox(workId: string) {
  let outbox = outboxes.get(workId);
  if (!outbox) {
    outbox = new Outbox(workId);
    outboxes.set(workId, outbox);
  }
  return outbox;
}

// seconds is milliseconds in seconds, to a tenth.
const seconds = (ms: number) => Math.round(ms / 100) / 10;

// fields is an event's data within the contract: names it takes, values
// that are text, finite numbers or yes and no, the text cut at 500, at most 20.
function fields(data: Record<string, unknown>): Record<string, Value> {
  const kept: [string, Value][] = [];
  for (const [key, value] of Object.entries(data)) {
    // A key or a number the contract refuses would have the whole batch refused.
    if (!FIELD_NAME.test(key)) continue;
    if (typeof value === "string") kept.push([key, value.slice(0, TEXT)]);
    else if ((typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean") {
      kept.push([key, value]);
    }
  }
  return Object.fromEntries(kept.slice(0, FIELDS));
}

// track keeps one event of a work whose film page is open; soon sends it
// within SEND_WITHIN, else it goes with the next batch.
function track(workId: string, name: string, data: Record<string, unknown> = {}, soon = true) {
  openings.get(workId)?.outbox.add({ name, at: new Date().toISOString(), data: fields(data) }, soon);
}

// seen counts the time shown up to now.
function seen(opening: Opening) {
  if (opening.shownSince === undefined) return;
  const now = Date.now();
  const ms = now - opening.shownSince;
  opening.shownSince = now;
  opening.beat += ms;
  opening.shown += ms;
}

// heartbeat keeps the seconds shown since the last one, if any.
function heartbeat(workId: string, opening: Opening) {
  seen(opening);
  if (opening.beat <= 0) return;
  track(workId, "heartbeat", { seconds: seconds(opening.beat) }, false);
  opening.beat = 0;
}

// open starts tracking a work's film page, which shows it in state; the
// answer stops it, as the member leaves.
function open(workId: string, state: Project["state"]): () => void {
  const outbox = projectOutbox(workId);
  const now = Date.now();
  const opening: Opening = {
    outbox,
    shownSince: document.hidden ? undefined : now,
    beat: 0,
    shown: 0,
    lastOp: now,
    exportFrom: undefined,
    doneAt: undefined,
    groups: [],
    untaken: false,
    rewrites: 0,
  };
  openings.set(workId, opening);
  track(workId, "page.enter", { page, state });
  const tick = setInterval(() => {
    heartbeat(workId, opening);
    opening.outbox.send("heartbeat");
  }, HEARTBEAT_EVERY);
  const shownOrHidden = () => {
    if (!document.hidden) {
      opening.shownSince ??= Date.now();
      return;
    }
    heartbeat(workId, opening);
    opening.shownSince = undefined;
    opening.outbox.send("leaving");
  };
  document.addEventListener("visibilitychange", shownOrHidden);
  return () => {
    clearInterval(tick);
    document.removeEventListener("visibilitychange", shownOrHidden);
    heartbeat(workId, opening);
    track(workId, "page.leave", { page, seconds: seconds(opening.shown) }, false);
    if (openings.get(workId) === opening) openings.delete(workId);
    opening.outbox.send("leaving");
  };
}

/**
 * useTracking tracks the film page of a work while it shows (page.enter,
 * page.leave, heartbeat): the page left, the tab closed (pagehide) and back
 * from the browser's cache (pageshow) too. An export seen to end on it is
 * export.done or export.fail. The film page mounts it once.
 */
export function useTracking(work: Project) {
  const { id } = work;
  const state = useRef(work.state);
  useEffect(() => {
    state.current = work.state;
  }, [work.state]);
  useEffect(() => {
    let close: (() => void) | undefined = open(id, state.current);
    const leave = () => {
      close?.();
      close = undefined;
    };
    const back = (event: PageTransitionEvent) => {
      if (event.persisted) close ??= open(id, state.current);
    };
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", back);
    return () => {
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", back);
      leave();
    };
  }, [id]);

  // An export is done when the film's exportedAt is new, and failed when its
  // exportFailure is (as app/events.ts tells them). A film 导出 answered
  // with, new to the page, was kept done already (useExport).
  const before = useRef<Project | undefined>(undefined);
  useEffect(() => {
    const last = before.current?.id === work.id ? before.current : undefined;
    before.current = work;
    if (!last) return;
    const exportedAt = work.film?.exportedAt;
    if (exportedAt && exportedAt !== last.film?.exportedAt && exportedAt !== openings.get(work.id)?.doneAt)
      exportEnded(work.id, "export.done", { bytes: work.film?.size });
    const failed = work.exportFailure;
    if (failed && failed.at !== last.exportFailure?.at) {
      exportEnded(work.id, "export.fail", { reason: failed.reason, retries: failed.retries });
    }
  }, [work]);
}

/**
 * trackShot keeps a shot operation made (M6–M7): an edit, by its kind and
 * what it names; undo, redo or refresh. slot is the edit's, else the first
 * changed; sinceLast the seconds since the last one, or since the page opened.
 */
export function trackShot(workId: string, op: Edit | "undo" | "redo" | "refresh", changed?: readonly number[]) {
  const opening = openings.get(workId);
  if (!opening) return;
  const now = Date.now();
  const sinceLast = seconds(now - opening.lastOp);
  opening.lastOp = now;
  const { kind, ...named }: { kind: string } & Record<string, unknown> = typeof op === "string" ? { kind: op } : op;
  track(workId, `shot.${kind}`, { slot: changed?.[0], ...named, sinceLast });
}

/**
 * trackSearch keeps a sentence sent to the assistant (M8) and what came of
 * it: it is called as the sentence is sent, and answers what keeps the
 * reply's kind and category, the keyword searched and how many it found, or
 * why no reply came, once that is known. rewrites is how many sentences,
 * this one too, were sent after results were shown with none taken since
 * (未点即改写), counted as it is sent: a result taken while the reply is
 * awaited does not take this sentence back.
 */
export function trackSearch(
  workId: string,
  query: string,
): (reply: AssistantReply | { failed: "timeout" | "unavailable" | "error" }) => void {
  const opening = openings.get(workId);
  if (!opening) return () => undefined;
  opening.rewrites = opening.untaken ? opening.rewrites + 1 : 0;
  const { rewrites } = opening;
  return (reply) => {
    // The page open now keeps it: after a return from the browser's cache
    // (pageshow) that is another opening, whose page shows the reply too.
    const shown = openings.get(workId);
    if (!shown) return;
    const came =
      "failed" in reply
        ? { failed: reply.failed }
        : {
            kind: reply.kind,
            category: reply.category,
            messageId: reply.id,
            keyword: reply.group?.title,
            results: reply.group?.items.length ?? 0,
          };
    track(workId, "search", { query, ...came, rewrites });
    if ("failed" in reply || !reply.group) return;
    shown.groups.push({
      messageId: reply.id,
      beats: reply.group.items.map((item) => item.beat),
      keyword: reply.group.title,
    });
    shown.untaken = true;
  };
}

/**
 * trackPick keeps a search result taken into slot (M8-2), clicked or
 * dragged: which one of its group it was, from 1, and the sentences sent
 * before it with none taken. messageId is the reply that showed it: an
 * earlier reply's result is that reply's, though a later one showed the
 * same beat. A beat that reply did not show is not a pick.
 */
export function trackPick(workId: string, messageId: string, beat: string, slot: number) {
  const opening = openings.get(workId);
  const group = opening?.groups.find((shown) => shown.messageId === messageId);
  const at = group?.beats.indexOf(beat) ?? -1;
  if (!opening || !group || at < 0) return;
  const { rewrites } = opening;
  track(workId, "search.pick", { rank: at + 1, results: group.beats.length, keyword: group.keyword, slot, rewrites });
  opening.untaken = false;
  opening.rewrites = 0;
}

/**
 * exportStarted keeps an export started (M9-1). Which of the work's exports
 * it is the page cannot tell (it counts the work's exports, not this
 * opening's): the server counts it as it exports the events, from all the
 * work's events kept then (the user's decisions 32 and 33 of 12-05).
 */
export function exportStarted(workId: string) {
  const opening = openings.get(workId);
  if (!opening) return;
  opening.exportFrom = Date.now();
  track(workId, "export.start");
}

/**
 * exportEnded keeps an export done or failed: with its seconds when this
 * opening started it. answered, for a done one, is the exportedAt of the
 * film 导出 answered with (useExport): useTracking keeps no second done for
 * it when the page reads it.
 */
export function exportEnded(
  workId: string,
  name: "export.done" | "export.fail",
  data: Record<string, unknown>,
  answered?: string,
) {
  const opening = openings.get(workId);
  if (!opening) return;
  if (answered !== undefined) opening.doneAt = answered;
  const from = opening.exportFrom;
  opening.exportFrom = undefined;
  track(workId, name, { ...data, ...(from !== undefined && { seconds: seconds(Date.now() - from) }) });
}
