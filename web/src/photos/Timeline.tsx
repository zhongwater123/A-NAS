import { CircleAlert, RotateCcw } from "lucide-react";
import { ReactNode, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";

import { listTimelineMonth, listTimelineMonths, type PhotoAsset, type PhotoMonth } from "./api";
import { Empty, EmptyPlace, Loading } from "./Collections";
import { DayHeader, type GridProps, gridInset, scrubberInset, useTileRenderer, useVideoThumbnails } from "./grid";
import { type Entry, type MonthState, type PendingPhoto, timelineEntries } from "./layout";
import { countLabel, messageOf } from "./model";
import { applyThumbnailStates, type ThumbnailStates } from "./nearbyThumbnails";
import { PhotoScroller, useContentWidth } from "./PhotoScroller";
import styles from "./photos.module.css";
import { PendingTile } from "./Tile";

interface Props extends GridProps {
  libraryId: string;
  pending: PendingPhoto[];
  onRetryUpload: (key: string) => void;
  // onReloaded runs after a refresh has loaded the photos again.
  onReloaded: () => void;
  // photos counts the photos and videos, videos the videos among them.
  onCount: (photos: number | undefined, videos?: number) => void;
  onError: (message: string) => void;
  empty: ReactNode;
  badge?: (asset: PhotoAsset) => ReactNode;
}

async function loadMonth(libraryId: string, month: string, signal: AbortSignal) {
  const assets: PhotoAsset[] = [];
  let cursor = "";
  do {
    const page = await listTimelineMonth(libraryId, month, cursor, signal);
    signal.throwIfAborted();
    assets.push(...page.items);
    cursor = page.next ?? "";
  } while (cursor);
  return assets;
}

// Timeline shows a library newest first. It knows every month's size up
// front and loads a month once it scrolls near, so the scrubber can jump
// anywhere in a large library.
export function Timeline(props: Props) {
  const { libraryId, pending, refreshKey, hidden, rowHeight, onAssets, onCount, onReloaded, onError } = props;
  const scrollRef = useRef<HTMLDivElement>(null);
  const width = useContentWidth(scrollRef, gridInset, scrubberInset);
  const [months, setMonths] = useState<PhotoMonth[]>();
  const [initialError, setInitialError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [thumbnailRevision, setThumbnailRevision] = useState(0);
  const [loaded, setLoaded] = useState<Map<string, MonthState>>(new Map());
  const loading = useRef(new Set<string>());
  const activeRead = useRef<AbortSignal | undefined>(undefined);
  const loadedRef = useRef(loaded);
  useLayoutEffect(() => {
    loadedRef.current = loaded;
  });
  // The unloaded months last seen in view.
  const inView = useRef<string[]>([]);

  const ensure = useCallback(
    (month: string) => {
      const signal = activeRead.current;
      if (!signal || signal.aborted || loading.current.has(month) || loadedRef.current.get(month)?.assets) return;
      loading.current.add(month);
      loadMonth(libraryId, month, signal)
        .then(
          (assets) => {
            if (!signal.aborted) setLoaded((value) => new Map(value).set(month, { assets }));
          },
          () => {
            if (!signal.aborted) setLoaded((value) => new Map(value).set(month, { failed: true }));
          },
        )
        .finally(() => {
          if (!signal.aborted) loading.current.delete(month);
        });
    },
    [libraryId],
  );

  // A new library starts over; a refresh reloads the months already shown
  // and swaps them in at once, so nothing flickers.
  const libraryRef = useRef(libraryId);
  const reload = useEffectEvent(() => {
    const fresh = libraryRef.current !== libraryId;
    const first = fresh || months === undefined;
    libraryRef.current = libraryId;
    const controller = new AbortController();
    const { signal } = controller;
    activeRead.current = signal;
    loading.current.clear();
    if (first) setInitialError(undefined);
    if (fresh) {
      setMonths(undefined);
      setLoaded(new Map());
    }
    void (async () => {
      try {
        const nextMonths = await listTimelineMonths(libraryId);
        if (signal.aborted) return;
        const keep = fresh
          ? []
          : [...loadedRef.current.entries()]
              .filter(([month, state]) => state.assets && nextMonths.some((item) => item.month === month))
              .map(([month]) => month);
        const reloaded = await Promise.all(
          keep.map(async (month) => [month, { assets: await loadMonth(libraryId, month, signal) }] as const),
        );
        if (signal.aborted) return;
        setInitialError(undefined);
        setMonths(nextMonths);
        setLoaded(new Map(reloaded));
        setThumbnailRevision((version) => version + 1);
        onReloaded();
        // Months in view that were loading when the refresh began load again.
        for (const month of inView.current)
          if (!keep.includes(month) && nextMonths.some((item) => item.month === month)) ensure(month);
      } catch (caught) {
        if (signal.aborted) return;
        const message = messageOf(caught);
        if (first) setInitialError(message);
        else onError(message);
      }
    })();
    return () => controller.abort();
  });
  useEffect(() => reload(), [libraryId, refreshKey, attempt]);

  const visible = useMemo(() => {
    if (!hidden.size) return loaded;
    const filtered = new Map<string, MonthState>();
    for (const [month, state] of loaded)
      filtered.set(month, state.assets ? { assets: state.assets.filter((asset) => !hidden.has(asset.id)) } : state);
    return filtered;
  }, [loaded, hidden]);
  const entries = useMemo(
    () => timelineEntries(months ?? [], visible, pending, width, rowHeight),
    [months, visible, pending, width, rowHeight],
  );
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
            state.assets ? { assets: state.assets.map((asset) => ready.get(asset.id) ?? asset) } : state,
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
  const total = months?.reduce((sum, month) => sum + (visible.get(month.month)?.assets?.length ?? month.photos), 0);
  const videos = months?.reduce(
    (sum, month) =>
      sum + (visible.get(month.month)?.assets?.filter((asset) => asset.video).length ?? month.videos ?? 0),
    0,
  );
  const reportCount = useEffectEvent(onCount);
  useEffect(() => reportCount(total, videos), [total, videos]);

  const renderTile = useTileRenderer(props, props.badge);
  const renderEntry = (entry: Entry): ReactNode => {
    switch (entry.kind) {
      case "month":
        return (
          <div className={styles.phMonth}>
            <h2>{entry.label}</h2>
            <small>{entry.videos ? countLabel(entry.photos, entry.videos, " · ") : `${entry.photos} 张`}</small>
          </div>
        );
      case "day":
        return <DayHeader entry={entry} selected={props.selected} onSelect={props.onSelectGroup} />;
      case "heading":
        return (
          <div className={styles.phHeading}>
            <h2>{entry.label}</h2>
            {entry.detail && <small>{entry.detail}</small>}
          </div>
        );
      case "placeholder":
        return entry.failed ? (
          <div className={`${styles.phSkeleton} ${styles.failed}`}>
            <span>这个月的照片没能载入</span>
            <button
              type="button"
              onClick={() => {
                setLoaded((value) => {
                  const next = new Map(value);
                  next.delete(entry.month);
                  return next;
                });
                ensure(entry.month);
              }}
            >
              <RotateCcw />
              重试
            </button>
          </div>
        ) : (
          <div
            className={styles.phSkeleton}
            style={{ ["--row" as string]: `${rowHeight + 4}px` }}
            aria-label={`正在载入${entry.label}`}
          />
        );
      default:
        return null;
    }
  };

  return (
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
        inView.current = range.flatMap((entry) => (entry.kind === "placeholder" ? [entry.month] : []));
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
            text={initialError}
            action={
              <button
                type="button"
                className={styles.phButton}
                onClick={() => {
                  setInitialError(undefined);
                  setAttempt((value) => value + 1);
                }}
              >
                <RotateCcw />
                重试
              </button>
            }
          />
        </EmptyPlace>
      ) : (
        !entries.length && (months ? props.empty : <Loading topInset={props.topInset} />)
      )}
    </PhotoScroller>
  );
}
