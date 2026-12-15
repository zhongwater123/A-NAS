import { CircleAlert, FolderPlus, Images } from "lucide-react";
import type { ReactNode } from "react";

import { type PhotoAlbum, thumbnailURL } from "./api";
import styles from "./photos.module.css";
import type { AlbumList } from "./useAlbumList";

interface AlbumsProps {
  readOnly: boolean;
  view: AlbumList;
  topInset: number;
  onOpen: (album: PhotoAlbum) => void;
  onCreate: () => void;
}

export function AlbumReadNotice({ view, compact }: { view: AlbumList; compact?: boolean }) {
  return (
    <div className={compact ? styles.phNavEmpty : undefined}>
      <p role="alert">
        {view.albums?.length ? "相册列表刷新失败，以下是上次的结果" : "相册列表读取失败"}。{view.error}
      </p>
      <button type="button" className={styles.phButton} disabled={view.fetching} onClick={view.retry}>
        重试读取相册
      </button>
    </div>
  );
}

// AlbumsView shows a library's albums as covers. A library of one's own
// without albums shows just the card that makes one, so that card waits for
// a list too: beside a failed read it would say there are none.
export function AlbumsView({ readOnly, view, topInset, onOpen, onCreate }: AlbumsProps) {
  const { albums, error, available } = view;
  return (
    <div className={styles.phCardsScroll} style={{ paddingTop: topInset }}>
      {error && <AlbumReadNotice view={view} />}
      {!available ? (
        <Empty icon={<CircleAlert />} title="图库暂时不可用" text="请选择仍可访问的图库。" />
      ) : albums === undefined ? (
        !error && <Loading topInset={0} />
      ) : (
        <div className={styles.phCards}>
          {!readOnly && (
            <button type="button" className={`${styles.phCard} ${styles.phCardNew}`} onClick={onCreate}>
              <span className={styles.phCardCover}>
                <FolderPlus />
              </span>
              <strong>新建相册</strong>
              <small>相册只是分组，照片不会被复制</small>
            </button>
          )}
          {albums.map((album) => (
            <button
              type="button"
              key={album.id}
              className={styles.phCard}
              aria-label={`打开相册 ${album.name}`}
              onClick={() => onOpen(album)}
            >
              <span className={styles.phCardCover}>
                {album.coverId ? <img src={thumbnailURL(album.coverId)} alt="" loading="lazy" /> : <Images />}
              </span>
              <strong>{album.name}</strong>
              <small>{album.photos} 张</small>
            </button>
          ))}
          {readOnly && !albums.length && !error && (
            <Empty icon={<Images />} title="没有相册" text="这个图库还没有相册。" />
          )}
        </div>
      )}
    </div>
  );
}

// EmptyPlace is where a grid shows its empty state. A taller toolbar, such as
// one with a search box under it, moves it down with it; below puts it after
// what the grid already shows instead of over it.
export function EmptyPlace({ topInset, below, children }: { topInset: number; below?: boolean; children: ReactNode }) {
  return (
    <div className={styles.phEmptyPlace} style={below ? { position: "static" } : { top: Math.max(0, topInset - 72) }}>
      {children}
    </div>
  );
}

// Loading stands for a grid whose first read has not answered yet.
export function Loading({ topInset }: { topInset: number }) {
  return (
    <div className={styles.phLoading} style={{ paddingTop: topInset }}>
      <span className={styles.phSpinner} />
    </div>
  );
}

export function Empty({
  icon,
  title,
  text,
  action,
}: {
  icon: ReactNode;
  title: string;
  text: string;
  action?: ReactNode;
}) {
  return (
    <div className={styles.phEmpty}>
      <span className={styles.phEmptyIcon}>{icon}</span>
      <strong>{title}</strong>
      <p>{text}</p>
      {action}
    </div>
  );
}
