import { useInfiniteQuery } from "@tanstack/react-query";
import { ImagePlus, Play } from "lucide-react";
import { motion } from "motion/react";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";

import { APIError } from "../api/client";
import type { FamilyAlbumPage, FamilyAlbumPhoto } from "../api.generated";
import { type FamilyBaby, familyError, getAlbum } from "./api";
import { useFamily } from "./context";
import styles from "./family.module.css";
import { monthLabel } from "./format";
import { Lightbox, photoLayout } from "./Lightbox";
import { aspectOf, MonthTitle, Thumb } from "./parts";
import { familyQueryClient } from "./queries";

type Page = (FamilyAlbumPage & { kind: "photos" }) | { kind: "denied"; message: string };

async function readPage(babyId: string, cursor: string, signal: AbortSignal): Promise<Page> {
  try {
    return { ...(await getAlbum(babyId, cursor, signal)), kind: "photos" };
  } catch (error) {
    if (error instanceof APIError && (error.status === 401 || error.status === 403 || error.status === 404))
      return { kind: "denied", message: familyError(error) };
    throw error;
  }
}

function albumPhotos(pages: Page[]): FamilyAlbumPhoto[] {
  const photos: FamilyAlbumPhoto[] = [];
  const seen = new Set<string>();
  for (const page of pages) {
    if (page.kind === "denied") continue;
    for (const photo of page.photos) {
      // A photo can move behind the cursor between successful reads.
      if (seen.has(photo.assetId)) continue;
      seen.add(photo.assetId);
      photos.push(photo);
    }
  }
  return photos;
}

type Props = { baby: FamilyBaby; version: number; onAdd: () => void };

// The tab's queries and visible photos belong to this reader and channel.
// Returning to either is a fresh open, not a continuation of old cursors.
export function Album(props: Props) {
  const { userId } = useFamily();
  return <AlbumForChannel key={JSON.stringify([userId, props.baby.id])} {...props} />;
}

// Album is 云相册: the channel's photos and videos, newest first, grouped by
// the month of life they were taken in.
function AlbumForChannel({ baby, version, onAdd }: Props) {
  const [queries] = useState(familyQueryClient);
  const [restart, setRestart] = useState(0);
  const [opened, setOpened] = useState<{ index: number; aspect?: number }>();
  const end = useRef<HTMLDivElement>(null);
  const album = useInfiniteQuery(
    {
      // A new channel version always starts at the head. Query retires the
      // old generation and aborts its signal when this observer leaves it.
      queryKey: ["family", "album", baby.id, version, restart],
      queryFn: ({ pageParam, signal }) => readPage(baby.id, pageParam, signal),
      initialPageParam: "",
      getNextPageParam: (last, _pages, _cursor, cursors) =>
        last.kind === "photos" && last.next && !cursors.includes(last.next) ? last.next : undefined,
    },
    queries,
  );
  const last = album.data?.pages.at(-1);
  const denied = last?.kind === "denied" ? last : undefined;
  const [shown, setShown] = useState<{ source: typeof album.data; photos: FamilyAlbumPhoto[] }>();
  // Keep the last coherent display while this channel's new head is pending
  // or temporarily unavailable. Its old cursor is never used for new reads.
  if (denied) {
    if (shown) setShown(undefined);
    if (opened) setOpened(undefined);
  } else if (album.data && album.data !== shown?.source) {
    const photos = albumPhotos(album.data.pages);
    // The viewer owns its current index, which may no longer be the index
    // originally opened. A replacement can keep it only if every old index
    // still names the same photo. Close before rendering any changed index.
    if (opened && shown?.photos.some((photo, index) => photos[index]?.assetId !== photo.assetId)) setOpened(undefined);
    setShown({ source: album.data, photos });
  }
  const photos = denied ? undefined : shown?.photos;

  const next =
    !album.isError && !album.isFetching && album.hasNextPage && last?.kind === "photos" ? last.next : undefined;
  const readMore = () => void album.fetchNextPage({ cancelRefetch: false });
  const readVisibleTail = useEffectEvent(() => {
    if (next) readMore();
  });
  // Each observer admits one read of the current tail. A failed page stays
  // failed until an explicit retry, even if the edge remains in view.
  useEffect(() => {
    const target = end.current;
    if (!target || !next) return;
    let active = true;
    const stop = () => {
      active = false;
      observer.disconnect();
    };
    const observer = new IntersectionObserver((entries) => {
      if (!active || !entries.some((entry) => entry.isIntersecting)) return;
      stop();
      readVisibleTail();
    });
    observer.observe(target);
    return stop;
  }, [next]);

  const readFromStart = () => setRestart((value) => value + 1);
  const readingHead = album.isPending || (album.isFetching && !album.isFetchingNextPage);
  const headError =
    denied?.message ?? (album.isError && !album.isFetchNextPageError ? familyError(album.error) : undefined);
  const retryHead = headError && (
    <AlbumRetry
      message={`无法读取云相册：${headError}`}
      label="重试读取云相册"
      busy={album.isFetching}
      onRetry={denied ? readFromStart : () => void album.refetch({ cancelRefetch: false })}
    />
  );
  const tailError = album.isFetchNextPageError ? album.error : undefined;
  const invalidCursor = tailError instanceof APIError && tailError.status === 422;
  const headLoader = <span className="loader" role="status" aria-label="正在读取云相册" />;

  const groups = useMemo(() => {
    const result: Array<{ month: number; photos: FamilyAlbumPhoto[] }> = [];
    for (const photo of photos ?? []) {
      const last = result.at(-1);
      if (last && last.month === photo.monthOfLife) last.photos.push(photo);
      else result.push({ month: photo.monthOfLife, photos: [photo] });
    }
    return result;
  }, [photos]);

  if (!photos?.length) {
    if (retryHead) return retryHead;
    if (readingHead || !photos) return headLoader;
    return (
      <div className={styles.fcBlank}>
        <h2>还没有照片视频</h2>
        <button type="button" className={styles.fcPrimary} onClick={onAdd}>
          <ImagePlus size={15} /> 上传照片视频
        </button>
      </div>
    );
  }
  return (
    <div className={styles.fcAlbum}>
      {retryHead}
      {readingHead && headLoader}
      {groups.map((group) => (
        <section key={group.month} className={styles.fcMonth} aria-label={monthLabel(group.month)}>
          <header className={styles.fcMonthHead}>
            <h2>
              <MonthTitle month={group.month} />
            </h2>
            <small>{group.photos.length} 项</small>
          </header>
          <div className={styles.fcAlbumGrid}>
            {group.photos.map((photo) => (
              <motion.button
                key={photo.assetId}
                layoutId={photoLayout("album", photo.assetId)}
                type="button"
                className={styles.fcAlbumTile}
                onClick={(event) => setOpened({ index: photos.indexOf(photo), aspect: aspectOf(event.currentTarget) })}
                aria-label={`查看这${photo.video ? "段视频" : "张照片"}`}
                transition={{ type: "spring", stiffness: 320, damping: 34 }}
              >
                <Thumb assetId={photo.assetId} />
                {photo.video && (
                  <span className={styles.fcVideoMark} aria-hidden="true">
                    <Play size={12} fill="currentColor" />
                  </span>
                )}
              </motion.button>
            ))}
          </div>
        </section>
      ))}
      <div ref={end} className={styles.fcAlbumEnd}>
        {album.isFetchingNextPage && <span className="loader small" role="status" aria-label="正在读取更多照片" />}
        {tailError && (
          <AlbumRetry
            message={invalidCursor ? "无法从当前位置继续读取云相册。" : `无法读取更多照片：${familyError(tailError)}`}
            label={invalidCursor ? "重新读取云相册" : "重试读取更多照片"}
            busy={album.isFetching}
            onRetry={invalidCursor ? readFromStart : readMore}
          />
        )}
      </div>
      <Lightbox
        scope="album"
        photos={photos}
        opened={opened?.index}
        aspect={opened?.aspect}
        onClose={() => setOpened(undefined)}
      />
    </div>
  );
}

function AlbumRetry({
  message,
  label,
  busy,
  onRetry,
}: {
  message: string;
  label: string;
  busy: boolean;
  onRetry: () => void;
}) {
  return (
    <div className={styles.fcAlbumRetry}>
      <p className={styles.fcProblem} role="alert">
        {message}
      </p>
      <button type="button" className={styles.fcSecondary} disabled={busy} onClick={onRetry}>
        {label}
      </button>
    </div>
  );
}
