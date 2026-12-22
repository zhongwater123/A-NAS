import { ChevronsDown, CircleAlert, RotateCcw, ScanText } from "lucide-react";
import { ReactNode, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { ErrorDomain } from "../api/errorMessages";
import type { PhotoAsset, PhotoPage } from "./api";
import { Empty, EmptyPlace, Loading } from "./Collections";
import { type GridProps, gridInset, useTileRenderer, useVideoThumbnails } from "./grid";
import { type Entry, flatEntries, type Split } from "./layout";
import { applyThumbnailStates } from "./nearbyThumbnails";
import { PhotoScroller, useContentWidth } from "./PhotoScroller";
import styles from "./photos.module.css";
import { useAssetPages } from "./useAssetPages";

interface Props extends GridProps {
  // listKey names the list; a new key starts it over.
  listKey: string;
  load: (cursor: string, signal: AbortSignal) => Promise<PhotoPage>;
  onPage?: (page: PhotoPage, first: boolean) => void;
  onCount?: (photos: number | undefined) => void;
  onError?: (message: string, initial: boolean) => void;
  // A scope change or an authoritative loss of access retires selection and viewer.
  onRetire?: () => void;
  renderInitialError?: (message: string, retry: () => void) => ReactNode;
  errorDomain?: ErrorDomain;
  badge?: (asset: PhotoAsset) => ReactNode;
  empty: ReactNode;
  // loading replaces the spinner shown until the first page arrives.
  loading?: ReactNode;
  end?: string;
  // splits start groups after that many of the loaded photos, each behind a divider.
  splits?: Split[];
}

// AssetGrid shows a list without dates, such as an album, search results or
// the trash, loading the next page as its end scrolls into view.
export function AssetGrid(props: Props) {
  const previous = useRef(props.listKey);
  const retire = useEffectEvent(() => props.onRetire?.());
  useLayoutEffect(() => {
    if (previous.current === props.listKey) return;
    previous.current = props.listKey;
    retire();
  }, [props.listKey]);

  return <AssetGridList key={props.listKey} {...props} />;
}

function AssetGridList(props: Props) {
  const { hidden, rowHeight, onAssets, onCount, splits, errorDomain = "photos" } = props;
  const scrollRef = useRef<HTMLDivElement>(null);
  const width = useContentWidth(scrollRef, gridInset);
  // Each accepted first page starts the nearby still-photo checks over.
  const [thumbnailRevision, setThumbnailRevision] = useState(0);
  const { assets, setAssets, complete, footer, refreshing, failure, retry, next, loadNext } = useAssetPages({
    ...props,
    errorDomain,
    onPage: (page, first) => {
      if (first) setThumbnailRevision((version) => version + 1);
      props.onPage?.(page, first);
    },
  });

  const shown = useMemo(() => assets?.filter((asset) => !hidden.has(asset.id)), [assets, hidden]);
  useVideoThumbnails(shown, (ready) => setAssets((value) => value?.map((asset) => ready.get(asset.id) ?? asset)));
  // Hidden photos leave the groups before them smaller.
  const shownSplits = useMemo(
    () =>
      assets
        ? splits?.map((split) => ({
            ...split,
            at: assets.slice(0, split.at).filter((asset) => !hidden.has(asset.id)).length,
          }))
        : undefined,
    [splits, assets, hidden],
  );
  const end = complete ? props.end : undefined;
  const entries = useMemo(
    () => flatEntries(shown ?? [], width, rowHeight, footer, end, shownSplits),
    [shown, width, rowHeight, footer, end, shownSplits],
  );
  const reportAssets = useEffectEvent(onAssets);
  const reportCount = useEffectEvent((photos: number | undefined) => onCount?.(photos));
  const total = complete ? shown?.length : undefined;
  useEffect(() => reportAssets(shown ?? []), [shown]);
  useEffect(() => reportCount(total), [total]);

  const retryButton = (label: string) =>
    retry && (
      <button type="button" className={styles.phButton} onClick={retry}>
        <RotateCcw />
        {label}
      </button>
    );
  const renderTile = useTileRenderer(props, props.badge);
  const renderEntry = (entry: Entry): ReactNode =>
    entry.kind === "more" ? (
      failure ? (
        <div className={styles.phMore} data-no-marquee>
          <span role="alert">
            {failure.kind === "retry" && "没能载入更多照片。 "}
            {failure.message}
          </span>
          {retryButton(failure.kind === "retry" ? "重试" : "重新载入")}
        </div>
      ) : (
        <div className={styles.phMore} role="status">
          <span className={styles.phSpinner} />
          正在载入更多
        </div>
      )
    ) : entry.kind === "end" ? (
      <div className={styles.phEnd}>{entry.text}</div>
    ) : entry.kind === "divider" ? (
      <div className={styles.phDivider} role="separator" aria-label={entry.title}>
        <span className={styles.phDividerTitle}>
          {entry.group === "text" ? <ScanText /> : <ChevronsDown />}
          {entry.title}
        </span>
        <small>{entry.text}</small>
      </div>
    ) : null;

  return (
    <PhotoScroller
      entries={entries}
      scrollRef={scrollRef}
      topInset={props.topInset}
      inset={gridInset}
      renderTile={renderTile}
      renderEntry={renderEntry}
      thumbnailRead={{
        scope: JSON.stringify([props.listKey, props.refreshKey, thumbnailRevision]),
        onSettled: (states) => setAssets((value) => value && applyThumbnailStates(value, states)),
      }}
      onRange={(inView) => {
        if (next && inView.some((entry) => entry.key === footer)) loadNext();
      }}
      notice={
        refreshing || (assets !== undefined && failure && !failure.cursor) ? (
          <div className={styles.phReadNotice} style={{ top: props.topInset + 8 }}>
            {failure ? (
              <>
                <span role="alert">没能刷新照片。 {failure.message}</span>
                {retryButton(failure.kind === "retry" ? "重试" : "重新载入")}
              </>
            ) : (
              <span role="status">正在刷新照片</span>
            )}
          </div>
        ) : undefined
      }
      onZoom={props.onZoom}
      onMarquee={props.onMarquee}
      onMarqueeEnd={props.onGestureEnd}
      onBackgroundClick={props.onBackgroundClick}
      floatingLabel={Boolean(splits?.length)}
      handle={props.scroller}
    >
      {assets === undefined ? (
        failure ? (
          <EmptyPlace topInset={props.topInset}>
            <div role="alert">
              {retry && props.renderInitialError && failure.kind !== "unavailable" ? (
                props.renderInitialError(failure.message, retry)
              ) : (
                <Empty
                  icon={<CircleAlert />}
                  title="没能载入照片"
                  text={failure.message}
                  action={retryButton(failure.kind === "retry" ? "重试" : "重新载入")}
                />
              )}
            </div>
          </EmptyPlace>
        ) : (
          (props.loading ?? <Loading topInset={props.topInset} />)
        )
      ) : (
        complete && !shown?.length && <EmptyPlace topInset={props.topInset}>{props.empty}</EmptyPlace>
      )}
    </PhotoScroller>
  );
}
