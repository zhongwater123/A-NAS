import { useEffectEvent, useLayoutEffect, useRef, useState } from "react";

import { APIError, watchSession } from "../api/client";
import { type ErrorDomain, errorText } from "../api/errorMessages";
import type { PhotoAsset, PhotoPage } from "./api";

interface Failure {
  kind: "retry" | "restart" | "unavailable" | "login";
  cursor: string;
  message: string;
}
type Read = { visit: number } & (
  | { kind: "loading"; cursor: string }
  | { kind: "ready"; next?: string }
  | { kind: "failed"; failure: Failure }
);

interface Options {
  refreshKey: number;
  load: (cursor: string) => Promise<PhotoPage>;
  onPage?: (page: PhotoPage, first: boolean) => void;
  onError?: (message: string, initial: boolean) => void;
  onRetire?: () => void;
  errorDomain: ErrorDomain;
}

interface Visit {
  number: number;
  // Even a loader that cannot be cancelled must not publish after retirement.
  signedIn: () => boolean;
  cursors: Set<string>;
  ids: Set<string>;
  inFlight?: boolean;
  failure?: Failure;
}

const restartFailure = (cursor: string): Failure => ({
  kind: "restart",
  cursor,
  message: "分页状态已失效，请重新载入照片。",
});

function failureOf(error: unknown, cursor: string, domain: ErrorDomain): Failure {
  if (error instanceof APIError) {
    if (error.status === 401) return { kind: "login", cursor, message: "登录已失效或账号不可用，请重新登录" };
    if (error.status === 403) return { kind: "unavailable", cursor, message: "没有权限查看这些照片。" };
    if (error.status === 404) {
      if (domain === "imageSearch" && error.code === "search_expired")
        return { kind: "restart", cursor, message: "这次图片搜索已过期，请重新载入。" };
      return { kind: "unavailable", cursor, message: "这个列表已不存在，或你已无法查看。" };
    }
    if (error.status === 400 && error.code === "invalid_cursor" && cursor) return restartFailure(cursor);
  }
  return { kind: "retry", cursor, message: errorText(error, domain) || "载入中断，请重试。" };
}

// A listKey change remounts its grid. A refresh on the same list keeps the
// accepted rows on screen until the first page of a fresh visit succeeds.
export function useAssetPages(options: Options) {
  const [assets, setAssets] = useState<PhotoAsset[]>();
  const [read, setRead] = useState<Read>({ visit: 0, kind: "loading", cursor: "" });
  const sequence = useRef(0);
  const visit = useRef<Visit>(undefined);
  const callbacks = useRef(options);
  useLayoutEffect(() => {
    callbacks.current = options;
  });

  const fetchPage = async (current: Visit, cursor: string) => {
    const active = () => visit.current === current && current.signedIn();
    if (!active() || current.inFlight || current.cursors.has(cursor)) return;
    current.inFlight = true;
    current.failure = undefined;
    setRead({ visit: current.number, kind: "loading", cursor });
    // Don't send even a synchronous loader if this visit is replaced in
    // the same commit, for example by StrictMode's setup/cleanup check.
    await Promise.resolve();
    if (!active()) return;

    const fail = (failure: Failure) => {
      current.inFlight = false;
      current.failure = failure;
      setRead({ visit: current.number, kind: "failed", failure });
      const unavailable = failure.kind === "unavailable" || failure.kind === "login";
      if (unavailable) {
        setAssets(undefined);
        callbacks.current.onRetire?.();
      }
      callbacks.current.onError?.(failure.message, unavailable || assets === undefined);
    };

    let page: PhotoPage;
    try {
      page = await callbacks.current.load(cursor);
      if (!active()) return;
      // These lists don't all share a response validator. Don't interpret a
      // malformed envelope as a successfully empty or terminal page.
      if (
        !Array.isArray(page?.items) ||
        page.items.some((asset) => typeof asset?.id !== "string") ||
        (page.next !== undefined && typeof page.next !== "string")
      )
        throw new APIError(0, "malformed_response");
    } catch (error) {
      if (active()) fail(failureOf(error, cursor, callbacks.current.errorDomain));
      return;
    }

    // Cursors are opaque. An empty or overlapping page can still advance
    // (e.g. a filtered picker), but a repeated cursor stops the automatic read.
    if (page.next && (page.next === cursor || current.cursors.has(page.next))) {
      fail(restartFailure(cursor));
      return;
    }
    const accepted = page.items.filter((asset) => {
      if (current.ids.has(asset.id)) return false;
      current.ids.add(asset.id);
      return true;
    });
    current.cursors.add(cursor);
    current.inFlight = false;
    if (!cursor) setAssets(accepted);
    else if (accepted.length) setAssets((value) => [...(value ?? []), ...accepted]);
    setRead({ visit: current.number, kind: "ready", next: page.next });
    callbacks.current.onPage?.(page, !cursor);
  };

  const startOver = () => {
    const next: Visit = { number: ++sequence.current, signedIn: watchSession(), cursors: new Set(), ids: new Set() };
    visit.current = next;
    void fetchPage(next, "");
  };
  const refresh = useEffectEvent(startOver);
  useLayoutEffect(() => {
    refresh();
    return () => {
      visit.current = undefined;
    };
  }, [options.refreshKey]);

  const failure = read.kind === "failed" ? read.failure : undefined;
  const retry =
    failure && failure.kind !== "login"
      ? () => {
          const current = visit.current;
          if (!current || !current.signedIn() || current.failure !== failure) return;
          if (failure.kind === "retry") void fetchPage(current, failure.cursor);
          else startOver();
        }
      : undefined;
  const next = read.kind === "ready" ? read.next : undefined;
  const loadNext = () => {
    const current = visit.current;
    if (next && current && !current.failure) void fetchPage(current, next);
  };
  const cursor = next ?? (read.kind === "loading" ? read.cursor : failure?.cursor);
  // Empty/overlapping pages may not change the virtual range otherwise.
  const footer = assets !== undefined && cursor ? `more:${read.visit}:${JSON.stringify(cursor)}` : undefined;
  const refreshing = read.kind === "loading" && !read.cursor && assets !== undefined;
  return {
    assets,
    setAssets,
    complete: read.kind === "ready" && !next,
    footer,
    refreshing,
    failure,
    retry,
    next,
    loadNext,
  };
}
