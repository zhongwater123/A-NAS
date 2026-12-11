import { Check, CircleAlert, Copy, Film, Play, RotateCcw } from "lucide-react";
import { DragEvent, MouseEvent, memo, PointerEvent, ReactNode, useRef } from "react";

import { lastPointerWasTouch } from "../lib/touch";
import { displayURL, type PhotoAsset, previewURL } from "./api";
import type { Box, PendingPhoto } from "./layout";
import { clock } from "./model";
import styles from "./photos.module.css";

export const dragType = "application/x-a-nas-photos";

interface Props {
  box: Box<PhotoAsset>;
  selected: boolean;
  selecting: boolean;
  onOpen: (asset: PhotoAsset, image: HTMLImageElement | null) => void;
  onToggle: (asset: PhotoAsset, event: MouseEvent) => void;
  onCheckDown?: (asset: PhotoAsset, event: PointerEvent) => void;
  // onDragIds names the photos a drag carries: the selection when the tile
  // is part of it, otherwise the tile alone.
  onDragIds?: (asset: PhotoAsset) => string[];
  badge?: ReactNode;
}

// Tile is one photo of the grid. A click opens it, or toggles it while
// photos are being selected; the check in its corner always toggles.
export const Tile = memo(function Tile({
  box,
  selected,
  selecting,
  onOpen,
  onToggle,
  onCheckDown,
  onDragIds,
  badge,
}: Props) {
  const asset = box.item;
  // A press on the check swipes over other photos; it must not drag the tile.
  const fromCheck = useRef(false);
  const dragStart = (event: DragEvent<HTMLDivElement>) => {
    if (fromCheck.current) {
      event.preventDefault();
      return;
    }
    const ids = onDragIds?.(asset) ?? [asset.id];
    event.dataTransfer.setData(dragType, JSON.stringify(ids));
    event.dataTransfer.effectAllowed = "copy";
    const ghost = document.createElement("div");
    ghost.className = styles.phDragGhost;
    ghost.textContent = ids.length > 1 ? `${ids.length} 张照片` : asset.name;
    document.body.appendChild(ghost);
    event.dataTransfer.setDragImage?.(ghost, 16, 16);
    window.setTimeout(() => ghost.remove());
  };
  return (
    <div
      className={`${styles.phTile}${selected ? ` ${styles.selected}` : ""}${selecting ? ` ${styles.selecting}` : ""}${asset.video ? ` ${styles.video}` : ""}`}
      style={{ left: box.left, width: box.width, height: box.height }}
      data-asset-id={asset.id}
      draggable={Boolean(onDragIds)}
      onDragStart={onDragIds ? dragStart : undefined}
    >
      <button
        type="button"
        className={styles.phTileOpen}
        aria-label={`查看 ${asset.name}`}
        onClick={(event) => {
          if (selecting || event.shiftKey || event.ctrlKey || event.metaKey) onToggle(asset, event);
          else onOpen(asset, event.currentTarget.querySelector("img"));
        }}
        // On a phone a long press selects the photo, as in the phone's own
        // gallery; taps then add to the selection.
        onContextMenu={(event) => {
          if (!lastPointerWasTouch()) return;
          event.preventDefault();
          if (!selected) onToggle(asset, event);
        }}
      >
        <img
          src={previewURL(asset)}
          alt={asset.name}
          loading="lazy"
          decoding="async"
          draggable={false}
          onLoad={(event) => event.currentTarget.classList.add(styles.loaded)}
          onError={(event) => {
            // A thumbnail reported ready can still be missing until the
            // photo service renders it again; the original shows instead.
            // A video whose frame cannot be rendered shows that it is one.
            const original = displayURL(asset);
            if (event.currentTarget.getAttribute("src") !== original) event.currentTarget.src = original;
            else if (asset.video) event.currentTarget.closest(`.${styles.phTile}`)?.classList.add(styles.noPicture);
          }}
        />
        {asset.video && (
          <span className={styles.phTileFilm} aria-hidden="true">
            <Film />
          </span>
        )}
      </button>
      <button
        type="button"
        role="checkbox"
        aria-checked={selected}
        aria-label={`选择 ${asset.name}`}
        className={styles.phCheck}
        onPointerDown={(event) => {
          fromCheck.current = true;
          window.addEventListener(
            "pointerup",
            () => {
              fromCheck.current = false;
            },
            { once: true },
          );
          onCheckDown?.(asset, event);
        }}
        onClick={(event) => onToggle(asset, event)}
      >
        <Check strokeWidth={3} />
      </button>
      {asset.duplicate === "duplicate" && (
        <span className={styles.phTileBadge} title="本图库中已有相同照片">
          <Copy />
          重复
        </span>
      )}
      {asset.motion && <span className={styles.phMotionBadge}>动态照片</span>}
      {asset.video && (
        <span className={styles.phTileVideo} title={`视频 · ${clock(asset.video.duration)}`}>
          <Play />
          {clock(asset.video.duration)}
        </span>
      )}
      {badge}
    </div>
  );
});

// PendingTile is a photo or video being uploaded: a photo by a small copy
// once one is drawn, a video by its first frame where the browser decodes it.
export function PendingTile({ box, onRetry }: { box: Box<PendingPhoto>; onRetry: (key: string) => void }) {
  const item = box.item;
  const circumference = 2 * Math.PI * 15;
  return (
    <div
      className={`${styles.phTile} ${styles.phPending} ${styles[item.state] ?? ""}${item.video ? ` ${styles.video}` : ""}`}
      style={{ left: box.left, width: box.width, height: box.height }}
      title={item.error ?? item.name}
    >
      {item.video ? (
        <>
          <span className={styles.phTileFilm} aria-hidden="true">
            <Film />
          </span>
          <video
            src={`${item.url}#t=0.1`}
            aria-label={item.name}
            className={styles.loaded}
            muted
            playsInline
            preload="metadata"
          />
          <span className={styles.phTileVideo}>
            <Play />
            视频
          </span>
        </>
      ) : (
        item.url && <img src={item.url} alt={item.name} className={styles.loaded} draggable={false} />
      )}
      {item.state === "failed" && item.lasting ? (
        <span className={styles.phPendingFailed}>
          <CircleAlert />
          <span>{item.error ?? "上传失败"}</span>
        </span>
      ) : item.state === "failed" ? (
        <button
          type="button"
          className={styles.phPendingFailed}
          aria-label={`重试上传 ${item.name}`}
          onClick={() => onRetry(item.key)}
        >
          <CircleAlert />
          <span>{item.error ?? "上传失败"}</span>
          <small>
            <RotateCcw />
            重试
          </small>
        </button>
      ) : (
        item.state !== "done" && (
          <svg
            className={styles.phProgressRing}
            viewBox="0 0 36 36"
            role="progressbar"
            aria-label={`正在上传 ${item.name}`}
            aria-valuenow={Math.round(item.progress * 100)}
          >
            <circle cx="18" cy="18" r="15" className={styles.track} />
            <circle
              cx="18"
              cy="18"
              r="15"
              className={styles.value}
              strokeDasharray={circumference}
              strokeDashoffset={circumference * (1 - (item.state === "waiting" ? 0 : Math.max(0.04, item.progress)))}
            />
          </svg>
        )
      )}
    </div>
  );
}
