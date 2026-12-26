import {
  Clock3,
  Disc3,
  FolderCog,
  FolderOpen,
  Heart,
  Library,
  Loader2,
  Mic2,
  Plus,
  RefreshCw,
  Search,
  Tags,
  X,
} from "lucide-react";
import { DragEvent, ReactNode, RefObject, useMemo, useState } from "react";

import { errorCodeText } from "../api/errorMessages";
import { composing } from "../lib/keys";
import type { MusicStatus, Track } from "./api";
import { carriesTracks, Mosaic, MusicReadNotice, type Place, readDrag, useMusic } from "./context";
import styles from "./music.module.css";
import { playlistCovers, SearchField } from "./views";

interface Props {
  place: Place;
  query: string;
  searchRef: RefObject<HTMLInputElement | null>;
  status?: MusicStatus;
  libraryReady: boolean;
  scanRequest?: "starting" | "unknown" | "checking" | "check-failed" | "observed" | "rejected";
  catalogRefresh?: "reading" | "failed";
  onRetryCatalog: () => void;
  onReadScanStatus: () => void;
  counts: { tracks: number; albums: number; artists: number; genres: number; favorites: number };
  onPlace: (place: Place) => void;
  onQuery: (query: string) => void;
  onCreatePlaylist: (ids?: string[]) => void;
  canCreatePlaylist: boolean;
  createRecovery?: "unknown" | "reading";
  onCheckCreate: () => void;
  onRescan: () => void;
  onSources: () => void;
}

// Sidebar is the left column: search, the library's ways in, the member's
// own collections and playlists, and how far the library is organised.
export function Sidebar({
  place,
  query,
  searchRef,
  status,
  libraryReady,
  scanRequest,
  catalogRefresh,
  onRetryCatalog,
  onReadScanStatus,
  counts,
  onPlace,
  onQuery,
  onCreatePlaylist,
  canCreatePlaylist,
  createRecovery,
  onCheckCreate,
  onRescan,
  onSources,
}: Props) {
  const music = useMusic();
  const is = (kind: Place["kind"], ...also: Place["kind"][]) => place.kind === kind || also.includes(place.kind);
  const link = (target: Place, icon: ReactNode, label: string, active: boolean, count?: number) => (
    <button
      type="button"
      className={active ? styles.active : ""}
      aria-current={active ? "page" : undefined}
      onClick={() => onPlace(target)}
    >
      {icon}
      <span>{label}</span>
      {count !== undefined && count > 0 && <small>{count.toLocaleString("zh-CN")}</small>}
    </button>
  );
  return (
    <nav className={styles.muSidebar} aria-label="音乐导航">
      <button
        type="button"
        className={`${styles.muSearchIcon}${place.kind === "search" ? ` ${styles.active}` : ""}`}
        aria-label="搜索"
        onClick={() => onPlace({ kind: "search" })}
      >
        <Search />
      </button>
      <SearchField
        className={`${styles.muSearch}${place.kind === "search" ? ` ${styles.active}` : ""}`}
        ref={searchRef}
        value={query}
        onChange={(value) => {
          onQuery(value);
          if (place.kind !== "search") onPlace({ kind: "search" });
        }}
        onFocus={() => {
          if (place.kind !== "search") onPlace({ kind: "search" });
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !composing(event.nativeEvent)) {
            onQuery("");
            event.currentTarget.blur();
          }
        }}
      >
        {query && (
          <button
            type="button"
            aria-label="清除搜索"
            onClick={(event) => {
              if (
                event.detail === 0 &&
                place.kind === "search" &&
                event.currentTarget.ownerDocument.activeElement === event.currentTarget
              ) {
                searchRef.current?.focus();
              }
              onQuery("");
            }}
          >
            <X />
          </button>
        )}
      </SearchField>

      <div className={styles.muNavScroll}>
        <div className={styles.muNav}>
          {link({ kind: "songs" }, <Library />, "音乐库", is("songs"), counts.tracks)}
          {link({ kind: "folders" }, <FolderOpen />, "文件夹", is("folders"))}
          {link({ kind: "albums" }, <Disc3 />, "专辑", is("albums", "album"), counts.albums)}
          {link({ kind: "genres" }, <Tags />, "类型", is("genres", "genre"), counts.genres)}
          {link({ kind: "artists" }, <Mic2 />, "歌手", is("artists", "artist"), counts.artists)}
        </div>

        <p className={styles.muNavLabel}>我的</p>
        <div className={styles.muNav}>
          {link({ kind: "recent" }, <Clock3 />, "最近播放", is("recent"))}
          <DropLink
            active={is("favorites")}
            onDrop={music.favoritesReady ? (ids) => music.markFavorites(ids, true) : undefined}
            onClick={() => onPlace({ kind: "favorites" })}
          >
            <Heart />
            <span>我的收藏</span>
            {counts.favorites > 0 && <small>{counts.favorites}</small>}
          </DropLink>
        </div>

        <div className={`${styles.muNavLabel} ${styles.withAction}`}>
          <span>歌单</span>
          {libraryReady && !music.playlistsPending && (
            <button
              type="button"
              aria-label="新建歌单"
              title="新建歌单"
              disabled={!canCreatePlaylist}
              onClick={() => onCreatePlaylist()}
            >
              <Plus />
            </button>
          )}
        </div>
        {createRecovery && (
          <button type="button" disabled={createRecovery === "reading"} onClick={onCheckCreate}>
            核对歌单
          </button>
        )}
        {libraryReady &&
          (music.playlistsPending ? (
            <MusicReadNotice name="歌单" read={music.playlistsPending} />
          ) : (
            <div className={`${styles.muNav} ${styles.muPlaylists}`}>
              {music.playlists.map((playlist) => {
                const active = place.kind === "playlist" && place.id === playlist.id;
                return (
                  <DropLink
                    key={playlist.id}
                    active={active}
                    onDrop={(ids) => music.addToPlaylist(playlist.id, ids)}
                    onClick={() => onPlace({ kind: "playlist", id: playlist.id })}
                  >
                    <PlaylistThumb trackIds={playlist.trackIds} tracks={music.index.byId} name={playlist.name} />
                    <span>{playlist.name}</span>
                    <small>{playlist.trackIds.length || ""}</small>
                  </DropLink>
                );
              })}
              {canCreatePlaylist && (
                <DropLink
                  active={false}
                  className={styles.muNewPlaylist}
                  onDrop={(ids) => onCreatePlaylist(ids)}
                  onClick={() => onCreatePlaylist()}
                >
                  <span className={`${styles.muNavThumb} ${styles.add}`}>
                    <Plus />
                  </span>
                  <span>{music.playlists.length ? "新建歌单" : "新建第一个歌单"}</span>
                </DropLink>
              )}
            </div>
          ))}
      </div>

      <LibraryCard
        status={status}
        libraryReady={libraryReady}
        scanRequest={scanRequest}
        catalogRefresh={catalogRefresh}
        onRetryCatalog={onRetryCatalog}
        onReadScanStatus={onReadScanStatus}
        loadedTrackCount={counts.tracks}
        onRescan={onRescan}
        onSources={onSources}
      />
    </nav>
  );
}

// The player can change without changing artwork. Only the edited playlist
// or a new library index needs to look up its tracks again.
function PlaylistThumb({
  trackIds,
  tracks,
  name,
}: {
  trackIds: readonly string[];
  tracks: ReadonlyMap<string, Track>;
  name: string;
}) {
  const covers = useMemo(() => playlistCovers(trackIds, tracks), [trackIds, tracks]);
  return (
    <span className={styles.muNavThumb}>
      <Mosaic coverIds={covers} name={name} />
    </span>
  );
}

// DropLink is a sidebar entry that takes songs dragged from a list.
function DropLink({
  active,
  className = "",
  onDrop,
  onClick,
  children,
}: {
  active: boolean;
  className?: string;
  onDrop?: (ids: string[]) => void;
  onClick: () => void;
  children: ReactNode;
}) {
  const [over, setOver] = useState(false);
  return (
    <button
      type="button"
      className={`${className}${active ? ` ${styles.active}` : ""}${over ? ` ${styles.drop}` : ""}`}
      aria-current={active ? "page" : undefined}
      onClick={onClick}
      onDragOver={(event: DragEvent) => {
        if (onDrop && carriesTracks(event.dataTransfer)) {
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
          setOver(true);
        }
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(event: DragEvent) => {
        setOver(false);
        if (!onDrop) return;
        const payload = readDrag(event.dataTransfer);
        if (!payload) return;
        event.preventDefault();
        onDrop(payload.ids);
      }}
    >
      {children}
    </button>
  );
}

const phaseLabels = { listing: "正在查找音乐文件", reading: "正在读取歌曲信息", measuring: "正在计算歌曲时长" };

function LibraryCard({
  status,
  libraryReady,
  scanRequest,
  catalogRefresh,
  onRetryCatalog,
  onReadScanStatus,
  loadedTrackCount,
  onRescan,
  onSources,
}: {
  status?: MusicStatus;
  libraryReady: boolean;
  scanRequest?: Props["scanRequest"];
  catalogRefresh?: Props["catalogRefresh"];
  onRetryCatalog: () => void;
  onReadScanStatus: () => void;
  loadedTrackCount: number;
  onRescan: () => void;
  onSources: () => void;
}) {
  const unknown = scanRequest === "unknown" || scanRequest === "checking" || scanRequest === "check-failed";
  const starting = scanRequest === "starting";
  const scanning = !unknown && !starting && status?.scan.state === "scanning";
  const scan = status?.scan;
  const share = scan && scan.total ? scan.done / scan.total : 0;
  let title = status
    ? `${loadedTrackCount.toLocaleString("zh-CN")} 首歌曲`
    : libraryReady
      ? "音乐库"
      : "正在打开音乐库";
  let detail = status ? "音乐库已是最新" : "等待扫描";
  if (starting) detail = "正在请求扫描";
  else if (scanRequest === "checking") detail = "正在读取扫描状态";
  else if (scanRequest === "check-failed") detail = "暂未读到扫描状态";
  else if (unknown) detail = "未收到扫描确认";
  else if (scanning) {
    title = phaseLabels[scan!.phase ?? "listing"];
    detail = scan!.total
      ? `${scan!.done.toLocaleString("zh-CN")} / ${scan!.total.toLocaleString("zh-CN")}`
      : `已有 ${status!.tracks.toLocaleString("zh-CN")} 首`;
  } else if (scanRequest === "rejected") detail = "扫描请求未发送";
  else if (scan?.error === "volume_unavailable") detail = errorCodeText("volume_unavailable")!;
  else if (scan?.error) detail = "上次整理没有完成";
  else if (catalogRefresh) {
    title = `已载入 ${loadedTrackCount.toLocaleString("zh-CN")} 首歌曲`;
    detail =
      scanRequest === "observed"
        ? catalogRefresh === "failed"
          ? "暂未读取到更新后的歌曲"
          : "正在读取更新后的歌曲"
        : catalogRefresh === "failed"
          ? "扫描已完成，暂未读取到最新歌曲"
          : "扫描已完成，正在读取歌曲";
  } else if (scanRequest === "observed") detail = "当前未在扫描";
  const busy = starting || scanning || scanRequest === "checking" || (!unknown && catalogRefresh === "reading");
  const action = unknown ? "查看扫描状态" : catalogRefresh ? "重试读取歌曲" : "重新扫描音乐库";
  return (
    <div
      className={`${styles.muLibraryCard}${scanning ? ` ${styles.scanning}` : ""}${scan?.error || unknown || scanRequest === "rejected" || catalogRefresh === "failed" ? ` ${styles.problem}` : ""}`}
      role="status"
      aria-label="音乐库状态"
    >
      <div className={styles.muLibraryText}>
        <strong>{title}</strong>
        <small>{detail}</small>
        {scanning && (
          <span className={styles.muLibraryBar}>
            <span
              style={{ width: `${scan!.total ? Math.max(4, share * 100) : 12}%` }}
              className={scan!.total ? "" : styles.indeterminate}
            />
          </span>
        )}
      </div>
      <button
        type="button"
        className={`${styles.muIconButton} ${styles.small}`}
        aria-label={action}
        title={action}
        disabled={!libraryReady || busy}
        onClick={unknown ? onReadScanStatus : catalogRefresh ? onRetryCatalog : onRescan}
      >
        {busy ? <Loader2 className={styles.spin} /> : <RefreshCw />}
      </button>
      <button
        type="button"
        className={`${styles.muIconButton} ${styles.small}`}
        aria-label="音乐文件夹"
        title="音乐文件夹"
        disabled={!libraryReady}
        onClick={onSources}
      >
        <FolderCog />
      </button>
    </div>
  );
}
