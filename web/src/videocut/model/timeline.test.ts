import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it } from "vitest";

import { http, server } from "../../test/server";
import { VenusFake } from "../mocks/fake";
import { videocutHandlers } from "../mocks/handlers";
import { candidatesQuery, changeTimeline, shotNow, timelineQuery, timelineRevision } from "./timeline";
import { keys } from "./works";

// model/ is tested without React: a QueryClient and the stand-ins.
let fake: VenusFake;
let workId: string;
let client: QueryClient;

beforeEach(async () => {
  fake = new VenusFake();
  server.use(...videocutHandlers(fake, http));
  workId = fake.made("k", [
    { name: "a.mp4", size: 1000, modifiedAt: "2026-11-20T08:00:00Z", read: true, duration: 30 },
  ]).id;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await client.fetchQuery(timelineQuery(workId));
});

describe("changeTimeline", () => {
  it("puts the server's timeline in the cache and reads the candidates again", async () => {
    await client.fetchQuery(candidatesQuery(workId, 1));
    const revision = timelineRevision(client, workId);
    expect(revision).toBeDefined();
    const changed = await changeTimeline(client, workId, revision ?? 0, { kind: "remove", slot: 1 });
    expect(timelineRevision(client, workId)).toBe(changed.revision);
    expect(shotNow(client, workId, 1)?.beat).toBe(changed.shots.find((shot) => shot.slot === 1)?.beat);
    expect(client.getQueryState(keys.candidates(workId, 1))?.data).toBeUndefined();
  });

  it("has the timeline read again on a revision that moved on, and throws the refusal as it came", async () => {
    const stale = timelineRevision(client, workId) ?? 0;
    // Changed elsewhere meanwhile.
    await changeTimeline(new QueryClient(), workId, stale, { kind: "remove", slot: 2 });
    await expect(changeTimeline(client, workId, stale, { kind: "remove", slot: 1 })).rejects.toMatchObject({
      code: "timeline_conflict",
    });
    // Read again by whatever reads it (useTimeline); here nothing does, so it is marked so.
    expect(client.getQueryState(keys.timeline(workId))?.isInvalidated).toBe(true);
  });

  it("answers undefined where no timeline is read", () => {
    expect(timelineRevision(new QueryClient(), workId)).toBeUndefined();
    expect(shotNow(new QueryClient(), workId, 1)).toBeUndefined();
  });
});
