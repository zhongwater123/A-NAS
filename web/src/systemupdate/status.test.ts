import { act, renderHook } from "@testing-library/react";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setSession } from "../api/client";
import { session } from "../test/fixtures";
import { nextVersion, systemUpdateStatus } from "../test/handlers/systemupdate";
import { http, server } from "../test/server";
import * as api from "./api";
import { reloadSystemUpdate, resetSystemUpdate, trackSystemUpdate, useSystemUpdate } from "./status";

const statusPath = "/api/v1/system/update";

beforeEach(() => setSession(session()));
afterEach(() => {
  setSession();
  resetSystemUpdate();
  vi.restoreAllMocks();
});

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function holdNextRead() {
  const started = deferred<void>();
  const reply = deferred<Response>();
  server.use(
    http.untyped.get(
      window.location.origin + statusPath,
      () => {
        started.resolve();
        return reply.promise;
      },
      { once: true },
    ),
  );
  return { started: started.promise, reply: reply.resolve };
}

function serveInstall() {
  const ready = systemUpdateStatus({ phase: "ready", candidate: nextVersion });
  const installing = { ...ready, phase: "installing" as const, running: true, target: nextVersion };
  server.use(
    http.get(statusPath, ({ response }) => response(200).json(ready)),
    http.post("/api/v1/system/update/actions", async ({ request, response }) => {
      expect(await request.json()).toEqual({ action: "install" });
      return response(202).json(installing);
    }),
  );

  // Observe the actual client promise so a test waits for the read to settle,
  // not just for MSW to release its response.
  const reads = vi.spyOn(api, "readSystemUpdate");
  const settle = (index = reads.mock.results.length - 1) =>
    act(async () => {
      await reads.mock.results[index]?.value.catch(() => undefined);
    });
  return { ready, installing, reads, settle };
}

const confirmInstall = () =>
  act(async () => {
    await trackSystemUpdate(api.requestSystemUpdate("install"), "action");
  });

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

it.each(["success", "failure"])("ignores a previous read's %s after the install is confirmed", async (outcome) => {
  const { ready, installing, settle } = serveInstall();
  const { result } = renderHook(() => useSystemUpdate(true));
  await settle();
  expect(result.current.status).toEqual(ready);

  const old = holdNextRead();
  act(reloadSystemUpdate);
  await old.started;
  try {
    await confirmInstall();
    expect(result.current.status).toEqual(installing);
  } finally {
    old.reply(outcome === "success" ? HttpResponse.json(ready) : HttpResponse.error());
    await settle(1);
  }
  expect(result.current.status).toEqual(installing);
  expect(result.current.error).toBeUndefined();
});

it("keeps the install acknowledgement when a poll finishes before it and the next read fails", async () => {
  const { installing, settle } = serveInstall();
  const { result } = renderHook(() => useSystemUpdate(true));
  await settle();
  const response = deferred<api.SystemUpdateStatus>();
  const confirmation = trackSystemUpdate(response.promise, "action");
  act(reloadSystemUpdate);
  await settle();
  expect(result.current.status?.phase).toBe("ready");

  server.use(http.untyped.get(window.location.origin + statusPath, () => HttpResponse.error()));
  await act(async () => {
    response.resolve(installing);
    await confirmation;
  });
  await settle();
  expect(result.current.status).toEqual(installing);
  expect(result.current.error).toMatchObject({ code: "network_error" });
});

it("polls through the restart without waiting for the superseded read", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { ready, installing, reads, settle } = serveInstall();
  const member = renderHook(() => useSystemUpdate(false));
  expect(reads).not.toHaveBeenCalled();
  const { result } = renderHook(() => useSystemUpdate(true));
  const overview = renderHook(() => useSystemUpdate(true));
  expect(reads).toHaveBeenCalledTimes(1);
  await settle();
  expect(result.current.status).toEqual(ready);
  expect(overview.result.current.status).toEqual(ready);
  expect(member.result.current.status).toBeUndefined();

  const old = holdNextRead();
  await advance(59_999);
  expect(reads).toHaveBeenCalledTimes(1);
  await advance(1);
  expect(reads).toHaveBeenCalledTimes(2);
  await old.started;

  const restarting = holdNextRead();
  try {
    await confirmInstall();
    await advance(1_999);
    expect(reads).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(reads).toHaveBeenCalledTimes(3);
    await restarting.started;

    old.reply(HttpResponse.json(ready));
    await settle(1);
    act(reloadSystemUpdate);
    expect(reads).toHaveBeenCalledTimes(3);
    expect(result.current.status).toEqual(installing);
    expect(result.current.error).toBeUndefined();

    restarting.reply(HttpResponse.error());
    await settle(2);
    expect(result.current.status).toEqual(installing);
    expect(result.current.error).toMatchObject({ code: "network_error" });

    const installed = systemUpdateStatus({ current: nextVersion });
    server.use(http.get(statusPath, ({ response }) => response(200).json(installed)));
    await advance(2_000);
    expect(reads).toHaveBeenCalledTimes(4);
    await settle(3);
    expect(result.current.status).toEqual(installed);
    expect(result.current.error).toBeUndefined();
    await advance(59_999);
    expect(reads).toHaveBeenCalledTimes(4);
  } finally {
    old.reply(HttpResponse.error());
    restarting.reply(HttpResponse.error());
    await settle(1);
    await settle(2);
  }
});
