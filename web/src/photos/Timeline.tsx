import { CircleAlert, RotateCcw } from "lucide-react";
import { ReactNode, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";

import { APIError, watchSession } from "../api/client";
import { errorCodeText } from "../api/errorMessages";
import { listTimelineMonths, type PhotoAsset, type PhotoMonth } from "./api";
import { Empty, EmptyPlace, Loading } from "./Collections";
import { DayHeader, type GridProps, gridInset, scrubberInset, useTileRenderer, useVideoThumbnails } from "./grid";
import { type Entry, type MonthProgress, type MonthState, type PendingPhoto, timelineEntries } from "./layout";
import { countLabel, fullMonthLabel, messageOf, momentOf } from "./model";
import { applyThumbnailStates, type ThumbnailStates } from "./nearbyThumbnails";
import { PhotoScroller, useContentWidth } from "./PhotoScroller";
import styles from "./photos.module.css";
import { PendingTile } from "./Tile";
import { listTimelineMonth } from "./timelineApi";

interface Props extends GridProps {
  libraryId: string;
  pending: PendingPhoto[];
  onRetryUpload: (key: string) => void;
  // onReloaded runs after a refresh has loaded the photos again.
  onReloaded: () => void;
  // photos counts the photos and videos, videos the videos among them.
  onCount: (photos: number | undefined, videos?: number) => void;
  onError: (message: string) => void;
  onUnavailable?: () => void;
  empty: ReactNode;
  badge?: (asset: PhotoAsset) => ReactNode;
}

interface MonthRead {
  cursor: string;
  cursors: Set<string>;
  ids: Set<string>;
  assets: PhotoAsset[];
  published: number;
  state: MonthProgress["state"];
}

const newMonthRead = (state: MonthRead["state"] = "loading"): MonthRead => ({
  cursor: "",
  cursors: new Set(),
  ids: new Set(),
  assets: [],
  published: 0,
  state,
});

interface Visit {
  cycle: string;
  abort: AbortController;
  signedIn: () => boolean;
  available?: Set<string>;
  complete: Set<string>;
  reads: Map<string, MonthRead>;
}

class RestartMonth extends Error {}

const photoListText = (code: "forbidden" | "invalid_cursor") => errorCodeText(code, "photoList") ?? "";

function unavailable(error: unknown): error is APIError {
  return error instanceof APIError && (error.status === 401 || error.status === 403 || error.status === 404);
}

function currentVisit(visit: Visit) {
  return !visit.abort.signal.aborted && visit.signedIn();
}

// One cursor chain at a time. The chain owns fetched pages until completion
// and can resume at the failed cursor without publishing a growing layout
// on every successful tail page.
async function readMonth(
  libraryId: string,
  month: string,
  visit: Visit,
  read = newMonthRead(),
  onPrefix?: (assets: PhotoAsset[]) => void,
) {
  const { signal } = visit.abort;
  do {
    if (!currentVisit(visit)) return;
    const cursor = read.cursor;
    const page = await listTimelineMonth(libraryId, month, cursor, signal);
    if (!currentVisit(visit)) return;
    // Shape and timestamps are checked by the reader. Library identity
    // depends on this particular request and isn't part of that schema.
    if (page.items.some((asset) => asset.libraryId !== libraryId)) throw new APIError(0, "malformed_response");
    if (page.next && (page.next === cursor || read.cursors.has(page.next))) throw new RestartMonth();
    read.cursors.add(cursor);
    for (const asset of page.items) {
      if (read.ids.has(asset.id)) continue;
      read.ids.add(asset.id);
      read.assets.push(asset);
    }
    read.cursor = page.next ?? "";
    if (read.cursor && onPrefix && !read.published && read.assets.length) {
      read.published = read.assets.length;
      onPrefix(read.assets.slice());
    }
  } while (read.cursor);
  return read.assets;
}

// Timeline shows a library newest first. It knows every month's size up
// front and loads a month once it scrolls near, so the scrubber can jump
// anywhere in a large library.
export function Timeline(props: Props) {
  return <TimelineLibrary key={props.libraryId} {...props} />;
}

function TimelineLibrary(props: Props) {
  const { libraryId, pending, refreshKey, hidden, rowHeight, onAssets, onCount, onReloaded, onError, onUnavailable } =
    props;
  const scrollRef = useRef<HTMLDivElement>(null);
  const width = useContentWidth(scrollRef, gridInset, scrubberInset);
  const [months, setMonths] = useState<PhotoMonth[]>();
  const [failedIndex, setFailedIndex] = useState<{ cycle: string; message: string; retry: boolean }>();
  const [attempt, setAttempt] = useState(0);
  const [thumbnailRevision, setThumbnailRevision] = useState(0);
  const cycle = `${refreshKey}:${attempt}`;
  const initialError = failedIndex?.cycle === cycle ? failedIndex : undefined;

  const [loaded, setLoaded] = useState<Map<string, MonthState>>(new Map());
  const active = useRef<Visit>(undefined);
  const loadedRef = useRef(loaded);
  useLayoutEffect(() => {
    loadedRef.current = loaded;
  });
  const [nearMonths, setNearMonths] = useState<string[]>([]);
  const inView = useRef<string[]>([]);

  const loseAccess = useCallback(
    (visit: Visit, error: APIError) => {
      if (active.current !== visit || !currentVisit(visit)) return;
      visit.abort.abort();
      setMonths(undefined);
      setLoaded(new Map());
      setFailedIndex({
        cycle: visit.cycle,
        message: error.status === 403 ? photoListText("forbidden") : messageOf(error),
        retry: error.status !== 401,
      });
      onUnavailable?.();
    },
    [onUnavailable],
  );

  const ensure = useCallback(
    (month: string, retry = false) => {
      const visit = active.current;
      if (!visit || !currentVisit(visit) || !visit.available?.has(month) || visit.complete.has(month)) return;
      const previous = visit.reads.get(month);
      if (retry ? !previous || previous.state === "loading" : Boolean(previous)) return;
      const read = previous?.state === "retry" ? previous : newMonthRead();
      read.state = "loading";
      visit.reads.set(month, read);
      // A month that failed before a refresh starts over without a retry.
      if (retry || !previous)
        setLoaded((value) => {
          const state = value.get(month);
          return state?.progress && state.progress.state !== "loading"
            ? new Map(value).set(month, { ...state, progress: { ...state.progress, state: "loading" } })
            : value;
        });

      void readMonth(libraryId, month, visit, read, (assets) => {
        const through = momentOf(assets[assets.length - 1]).getTime();
        setLoaded((value) => new Map(value).set(month, { assets, progress: { state: "loading", through } }));
      }).then(
        (assets) => {
          if (!assets || !currentVisit(visit)) return;
          visit.reads.delete(month);
          visit.complete.add(month);
          setLoaded((value) => {
            // Retain thumbnail states already applied to the published prefix,
            // never a prefix belonging to a superseded visit.
            const prefix = read.published ? value.get(month)?.assets : undefined;
            const complete = prefix ? [...prefix, ...assets.slice(read.published)] : assets;
            return new Map(value).set(month, { assets: complete });
          });
        },
        (error: unknown) => {
          if (!currentVisit(visit)) return;
          if (unavailable(error)) {
            loseAccess(visit, error);
            return;
          }
          const restart =
            error instanceof RestartMonth ||
            (error instanceof APIError && error.status === 400 && error.code === "invalid_cursor");
          const stage = restart ? "restart" : "retry";
          read.state = stage;
          setLoaded((value) => {
            const state = value.get(month);
            return new Map(value).set(month, {
              ...state,
              progress: { ...state?.progress, state: stage, message: restart ? "分页状态已失效。" : messageOf(error) },
            });
          });
        },
      );
    },
    [libraryId, loseAccess],
  );

  // Revalidation stages complete months independently of the cold prefix.
  // Old complete rows remain intact until the replacement set is ready.
  const reload = useEffectEvent(() => {
    const visit: Visit = {
      cycle,
      abort: new AbortController(),
      signedIn: watchSession(),
      complete: new Set(),
      reads: new Map(),
    };
    active.current = visit;
    void (async () => {
      try {
        const nextMonths = await listTimelineMonths(libraryId);
        if (!currentVisit(visit)) return;
        const available = new Set(nextMonths.map((item) => item.month));
        const keep = [...loadedRef.current.entries()]
          .filter(([month, state]) => !state.progress && state.assets && available.has(month))
          .map(([month]) => month);
        // Months not loaded yet need not wait for the loaded ones.
        visit.complete = new Set(keep);
        visit.available = available;
        for (const month of inView.current) ensure(month);
        const reloaded = await Promise.all(
          keep.map(async (month) => {
            try {
              const assets = await readMonth(libraryId, month, visit);
              return [month, { assets }] as const;
            } catch (error) {
              if (unavailable(error)) loseAccess(visit, error);
              throw error;
            }
          }),
        );
        if (!currentVisit(visit)) return;
        const complete = new Set(visit.complete);
        const reads = new Map([...visit.reads].map(([month, read]) => [month, { ...read }]));
        setFailedIndex(undefined);
        setMonths(nextMonths);
        setLoaded((value) => {
          // Keep what this visit read meanwhile, not an earlier visit's prefix.
          const next = new Map<string, MonthState>();
          for (const [month, state] of value) {
            const read = reads.get(month);
            if (complete.has(month) || read?.published) next.set(month, state);
            else if (read && read.state !== "loading" && state.progress)
              next.set(month, { progress: { state: read.state, message: state.progress.message } });
          }
          for (const [month, state] of reloaded) next.set(month, state);
          return next;
        });
        setThumbnailRevision((version) => version + 1);
        onReloaded();
        for (const month of inView.current) ensure(month);
      } catch (error) {
        if (!currentVisit(visit)) return;
        if (unavailable(error)) {
          loseAccess(visit, error);
          return;
        }
        if (!months) {
          setFailedIndex({ cycle: visit.cycle, message: messageOf(error), retry: true });
          return;
        }
        // A failed refresh can't resume a cold chain that it already aborted.
        // Keep confirmed older rows, but ask explicitly before starting it over.
        // Months this visit is reading itself go on.
        const reading = new Set(visit.reads.keys());
        visit.available = new Set(months.map((item) => item.month));
        for (const [month, state] of loadedRef.current) {
          if (reading.has(month)) continue;
          if (state.progress) visit.reads.set(month, newMonthRead("restart"));
          else if (state.assets) visit.complete.add(month);
        }
        setLoaded((value) => {
          let retained: Map<string, MonthState> | undefined;
          for (const [month, state] of value) {
            if (state.progress && !reading.has(month))
              (retained ??= new Map(value)).set(month, { ...state, progress: { ...state.progress, state: "restart" } });
          }
          return retained ?? value;
        });
        onError(error instanceof RestartMonth ? photoListText("invalid_cursor") : messageOf(error));
        for (const month of inView.current) ensure(month);
      }
    })();
    return () => visit.abort.abort();
  });
  useLayoutEffect(() => reload(), [libraryId, refreshKey, attempt]);

  const visible = useMemo(() => {
    if (!hidden.size) return loaded;
    const filtered = new Map<string, MonthState>();
    for (const [month, state] of loaded)
      filtered.set(
        month,
        state.assets ? { ...state, assets: state.assets.filter((asset) => !hidden.has(asset.id)) } : state,
      );
    return filtered;
  }, [loaded, hidden]);
  const entries = useMemo(
    () => timelineEntries(months ?? [], visible, pending, width, rowHeight),
    [months, visible, pending, width, rowHeight],
  );
  // Map the virtual range to its months without changing the shared scroller
  // or relying on its keys' encoding. Rows and their containing month stay
  // related even when both its heading and tail are off-screen.
  const entryMonths = useMemo(() => {
    const byKey = new Map<string, string>();
    let month: string | undefined;
    for (const entry of entries) {
      if (entry.kind === "month") month = entry.month;
      if (month) byKey.set(entry.key, month);
    }
    return byKey;
  }, [entries]);
  const failedMonth = nearMonths.find((month) => {
    const progress = loaded.get(month)?.progress;
    return progress && progress.state !== "loading";
  });
  const failed = failedMonth ? loaded.get(failedMonth) : undefined;
  const ordered = useMemo(
    () => (months ?? []).flatMap((month) => visible.get(month.month)?.assets ?? []),
    [months, visible],
  );
  useVideoThumbnails(ordered, (ready) =>
    setLoaded(
      (value) =>
        new Map(
          [...value].map(([month, state]) => [
            month,
            state.assets ? { ...state, assets: state.assets.map((asset) => ready.get(asset.id) ?? asset) } : state,
          ]),
        ),
    ),
  );
  const updateThumbnails = (states: ThumbnailStates) =>
    setLoaded((value) => {
      let next: Map<string, MonthState> | undefined;
      for (const [month, state] of value) {
        if (!state.assets) continue;
        const assets = applyThumbnailStates(state.assets, states);
        if (assets !== state.assets) (next ??= new Map(value)).set(month, { ...state, assets });
      }
      return next ?? value;
    });
  const reportAssets = useEffectEvent(onAssets);
  useEffect(() => reportAssets(ordered), [ordered]);
  const totals = useMemo(() => {
    if (!months) return;
    let photos = 0;
    let videos = 0;
    for (const month of months) {
      const state = visible.get(month.month);
      const complete = state?.progress ? undefined : state?.assets;
      photos += complete?.length ?? month.photos;
      videos += complete?.filter((asset) => asset.video).length ?? month.videos ?? 0;
    }
    return { photos, videos };
  }, [months, visible]);
  const total = totals?.photos;
  const videos = totals?.videos;
  const reportCount = useEffectEvent(onCount);
  useEffect(() => reportCount(total, videos), [total, videos]);

  const renderTile = useTileRenderer(props, props.badge);
  const renderEntry = (entry: Entry): ReactNode => {
    switch (entry.kind) {
      case "month":
        return (
          <div className={styles.phMonth}>
            <h2>{entry.label}</h2>
            <small>
              {entry.videos ? countLabel(entry.photos, entry.videos, " · ") : `${entry.photos} 张`}
              {entry.partial && " · 只显示已载入的部分"}
            </small>
          </div>
        );
      case "day":
        return entry.partial ? (
          <div className={styles.phDay}>
            <h3>{entry.label}</h3>
            <small>只显示已载入的部分</small>
          </div>
        ) : (
          <DayHeader entry={entry} selected={props.selected} onSelect={props.onSelectGroup} />
        );
      case "heading":
        return (
          <div className={styles.phHeading}>
            <h2>{entry.label}</h2>
            {entry.detail && <small>{entry.detail}</small>}
          </div>
        );
      case "placeholder":
        return (
          <div
            className={`${styles.phSkeleton}${entry.failed ? ` ${styles.failed}` : ""}`}
            style={{ ["--row" as string]: `${rowHeight + 4}px` }}
            aria-label={
              entry.failed
                ? `${entry.label}的照片尚未载入`
                : `正在载入${entry.label}${entry.partial ? "的剩余照片" : ""}`
            }
          />
        );
      default:
        return null;
    }
  };

  return (
    <div className={styles.phTimelineFrame}>
      <PhotoScroller
        entries={entries}
        scrollRef={scrollRef}
        topInset={props.topInset}
        inset={gridInset}
        insetRight={scrubberInset}
        renderTile={renderTile}
        renderPending={(box) => <PendingTile key={box.item.key} box={box} onRetry={props.onRetryUpload} />}
        renderEntry={renderEntry}
        thumbnailRead={{
          scope: JSON.stringify([libraryId, refreshKey, attempt, thumbnailRevision]),
          onSettled: updateThumbnails,
        }}
        onRange={(range) => {
          const nearby = [
            ...new Set(
              range.flatMap((entry) => {
                const month = entryMonths.get(entry.key);
                return month ? [month] : [];
              }),
            ),
          ];
          const old = inView.current;
          if (old.length !== nearby.length || old.some((month, index) => month !== nearby[index])) {
            inView.current = nearby;
            setNearMonths(nearby);
          }
          // A visible heading without a nearby loading placeholder need not
          // start a month just because it's in overscan.
          for (const entry of range) if (entry.kind === "placeholder" && !entry.failed) ensure(entry.month);
        }}
        onZoom={props.onZoom}
        onMarquee={props.onMarquee}
        onMarqueeEnd={props.onGestureEnd}
        onBackgroundClick={props.onBackgroundClick}
        floatingLabel
        scrubber
        handle={props.scroller}
      >
        {initialError ? (
          // Photos being uploaded show even when the library's own did not load.
          <EmptyPlace topInset={props.topInset} below={entries.length > 0}>
            <Empty
              icon={<CircleAlert />}
              title="没能载入照片"
              text={initialError.message}
              action={
                initialError.retry && (
                  <button type="button" className={styles.phButton} onClick={() => setAttempt((value) => value + 1)}>
                    <RotateCcw />
                    重试
                  </button>
                )
              }
            />
          </EmptyPlace>
        ) : (
          !entries.length && (months ? props.empty : <Loading topInset={props.topInset} />)
        )}
      </PhotoScroller>
      {failedMonth && failed?.progress && (
        <div className={styles.phMonthNotice} style={{ top: props.topInset + 8 }}>
          <span role="alert">
            {fullMonthLabel(failedMonth)}：{failed.assets ? "剩余照片没能载入" : "照片没能载入"}
            {failed.progress.message && `。${failed.progress.message}`}
          </span>
          <button type="button" className={styles.phButton} onClick={() => ensure(failedMonth, true)}>
            <RotateCcw />
            {failed.progress.state === "restart" ? "重新载入本月" : "重试"}
          </button>
        </div>
      )}
    </div>
  );
}
