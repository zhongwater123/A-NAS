import {
  ArrowDownUp,
  ChevronRight,
  Clock3,
  Disc3,
  Folder as FolderIcon,
  FolderOpen,
  Heart,
  ListMusic,
  Mic2,
  Music2,
  Pencil,
  Play,
  Search,
  Shuffle,
  Tags,
  Trash2,
} from "lucide-react";
import {
  type ComponentProps,
  MouseEvent,
  memo,
  ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { composing } from "../lib/keys";
import { spaceLabel } from "../lib/spaces";
import { coverURL, type MusicSources, type Playlist, type Play as PlayRecord, type Track } from "./api";
import { Cover, Mosaic, type Music, type SourceRoot, useMusic } from "./context";
import {
  type Album,
  type Artist,
  artistKey,
  compareText,
  folderTracks,
  type Genre,
  hue,
  relativeTime,
  type SearchResults,
  type SongSort,
  sortTracks,
  sourceFolder,
  summary,
} from "./library";
import styles from "./music.module.css";
import { TrackList, type TrackListProps } from "./TrackList";

function Actions({ tracks, children }: { tracks: Track[]; children?: ReactNode }) {
  const { player } = useMusic();
  const ids = tracks.map((track) => track.id);
  return (
    <div className={styles.muHeroActions}>
      <button type="button" className={styles.muPrimary} disabled={!ids.length} onClick={() => player.play(ids, 0)}>
        <Play />
        <span>播放全部</span>
      </button>
      <button
        type="button"
        className={styles.muSecondary}
        disabled={!ids.length}
        onClick={() => player.playShuffled(ids)}
      >
        <Shuffle />
        <span>随机播放</span>
      </button>
      {children}
    </div>
  );
}

interface HeroProps {
  art: ReactNode;
  label: string;
  title: ReactNode;
  meta?: ReactNode;
  missing?: number;
  tracks: Track[];
  actions?: ReactNode;
  backdrop?: string;
  tone?: number;
}

// Hero heads a collection: its art, name, what it holds and how to play it.
function Hero({ art, label, title, meta, missing = 0, tracks, actions, backdrop, tone }: HeroProps) {
  return (
    <header
      className={`${styles.muHero}${backdrop || tone !== undefined ? ` ${styles.tinted}` : ""}`}
      style={tone !== undefined ? { ["--mu-tone" as string]: tone } : undefined}
    >
      {backdrop && (
        <span className={styles.muHeroBackdrop} style={{ backgroundImage: `url("${backdrop}")` }} aria-hidden="true" />
      )}
      <span className={styles.muHeroArt}>{art}</span>
      <div className={styles.muHeroText}>
        <small>{label}</small>
        <h1>{title}</h1>
        <p>{meta ?? `${summary(tracks)}${missing ? ` · ${missing} 首暂不可用` : ""}`}</p>
        <Actions tracks={tracks}>{actions}</Actions>
      </div>
    </header>
  );
}

function Unavailable({ icon, title }: { icon: ReactNode; title: string }) {
  return (
    <Empty icon={icon} title={title}>
      这些歌曲目前不在已读取的音乐库中。
    </Empty>
  );
}

function Heading({ title, meta, children }: { title: string; meta?: ReactNode; children?: ReactNode }) {
  return (
    <header className={styles.muHeading}>
      <div>
        <h1>{title}</h1>
        {meta && <p>{meta}</p>}
      </div>
      {children && <div className={styles.muHeadingTools}>{children}</div>}
    </header>
  );
}

function Empty({ icon, title, children }: { icon: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className={styles.muEmpty}>
      <span className={styles.muEmptyIcon}>{icon}</span>
      <h2>{title}</h2>
      {children && <p>{children}</p>}
    </div>
  );
}

function useList() {
  const scrollRef = useRef<HTMLDivElement>(null);
  const { player } = useMusic();
  const play = (tracks: Track[]) => (position: number) =>
    player.play(
      tracks.map((track) => track.id),
      position,
    );
  return { scrollRef, play };
}

function List(
  props: Omit<TrackListProps, "scrollRef" | "onPlay"> & {
    scrollRef: TrackListProps["scrollRef"];
    onPlay?: TrackListProps["onPlay"];
  },
) {
  const { player } = useMusic();
  return (
    <TrackList
      {...props}
      onPlay={
        props.onPlay ??
        ((position) =>
          player.play(
            props.tracks.map((track) => track.id),
            position,
          ))
      }
    />
  );
}

// --- Songs ---------------------------------------------------------------

const sortLabels: Record<SongSort, string> = {
  title: "歌名",
  artist: "歌手",
  album: "专辑",
  added: "最近添加",
  duration: "时长",
};

export function SongsView({
  sort,
  onSort,
}: {
  sort: { by: SongSort; descending: boolean };
  onSort: (sort: { by: SongSort; descending: boolean }) => void;
}) {
  const { index } = useMusic();
  const { scrollRef } = useList();
  const tracks = useMemo(() => sortTracks(index.tracks, sort.by, sort.descending), [index.tracks, sort]);
  return (
    <div className={styles.muView} ref={scrollRef}>
      <Heading title="音乐库" meta={`全部歌曲 · ${summary(tracks)}`}>
        <label className={styles.muSort}>
          <ArrowDownUp />
          <select
            aria-label="排序方式"
            value={`${sort.by}:${sort.descending ? "desc" : "asc"}`}
            onChange={(event) => {
              const [by, direction] = event.target.value.split(":");
              onSort({ by: by as SongSort, descending: direction === "desc" });
            }}
          >
            {(Object.keys(sortLabels) as SongSort[]).map((by) => (
              <option key={by} value={`${by}:${by === "added" ? "desc" : "asc"}`}>
                {sortLabels[by]}
              </option>
            ))}
          </select>
        </label>
        <Actions tracks={tracks} />
      </Heading>
      <List tracks={tracks} scrollRef={scrollRef} />
    </div>
  );
}

// --- Albums ----------------------------------------------------------------

// A volume change replaces the player, but it does not change how a card
// opens, plays or shows its menu. Keep the grid off that update path.
function useCardActions({ open, showMenu, player: { play } }: Music) {
  return useMemo(() => ({ open, showMenu, play }), [open, showMenu, play]);
}

function albumMenu(music: Pick<Music, "showMenu">, event: MouseEvent, tracks: Track[]) {
  event.preventDefault();
  music.showMenu(event, { ids: tracks.map((track) => track.id) });
}

function AlbumCards({ albums }: { albums: Album[] }) {
  const music = useMusic();
  const actions = useCardActions(music);
  const current = music.player.current?.albumId;
  return useMemo(
    () =>
      albums.map((album) => (
        <AlbumCard key={album.id} album={album} actions={actions} playing={current === album.id} />
      )),
    [albums, actions, current],
  );
}

const AlbumCard = memo(function AlbumCard({
  album,
  actions,
  playing,
}: {
  album: Album;
  actions: ReturnType<typeof useCardActions>;
  playing: boolean;
}) {
  return (
    <article
      className={`${styles.muCard}${playing ? ` ${styles.playing}` : ""}`}
      onContextMenu={(event) => albumMenu(actions, event, album.tracks)}
    >
      <div className={styles.muCardMedia}>
        <button
          type="button"
          className={styles.muCardArt}
          aria-label={`打开专辑 ${album.title}`}
          onClick={() => actions.open({ kind: "album", id: album.id })}
        >
          <Cover id={album.coverId} name={album.title} size="large" />
        </button>
        <button
          type="button"
          className={styles.muCardPlay}
          aria-label={`播放专辑 ${album.title}`}
          onClick={() =>
            actions.play(
              album.tracks.map((track) => track.id),
              0,
            )
          }
        >
          <Play />
        </button>
      </div>
      <button
        type="button"
        className={styles.muCardTitle}
        onClick={() => actions.open({ kind: "album", id: album.id })}
      >
        {album.title}
      </button>
      <p className={styles.muCardMeta}>
        {album.artist}
        {album.year ? ` · ${album.year}` : ""}
      </p>
    </article>
  );
});

type AlbumSort = "title" | "artist" | "year" | "added";

export function AlbumsView({ sort, onSort }: { sort: AlbumSort; onSort: (sort: AlbumSort) => void }) {
  const { index } = useMusic();
  const albums = useMemo(() => {
    const list = [...index.albums];
    if (sort === "artist")
      list.sort((left, right) => compareText(left.artist, right.artist) || compareText(left.title, right.title));
    if (sort === "year") list.sort((left, right) => (right.year ?? 0) - (left.year ?? 0));
    if (sort === "added") list.sort((left, right) => right.addedAt.localeCompare(left.addedAt));
    return list;
  }, [index.albums, sort]);
  return (
    <div className={styles.muView}>
      <Heading title="专辑" meta={`${albums.filter((album) => album.id !== "album:unknown").length} 张专辑`}>
        <label className={styles.muSort}>
          <ArrowDownUp />
          <select aria-label="排序方式" value={sort} onChange={(event) => onSort(event.target.value as AlbumSort)}>
            <option value="title">专辑名</option>
            <option value="artist">歌手</option>
            <option value="year">发行年份</option>
            <option value="added">最近添加</option>
          </select>
        </label>
      </Heading>
      {albums.length ? (
        <div className={styles.muGrid}>
          <AlbumCards albums={albums} />
        </div>
      ) : (
        <Empty icon={<Disc3 />} title="还没有专辑">
          带有专辑信息的歌曲会自动归入专辑。
        </Empty>
      )}
    </div>
  );
}

export function AlbumView({ album }: { album?: Album }) {
  const music = useMusic();
  const { scrollRef } = useList();
  if (!album)
    return (
      <div className={styles.muView}>
        <Empty icon={<Disc3 />} title="专辑不存在">
          它的歌曲可能已被移动或删除。
        </Empty>
      </div>
    );
  const artist = music.index.artistsByKey.get(artistKey(album.artist));
  const more = artist?.albums.filter((other) => other.id !== album.id) ?? [];
  const multiDisc = new Set(album.tracks.map((track) => track.discNo ?? 1)).size > 1;
  return (
    <div className={styles.muView} ref={scrollRef}>
      <Hero
        art={<Cover id={album.coverId} name={album.title} size="large" />}
        backdrop={album.coverId ? coverURL(album.coverId) : undefined}
        label={album.id === "album:unknown" ? "未归入专辑的歌曲" : "专辑"}
        title={album.title}
        tracks={album.tracks}
        meta={
          <>
            {artist ? (
              <button
                type="button"
                className={styles.muInlineLink}
                onClick={() => music.open({ kind: "artist", key: artist.key })}
              >
                {album.artist}
              </button>
            ) : (
              album.artist
            )}
            {album.year ? ` · ${album.year}` : ""} · {summary(album.tracks)}
            {multiDisc ? ` · ${new Set(album.tracks.map((track) => track.discNo ?? 1)).size} 张碟` : ""}
          </>
        }
      />
      <List tracks={album.tracks} scrollRef={scrollRef} numbering="album" showAlbum={false} />
      {more.length > 0 && (
        <section className={styles.muSection}>
          <h2>更多来自 {album.artist}</h2>
          <div className={styles.muGrid}>
            <AlbumCards albums={more.slice(0, 12)} />
          </div>
        </section>
      )}
    </div>
  );
}

// --- Artists ----------------------------------------------------------------

function ArtistCards({ artists }: { artists: Artist[] }) {
  const actions = useCardActions(useMusic());
  return useMemo(
    () => artists.map((artist) => <ArtistCard key={artist.key} artist={artist} actions={actions} />),
    [artists, actions],
  );
}

const ArtistCard = memo(function ArtistCard({
  artist,
  actions,
}: {
  artist: Artist;
  actions: ReturnType<typeof useCardActions>;
}) {
  return (
    <article
      className={`${styles.muCard} ${styles.artist}`}
      onContextMenu={(event) => albumMenu(actions, event, artist.tracks)}
    >
      <div className={styles.muCardMedia}>
        <button
          type="button"
          className={styles.muCardArt}
          aria-label={`打开歌手 ${artist.name}`}
          onClick={() => actions.open({ kind: "artist", key: artist.key })}
        >
          <Cover id={artist.coverId} name={artist.name} kind="artist" size="large" />
        </button>
        <button
          type="button"
          className={styles.muCardPlay}
          aria-label={`播放 ${artist.name} 的歌曲`}
          onClick={() =>
            actions.play(
              artist.tracks.map((track) => track.id),
              0,
            )
          }
        >
          <Play />
        </button>
      </div>
      <button
        type="button"
        className={styles.muCardTitle}
        onClick={() => actions.open({ kind: "artist", key: artist.key })}
      >
        {artist.name}
      </button>
      <p className={styles.muCardMeta}>
        {artist.albums.length ? `${artist.albums.length} 张专辑 · ` : ""}
        {artist.tracks.length} 首
      </p>
    </article>
  );
});

export function ArtistsView() {
  const { index } = useMusic();
  return (
    <div className={styles.muView}>
      <Heading title="歌手" meta={`${index.artists.length} 位歌手`} />
      {index.artists.length ? (
        <div className={`${styles.muGrid} ${styles.artists}`}>
          <ArtistCards artists={index.artists} />
        </div>
      ) : (
        <Empty icon={<Mic2 />} title="还没有歌手" />
      )}
    </div>
  );
}

export function ArtistView({ artist, plays }: { artist?: Artist; plays: Map<string, number> }) {
  const { scrollRef } = useList();
  // Songs the member plays most come first.
  const tracks = useMemo(
    () =>
      artist ? [...artist.tracks].sort((left, right) => (plays.get(right.id) ?? 0) - (plays.get(left.id) ?? 0)) : [],
    [artist, plays],
  );
  if (!artist)
    return (
      <div className={styles.muView}>
        <Empty icon={<Mic2 />} title="歌手不存在" />
      </div>
    );
  return (
    <div className={styles.muView} ref={scrollRef}>
      <Hero
        art={<Cover id={artist.coverId} name={artist.name} kind="artist" size="large" />}
        label="歌手"
        title={artist.name}
        tracks={tracks}
        backdrop={artist.coverId ? coverURL(artist.coverId) : undefined}
        meta={`${artist.albums.length ? `${artist.albums.length} 张专辑 · ` : ""}${summary(artist.tracks)}`}
      />
      {artist.albums.length > 0 && (
        <section className={styles.muSection}>
          <h2>专辑</h2>
          <div className={styles.muGrid}>
            <AlbumCards albums={artist.albums} />
          </div>
        </section>
      )}
      <section className={styles.muSection}>
        <h2>歌曲</h2>
      </section>
      <List tracks={tracks} scrollRef={scrollRef} />
    </div>
  );
}

// --- Genres ----------------------------------------------------------------

export function GenresView() {
  const {
    index: { genres },
    open,
    showMenu,
  } = useMusic();
  const cards = useMemo(
    () => genres.map((genre) => <GenreCard key={genre.key} genre={genre} open={open} showMenu={showMenu} />),
    [genres, open, showMenu],
  );
  return (
    <div className={styles.muView}>
      <Heading title="类型" meta={`${genres.length} 种类型`} />
      {genres.length ? (
        <div className={styles.muGenres}>{cards}</div>
      ) : (
        <Empty icon={<Tags />} title="还没有类型">
          歌曲的“流派”标签会出现在这里。
        </Empty>
      )}
    </div>
  );
}

const GenreCard = memo(function GenreCard({
  genre,
  open,
  showMenu,
}: { genre: Genre } & Pick<Music, "open" | "showMenu">) {
  const tone = hue(genre.name);
  return (
    <button
      type="button"
      className={styles.muGenre}
      style={{ ["--mu-tone" as string]: tone }}
      onClick={() => open({ kind: "genre", key: genre.key })}
      onContextMenu={(event) => albumMenu({ showMenu }, event, genre.tracks)}
    >
      <strong>{genre.name}</strong>
      <small>{genre.tracks.length} 首</small>
      {genre.coverIds[0] && (
        <span className={styles.muGenreArt}>
          <Cover id={genre.coverIds[0]} name={genre.name} />
        </span>
      )}
    </button>
  );
});

export function GenreView({ genre }: { genre?: Genre }) {
  const { scrollRef } = useList();
  const tracks = useMemo(() => (genre ? sortTracks(genre.tracks, "artist") : []), [genre]);
  if (!genre)
    return (
      <div className={styles.muView}>
        <Empty icon={<Tags />} title="类型不存在" />
      </div>
    );
  return (
    <div className={styles.muView} ref={scrollRef}>
      <Hero
        art={
          <span className={`${styles.muIconArt} ${styles.genre}`}>
            <Tags />
          </span>
        }
        tone={hue(genre.name)}
        label="类型"
        title={genre.name}
        tracks={tracks}
      />
      <List tracks={tracks} scrollRef={scrollRef} />
    </div>
  );
}

// --- Folders ----------------------------------------------------------------

export function FoldersView({
  folderKey,
  sourceRoot,
  sources,
  sourceRefresh,
  catalogRefresh,
}: {
  folderKey?: string;
  sourceRoot?: SourceRoot;
  sources?: MusicSources;
  sourceRefresh?: "reading" | "failed";
  catalogRefresh?: "reading" | "failed";
}) {
  const music = useMusic();
  const { scrollRef } = useList();
  const selected =
    sourceRoot &&
    sources?.items.find((source) => source.spaceId === sourceRoot.spaceId && source.folderId === sourceRoot.folderId);
  // A completed scan refreshes the source paths and catalog independently.
  // Do not interpret either side of the pair using the other, stale side.
  const waitingForSource = Boolean(sourceRoot && (sourceRefresh || catalogRefresh));
  const root = !waitingForSource && selected ? sourceFolder(music.index, selected) : undefined;
  // Resolve only under the configured source, never an old absolute path
  // that another folder may now occupy.
  const folder = sourceRoot
    ? (sourceRoot.relative ?? []).reduce<typeof root>(
        (parent, name) => parent?.folders.find((child) => child.name === name),
        root,
      )
    : folderKey
      ? music.index.folders.get(folderKey)
      : undefined;
  const roots = useMemo(
    () => (sources?.items ?? []).map((source) => ({ source, folder: sourceFolder(music.index, source) })),
    [sources, music.index],
  );
  const all = useMemo(() => (folder ? folderTracks(folder) : []), [folder]);
  const sourceAvailability = sourceRefresh === "reading" ? "正在读取音乐来源" : "未能读取最新音乐来源";
  const catalogAvailability = catalogRefresh === "reading" ? "正在读取更新后的歌曲" : "暂未读取到最新歌曲";
  if (!folderKey && !sourceRoot) {
    return (
      <div className={styles.muView}>
        <Heading title="文件夹" meta="按音乐所在的文件夹浏览" />
        <div className={styles.muFolders}>
          {roots.map(({ source, folder: root }) => {
            const waiting = Boolean(source.folderId && (sourceRefresh || catalogRefresh));
            return (
              <button
                key={JSON.stringify([source.spaceId, source.folderId ?? null, source.folderId ? null : source.path])}
                type="button"
                className={styles.muFolder}
                disabled={!root || waiting}
                onClick={() => {
                  if (!root || waiting) return;
                  const { spaceId, folderId } = source;
                  music.open(
                    folderId
                      ? { kind: "folders", sourceRoot: { spaceId, folderId } }
                      : { kind: "folders", key: root.key },
                  );
                }}
              >
                <span className={styles.muFolderIcon}>
                  <FolderOpen />
                </span>
                <span>
                  <strong>
                    {source.path ? source.path.split("/").at(-1) : spaceLabel({ kind: source.spaceKind })}
                  </strong>
                  <small>
                    {source.path ? `${spaceLabel({ kind: source.spaceKind })} / ${source.path}` : "整个空间"}
                  </small>
                </span>
                <em>
                  {waiting
                    ? sourceRefresh
                      ? sourceAvailability
                      : catalogAvailability
                    : root
                      ? `${root.total} 首`
                      : "没有音乐"}
                </em>
                <ChevronRight />
              </button>
            );
          })}
        </div>
      </div>
    );
  }
  if (!folder)
    return (
      <div className={styles.muView}>
        <Empty
          icon={<FolderIcon />}
          title={
            sourceRoot && sourceRefresh
              ? sourceAvailability
              : sourceRoot && catalogRefresh
                ? catalogAvailability
                : "文件夹里没有音乐"
          }
        />
      </div>
    );
  const kind = sources?.items.find((source) => source.spaceId === folder.spaceId)?.spaceKind ?? "private";
  const trail = folder.path ? folder.path.split("/") : [];
  const relative = sourceRoot?.relative ?? [];
  const rootDepth = trail.length - relative.length;
  const sourcePlace = (parts: string[]) => ({
    kind: "folders" as const,
    sourceRoot: sourceRoot && { ...sourceRoot, relative: parts },
  });
  return (
    <div className={styles.muView} ref={scrollRef}>
      <nav className={styles.muCrumbs} aria-label="文件夹路径">
        <button type="button" onClick={() => music.open({ kind: "folders" })}>
          文件夹
        </button>
        <ChevronRight />
        <button
          type="button"
          onClick={() =>
            music.open(
              sourceRoot && rootDepth === 0 ? sourcePlace([]) : { kind: "folders", key: `${folder.spaceId}\u0000` },
            )
          }
        >
          {spaceLabel({ kind })}
        </button>
        {trail.map((name, at) => (
          <span key={at}>
            <ChevronRight />
            <button
              type="button"
              onClick={() =>
                music.open(
                  sourceRoot && at >= rootDepth - 1
                    ? sourcePlace(relative.slice(0, at - rootDepth + 1))
                    : { kind: "folders", key: `${folder.spaceId}\u0000${trail.slice(0, at + 1).join("/")}` },
                )
              }
            >
              {name}
            </button>
          </span>
        ))}
      </nav>
      <Heading title={folder.name || spaceLabel({ kind })} meta={summary(all)}>
        <Actions tracks={all} />
      </Heading>
      {folder.folders.length > 0 && (
        <div className={`${styles.muFolders} ${styles.compact}`}>
          {folder.folders.map((child) => (
            <button
              key={child.key}
              type="button"
              className={styles.muFolder}
              onClick={() =>
                music.open(sourceRoot ? sourcePlace([...relative, child.name]) : { kind: "folders", key: child.key })
              }
              onContextMenu={(event) => albumMenu(music, event, folderTracks(child))}
            >
              <span className={styles.muFolderIcon}>
                <FolderIcon />
              </span>
              <span>
                <strong>{child.name}</strong>
              </span>
              <em>{child.total} 首</em>
              <ChevronRight />
            </button>
          ))}
        </div>
      )}
      {folder.tracks.length > 0 && <List tracks={folder.tracks} scrollRef={scrollRef} />}
    </div>
  );
}

// --- Recent, favorites and playlists ------------------------------------------

export function RecentView({
  recent,
  onClear,
  clearBusy,
  onClearRetry,
}: {
  recent: PlayRecord[];
  onClear: () => void;
  clearBusy?: boolean;
  onClearRetry?: () => void;
}) {
  const { index } = useMusic();
  const { scrollRef } = useList();
  const rows = useMemo(
    () =>
      recent.flatMap((play) => {
        const track = index.byId.get(play.trackId);
        return track ? [{ track, play }] : [];
      }),
    [recent, index.byId],
  );
  const tracks = rows.map((row) => row.track);
  return (
    <div className={styles.muView} ref={scrollRef}>
      <Hero
        art={
          <span className={`${styles.muIconArt} ${styles.recent}`}>
            <Clock3 />
          </span>
        }
        label="我的"
        title="最近播放"
        tracks={tracks}
        missing={recent.length - tracks.length}
        actions={
          onClearRetry ? (
            <button type="button" className={styles.muGhost} onClick={onClearRetry}>
              重新读取
            </button>
          ) : (
            rows.length > 0 && (
              <button type="button" className={styles.muGhost} onClick={onClear} disabled={clearBusy}>
                <Trash2 />
                <span>清空记录</span>
              </button>
            )
          )
        }
      />
      {rows.length ? (
        <List
          tracks={tracks}
          scrollRef={scrollRef}
          extra={{ label: "播放时间", render: (_, position) => relativeTime(rows[position].play.playedAt) }}
        />
      ) : recent.length ? (
        <Unavailable icon={<Clock3 />} title="最近播放的歌曲暂不可用" />
      ) : (
        <Empty icon={<Clock3 />} title="还没有播放记录">
          听过的歌曲会按时间出现在这里。
        </Empty>
      )}
    </div>
  );
}

export function FavoritesView({ order }: { order: string[] }) {
  const { index } = useMusic();
  const { scrollRef } = useList();
  const tracks = useMemo(() => order.flatMap((id) => index.byId.get(id) ?? []), [order, index.byId]);
  return (
    <div className={styles.muView} ref={scrollRef}>
      <Hero
        art={
          <span className={`${styles.muIconArt} ${styles.favorite}`}>
            <Heart />
          </span>
        }
        label="我的"
        title="我的收藏"
        tracks={tracks}
        missing={order.length - tracks.length}
      />
      {tracks.length ? (
        <List tracks={tracks} scrollRef={scrollRef} />
      ) : order.length ? (
        <Unavailable icon={<Heart />} title="收藏的歌曲暂不可用" />
      ) : (
        <Empty icon={<Heart />} title="还没有收藏">
          点歌曲右侧的 ♡，喜欢的歌就会收进这里。
        </Empty>
      )}
    </div>
  );
}

export function playlistCovers(trackIds: readonly string[], tracks: ReadonlyMap<string, Track>): string[] {
  const covers: string[] = [];
  for (const id of trackIds) {
    const cover = tracks.get(id)?.coverId;
    if (cover && !covers.includes(cover)) covers.push(cover);
    if (covers.length === 4) break;
  }
  return covers;
}

export type PlaylistCheck = "unknown" | "checking" | "unconfirmed" | "failed";

const playlistCheckText: Record<PlaylistCheck, string> = {
  unknown: "歌单修改结果未确认，核对前不能继续编辑。",
  checking: "正在读取歌单当前内容。",
  unconfirmed: "还未看到预期的歌单内容，暂不能继续编辑。",
  failed: "暂未读取到有效的歌单内容，仍未解除编辑限制。",
};

export function PlaylistView({
  playlist,
  check,
  onCheck,
  onRename,
  onDelete,
  onReorder,
}: {
  playlist?: Playlist;
  check?: PlaylistCheck;
  onCheck: () => void;
  onRename: () => void;
  onDelete: () => void;
  onReorder: (positions: number[], to: number) => void;
}) {
  const music = useMusic();
  const { scrollRef } = useList();
  // Rows keep their playlist positions so edits address the right entry
  // even when tracks missing from the library are hidden.
  const { tracks, slots } = useMemo(() => {
    const tracks: Track[] = [];
    const slots: number[] = [];
    for (const [position, id] of (playlist?.trackIds ?? []).entries()) {
      const track = music.index.byId.get(id);
      if (!track) continue;
      tracks.push(track);
      slots.push(position);
    }
    return { tracks, slots };
  }, [playlist, music.index.byId]);
  if (!playlist)
    return (
      <div className={styles.muView}>
        <Empty icon={<ListMusic />} title="歌单不存在" />
      </div>
    );
  const missing = playlist.trackIds.length - slots.length;
  return (
    <div className={styles.muView} ref={scrollRef} role="region" aria-label={playlist.name} tabIndex={-1}>
      <Hero
        art={<Mosaic coverIds={playlistCovers(playlist.trackIds, music.index.byId)} name={playlist.name} />}
        label="歌单"
        title={playlist.name}
        tracks={tracks}
        meta={`${summary(tracks)}${missing ? ` · ${missing} 首暂不可用` : ""} · 更新于 ${relativeTime(playlist.updatedAt)}`}
        actions={
          <>
            <button
              type="button"
              className={`${styles.muGhost} ${styles.icon}`}
              aria-label="重命名歌单"
              title="重命名"
              onClick={onRename}
            >
              <Pencil />
            </button>
            <button
              type="button"
              className={`${styles.muGhost} ${styles.icon} ${styles.danger}`}
              aria-label="删除歌单"
              title="删除歌单"
              disabled={check !== undefined}
              onClick={onDelete}
            >
              <Trash2 />
            </button>
          </>
        }
      />
      {check && (
        <div className={styles.muPlaylistCheck}>
          <p role="status">{playlistCheckText[check]}</p>
          <button type="button" className={styles.muSecondary} onClick={onCheck} disabled={check === "checking"}>
            查看歌单状态
          </button>
        </div>
      )}
      {tracks.length ? (
        <TrackList
          tracks={tracks}
          scrollRef={scrollRef}
          onPlay={(position) =>
            music.player.play(
              tracks.map((track) => track.id),
              position,
            )
          }
          playlist={{
            id: playlist.id,
            slots,
            reorder: (from, to) => onReorder(from, slots[to] ?? playlist.trackIds.length),
          }}
        />
      ) : missing ? (
        <Unavailable icon={<ListMusic />} title="歌单中的歌曲暂不可用" />
      ) : (
        <Empty icon={<ListMusic />} title="歌单还是空的">
          在歌曲上点右键选择“添加到歌单”，或把歌曲拖到左侧的歌单。
        </Empty>
      )}
    </div>
  );
}

// --- Search ------------------------------------------------------------------

// Keep uncommitted IME text in the input: phonetic keystrokes are neither
// a pinyin search nor a term to save in the member's search history.
export function SearchField({
  value,
  onChange,
  className,
  children,
  onKeyDown,
  ...props
}: Pick<ComponentProps<"input">, "ref" | "onFocus" | "onKeyDown" | "className" | "children"> & {
  value: string;
  onChange: (value: string) => void;
}) {
  const [draft, setDraft] = useState<string>();
  // IME events can share a render. Decide which input to publish from the
  // live composition, not from the draft React last rendered.
  const phase = useRef<"idle" | "composing" | "ended" | "retired">("idle");
  const settlement = useRef<number | undefined>(undefined);
  const cancelSettlement = useCallback(() => {
    window.clearTimeout(settlement.current);
    settlement.current = undefined;
  }, []);
  useEffect(() => cancelSettlement, [cancelSettlement]);
  const discardDraft = useCallback(
    (retire = false) => {
      phase.current = retire ? "retired" : "idle";
      cancelSettlement();
      setDraft(undefined);
    },
    [cancelSettlement],
  );
  // An externally replaced query (including the clear button) supersedes an
  // unfinished local edit. A local commit has already returned to idle.
  useLayoutEffect(() => {
    if (phase.current !== "idle") discardDraft(true);
  }, [value, discardDraft]);
  const commit = (input: HTMLInputElement) => {
    const settled = input.value;
    discardDraft();
    onChange(settled);
  };

  return (
    <label className={className ?? `${styles.muSearch} ${styles.muSearchInline}`}>
      <Search />
      <input
        {...props}
        type="search"
        aria-label="搜索歌曲、歌手、专辑"
        placeholder="搜索歌曲、歌手、专辑"
        value={draft ?? value}
        onCompositionStart={(event) => {
          cancelSettlement();
          phase.current = "composing";
          setDraft(event.currentTarget.value);
        }}
        onChange={(event) => {
          const input = event.nativeEvent;
          if (
            phase.current === "retired" &&
            input instanceof InputEvent &&
            (input.inputType === "insertFromComposition" ||
              input.inputType === "insertCompositionText" ||
              input.isComposing)
          )
            return;
          if (
            phase.current === "composing" ||
            (phase.current === "idle" && input instanceof InputEvent && input.isComposing)
          ) {
            phase.current = "composing";
            setDraft(event.currentTarget.value);
          } else commit(event.currentTarget);
        }}
        onCompositionEnd={(event) => {
          if (phase.current !== "composing") return;
          phase.current = "ended";
          // The final input may follow compositionend. Let it commit the whole
          // field; otherwise read the settled value, not just the inserted part.
          const input = event.currentTarget;
          setDraft(input.value);
          settlement.current = window.setTimeout(() => commit(input), 0);
        }}
        onKeyDown={(event) => {
          // The sidebar clears then blurs on Escape. Retire the old edit before
          // delegating, otherwise blur can synchronously publish the old draft.
          if (onKeyDown && event.key === "Escape" && !composing(event.nativeEvent))
            discardDraft(phase.current !== "idle");
          onKeyDown?.(event);
        }}
        onBlur={(event) => {
          if (phase.current === "retired") return;
          phase.current = "idle";
          if (settlement.current !== undefined) commit(event.currentTarget);
          else setDraft(undefined);
        }}
      />
      {children}
    </label>
  );
}

export function SearchView({
  query,
  input,
  inputRef,
  onInput,
  results,
  history,
  onPick,
  pinyinStatus,
  onRetryPinyin,
}: {
  query: string;
  input: string;
  inputRef?: ComponentProps<"input">["ref"];
  onInput: (value: string) => void;
  results: SearchResults;
  history: string[];
  onPick: (query: string) => void;
  pinyinStatus?: "loading" | "failed";
  onRetryPinyin: () => void;
}) {
  const { scrollRef } = useList();
  const trimmed = query.trim();
  if (!trimmed) {
    return (
      <div className={styles.muView}>
        <SearchField ref={inputRef} value={input} onChange={onInput} />
        <Heading title="搜索" meta="歌名、歌手和专辑都能搜，也支持拼音和首字母" />
        <div className={styles.muSearchTips}>
          <p>
            试试输入 <kbd>zjl</kbd> 找周杰伦，或 <kbd>qingtian</kbd> 找《晴天》。
          </p>
          {history.length > 0 && (
            <>
              <h2>最近搜索</h2>
              <div className={styles.muChips}>
                {history.map((item) => (
                  <button key={item} type="button" onClick={() => onPick(item)}>
                    <Search />
                    {item}
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    );
  }
  const total = results.tracks.length + results.albums.length + results.artists.length;
  return (
    <div className={styles.muView} ref={scrollRef}>
      <SearchField ref={inputRef} value={input} onChange={onInput} />
      <Heading
        title={`“${trimmed}”`}
        meta={
          total
            ? `${results.tracks.length} 首歌曲 · ${results.albums.length} 张专辑 · ${results.artists.length} 位歌手`
            : undefined
        }
      >
        {pinyinStatus === "loading" ? (
          <span role="status">正在加载拼音搜索…</span>
        ) : pinyinStatus === "failed" ? (
          <>
            <span role="status">拼音搜索暂不可用，仅匹配文字。</span>
            <button type="button" className={styles.muSecondary} onClick={onRetryPinyin}>
              重试拼音搜索
            </button>
          </>
        ) : null}
      </Heading>
      {!total && pinyinStatus !== "loading" && (
        <Empty icon={<Search />} title={pinyinStatus === "failed" ? "没有找到匹配的文字" : "没有找到"}>
          换个关键词，或检查是否拼写正确。
        </Empty>
      )}
      {results.artists.length > 0 && (
        <section className={styles.muSection}>
          <h2>歌手</h2>
          <div className={`${styles.muGrid} ${styles.artists} single-row`}>
            <ArtistCards artists={results.artists.slice(0, 6)} />
          </div>
        </section>
      )}
      {results.albums.length > 0 && (
        <section className={styles.muSection}>
          <h2>专辑</h2>
          <div className={`${styles.muGrid} single-row`}>
            <AlbumCards albums={results.albums.slice(0, 6)} />
          </div>
        </section>
      )}
      {results.tracks.length > 0 && (
        <>
          <section className={styles.muSection}>
            <h2>歌曲</h2>
          </section>
          <List tracks={results.tracks} scrollRef={scrollRef} />
        </>
      )}
    </div>
  );
}

// --- Library states ----------------------------------------------------------

export function LibraryEmpty({
  scanState,
  progress,
  volumeOffline,
  onOpenFiles,
  onSources,
  onRescan,
}: {
  scanState?: "starting" | "scanning" | "unknown";
  progress?: string;
  volumeOffline: boolean;
  onOpenFiles?: () => void;
  onSources: () => void;
  onRescan: () => void;
}) {
  if (scanState) {
    return (
      <div className={`${styles.muView} ${styles.muWelcome}`}>
        <span className={`${styles.muWelcomeArt} ${scanState === "unknown" ? styles.offline : styles.scanning}`}>
          <Music2 />
        </span>
        <h1>
          {scanState === "starting"
            ? "正在请求扫描音乐库"
            : scanState === "unknown"
              ? "尚未确认扫描请求"
              : "正在整理你的音乐"}
        </h1>
        {scanState === "unknown" ? (
          <p>可以在音乐库状态中查看当前是否在扫描。</p>
        ) : scanState === "scanning" ? (
          <p>A-NAS 正在读取个人空间和共享空间里的音乐文件，整理成专辑、歌手和类型。{progress}</p>
        ) : null}
      </div>
    );
  }
  if (volumeOffline) {
    return (
      <div className={`${styles.muView} ${styles.muWelcome}`}>
        <span className={`${styles.muWelcomeArt} ${styles.offline}`}>
          <Music2 />
        </span>
        <h1>数据卷暂时不可用</h1>
        <p>音乐存放在数据卷上。数据卷恢复在线后，点“重新扫描”即可继续。</p>
        <div className={styles.muHeroActions}>
          <button type="button" className={styles.muPrimary} onClick={onRescan}>
            重新扫描
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className={`${styles.muView} ${styles.muWelcome}`}>
      <span className={styles.muWelcomeArt}>
        <Music2 />
      </span>
      <h1>还没有音乐</h1>
      <p>
        把音乐文件放进个人空间或共享空间的任意文件夹（例如新建一个“音乐”文件夹），A-NAS
        会自动整理成专辑、歌手和类型，并读取封面与歌词。
      </p>
      <p className={styles.muWelcomeFormats}>
        支持 MP3 · FLAC · AAC (M4A) · OGG · Opus · WAV，以及由设备转码播放的 ALAC · APE · WMA · WavPack · AIFF · DSD
      </p>
      <div className={styles.muHeroActions}>
        {onOpenFiles && (
          <button type="button" className={styles.muPrimary} onClick={onOpenFiles}>
            打开文件管理
          </button>
        )}
        <button type="button" className={styles.muSecondary} onClick={onSources}>
          选择音乐文件夹
        </button>
        <button type="button" className={styles.muGhost} onClick={onRescan}>
          重新扫描
        </button>
      </div>
    </div>
  );
}
