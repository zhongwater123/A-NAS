import { QueryClient, useQuery } from "@tanstack/react-query";
import { ArrowLeft, CircleAlert } from "lucide-react";
import {
  KeyboardEvent,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { watchSession } from "../api/client";
import { errorText } from "../api/errorMessages";
import { formatBytes } from "../lib/bytes";
import { spaceLabel } from "../lib/spaces";
import { useDialogs, useToasts } from "../ui/feedback";
import { useStoredState } from "../ui/useStoredState";
import { useWindowShown } from "../ui/useWindowShown";
import {
  addToPlaylist,
  clearRecent,
  createPlaylist,
  deletePlaylist,
  getMusicStatus,
  listFavorites,
  listPlaylists,
  listRecent,
  type MusicLibrary,
  type MusicSources,
  type MusicStatus,
  type Playlist,
  readMusicWindow,
  readTracks,
  recordPlay,
  scanMusic,
  setFavorite,
  setSources,
  type Track,
  updatePlaylist,
} from "./api";
import { type Music, MusicContext, type Place } from "./context";
import {
  buildIndex,
  formatDuration,
  type PinyinMatch,
  qualityOf,
  type SongSort,
  search,
  unknownAlbum,
  unknownArtist,
} from "./library";
import { type MenuState, TrackMenu } from "./Menu";
import { NowPlaying } from "./NowPlaying";
import { PlayerBar } from "./PlayerBar";
import { loadPinyin } from "./pinyin";
import { usePlayer } from "./player";
import { QueuePanel } from "./QueuePanel";
import { Sidebar } from "./Sidebar";
import { SourcesDialog } from "./SourcesDialog";
import {
  AlbumsView,
  AlbumView,
  ArtistsView,
  ArtistView,
  FavoritesView,
  FoldersView,
  GenresView,
  GenreView,
  LibraryEmpty,
  PlaylistView,
  RecentView,
  SearchView,
  SongsView,
} from "./views";
import "../photos/photos.module.css";

import feedbackStyles from "../ui/feedback.module.css";
import styles from "./music.module.css";

interface Props {
  userId: string;
  onOpenFiles?: () => void;
}

const statusPoll = 1500;
// While a scan runs the library reloads at most this often.
const reloadInterval = 5000;

const emptyCollection: never[] = [];

function useOptionalCollection<T>(
  client: QueryClient,
  userId: string,
  scope: "favorites" | "recent" | "playlists",
  read: (signal?: AbortSignal) => Promise<T[]>,
) {
  const key = useMemo(() => ["music", userId, scope], [scope, userId]);
  const started = useRef(0);
  const readVersion = useCallback(() => started.current, []);
  const query = useQuery(
    {
      queryKey: key,
      queryFn: ({ signal }) => {
        started.current += 1;
        return read(signal);
      },
      staleTime: Infinity,
      refetchOnReconnect: false,
    },
    client,
  );
  const change = useCallback(
    (update: T[] | ((previous: T[]) => T[])) => {
      client.setQueryData<T[]>(key, (previous) =>
        previous === undefined ? undefined : typeof update === "function" ? update(previous) : update,
      );
    },
    [client, key],
  );
  return { ...query, items: query.data ?? emptyCollection, ready: query.data !== undefined, change, key, readVersion };
}

const topLevel = new Set<Place["kind"]>([
  "songs",
  "albums",
  "genres",
  "artists",
  "recent",
  "favorites",
  "playlist",
  "search",
]);
const isTopLevel = (place: Place) => topLevel.has(place.kind) || (place.kind === "folders" && !place.key);

const placeKey = (place: Place) => {
  switch (place.kind) {
    case "album":
    case "playlist":
      return `${place.kind}:${place.id}`;
    case "artist":
    case "genre":
      return `${place.kind}:${place.key}`;
    case "folders":
      return `folders:${place.key ?? ""}`;
    default:
      return place.kind;
  }
};

function messageOf(error: unknown): string {
  return errorText(error, "music");
}

// moveRows moves the entries at positions to just before target.
export function moveRows<T>(items: T[], positions: number[], target: number): T[] {
  const moving = new Set(positions);
  const kept = items.filter((_, position) => !moving.has(position));
  const at = target - positions.filter((position) => position < target).length;
  return [...kept.slice(0, at), ...positions.map((position) => items[position]), ...kept.slice(at)];
}

// MusicPanel is the music window: navigation on the left, the library in
// the middle and the player console along the bottom. The library is
// indexed on the NAS; this window loads it once and derives every view.
export function MusicPanel({ userId, onOpenFiles }: Props) {
  const [library, setLibrary] = useState<MusicLibrary>();
  const [status, setStatus] = useState<MusicStatus>();
  const [sources, setSourcesState] = useState<MusicSources>();
  const [loadFailure, setLoadFailure] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [scanStartFailed, setScanStartFailed] = useState(false);
  const catalogScope = useRef(0);
  const recentScope = useRef(0);
  const [previousSourceVersion, setPreviousSourceVersion] = useState<number>();
  useLayoutEffect(
    () => () => {
      catalogScope.current += 1;
      recentScope.current += 1;
    },
    [userId],
  );
  const [history, setHistory] = useState<Place[]>([{ kind: "songs" }]);
  const place = history[history.length - 1];
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [overlay, setOverlay] = useState<"lyrics" | "queue">();
  const [menu, setMenu] = useState<MenuState>();
  const [info, setInfo] = useState<string>();
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [songSort, setSongSort] = useStoredState<{ by: SongSort; descending: boolean }>("a-nas.music.songSort", {
    by: "title",
    descending: false,
  });
  const [albumSort, setAlbumSort] = useStoredState<"title" | "artist" | "year" | "added">(
    "a-nas.music.albumSort",
    "title",
  );
  const [searches, setSearches] = useStoredState<string[]>(`a-nas.music.${userId}.searches`, []);
  const [pinyin, setPinyin] = useState<PinyinMatch>();
  const { prompt, confirm, dialog } = useDialogs();
  const { toast, element: toasts } = useToasts();
  const appRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const index = useMemo(() => buildIndex(library?.items ?? []), [library]);

  const startScan = useCallback(
    (signal?: AbortSignal) => {
      const scope = catalogScope.current;
      void scanMusic().then(
        (started) => {
          if (signal?.aborted || scope !== catalogScope.current) return;
          setScanStartFailed(false);
          setStatus(started);
        },
        (caught: unknown) => {
          if (signal?.aborted || scope !== catalogScope.current) return;
          setScanStartFailed(true);
          toast({ tone: "error", text: messageOf(caught) });
        },
      );
    },
    [toast],
  );
  const rescan = useCallback(() => startScan(), [startScan]);

  // Reading the indexed library and starting a background scan are separate:
  // a scan that did not start must not hide songs we can already play.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void readMusicWindow(signal).then(
      ([tracks, folders]) => {
        if (signal.aborted) return;
        setLibrary(tracks);
        setSourcesState(folders);
        startScan(signal);
      },
      (caught: unknown) => {
        if (signal.aborted) return;
        controller.abort();
        setLoadFailure(messageOf(caught));
      },
    );
    return () => controller.abort();
  }, [loadAttempt, startScan]);

  const scanning = status?.scan.state === "scanning";
  const shown = useWindowShown(appRef);
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }));
  const favoriteRead = useOptionalCollection(client, userId, "favorites", listFavorites);
  const recentRead = useOptionalCollection(client, userId, "recent", listRecent);
  const playlistRead = useOptionalCollection(client, userId, "playlists", listPlaylists);
  const { items: favorites, change: setFavorites, ready: favoritesReady } = favoriteRead;
  const { items: recent, change: setRecent, ready: recentReady } = recentRead;
  const { items: playlists, change: setPlaylists, ready: playlistsReady } = playlistRead;

  useEffect(() => {
    client.mount();
    return () => client.unmount();
  }, [client]);

  const polling = shown && scanning;
  useQuery(
    {
      queryKey: ["music", "status", userId, sources, polling],
      enabled: polling,
      initialData: null,
      staleTime: Infinity,
      refetchInterval: statusPoll,
      queryFn: async ({ signal }) => {
        const scope = catalogScope.current;
        const next = await getMusicStatus(signal);
        if (!signal.aborted && scope === catalogScope.current) setStatus(next);
        return null;
      },
    },
    client,
  );

  // A slow partial read can finish across several status polls. Switch
  // to a separate, manually retryable read for the final version.
  // SetSources advances the library version even when the scan fails.
  const sourcePending = previousSourceVersion !== undefined && !!library && library.version <= previousSourceVersion;
  const outdated = sourcePending || (!!status && !!library && status.version > library.version);
  const catalog = useQuery(
    {
      queryKey: [
        "music",
        "tracks",
        userId,
        sources,
        previousSourceVersion,
        shown,
        scanning ? "partial" : status?.version,
      ],
      enabled: shown && outdated,
      staleTime: scanning ? reloadInterval : Infinity,
      refetchInterval: scanning ? reloadInterval : false,
      refetchOnWindowFocus: scanning,
      refetchOnReconnect: scanning,
      queryFn: async ({ signal }) => {
        const scope = catalogScope.current;
        const next = await readTracks(signal);
        if (
          !signal.aborted &&
          scope === catalogScope.current &&
          (!status || scanning || next.version >= status.version)
        ) {
          setLibrary((current) => (current && current.version >= next.version ? current : next));
        }
        return next.version;
      },
    },
    client,
  );
  const catalogRefresh =
    !sourcePending && !scanStartFailed && !scanning && status && !status.scan.error && outdated
      ? !catalog.isFetching && (catalog.isError || (catalog.data !== undefined && catalog.data < status.version))
        ? "failed"
        : "reading"
      : undefined;
  const retryCatalog = () => void catalog.refetch();

  const { key: recentKey, readVersion: recentReadVersion } = recentRead;
  const clearingHistory = useRef<{ scope: number } | undefined>(undefined);
  const onPlayed = useCallback(
    (trackId: string) => {
      const filter = { queryKey: recentKey, exact: true } as const;
      const owner = client.getQueryCache().find(filter);
      const overlapping = owner?.state.fetchStatus === "fetching";
      const requestedAt = recentReadVersion();
      const sessionCurrent = watchSession();
      const scope = recentScope.current;
      const ownsRead = () =>
        sessionCurrent() &&
        scope === recentScope.current &&
        owner?.isActive() &&
        client.getQueryCache().find(filter) === owner;
      setRecent((current) => [
        {
          trackId,
          playedAt: new Date().toISOString(),
          plays: (current.find((play) => play.trackId === trackId)?.plays ?? 0) + 1,
        },
        ...current.filter((play) => play.trackId !== trackId),
      ]);
      void recordPlay(trackId)
        .then(async (confirmed) => {
          // An unconfirmed play or a read begun before its receipt needs
          // reconciliation, never a repeated write.
          if (!ownsRead()) return;
          if (confirmed && !overlapping && recentReadVersion() === requestedAt) return;
          await client.cancelQueries(filter);
          if (ownsRead()) {
            await client.refetchQueries({ ...filter, type: "active" }, { cancelRefetch: false });
          }
        })
        .catch(() => undefined);
    },
    [client, recentKey, recentReadVersion, setRecent],
  );
  const onError = useCallback(
    (track: Track) => {
      toast({
        tone: "error",
        text: track.transcode
          ? `无法播放“${track.title}”：设备暂时无法转码这个文件`
          : `无法播放“${track.title}”，已跳过`,
      });
    },
    [toast],
  );
  const player = usePlayer({
    storageKey: `a-nas.music.${userId}.player`,
    tracks: index.byId,
    ready: Boolean(library),
    onPlayed,
    onError,
  });

  const favoriteSet = useMemo(() => new Set(favorites.map((item) => item.trackId)), [favorites]);
  // Quick toggles see each other's changes before the next render.
  const favoritesRef = useRef(favoriteSet);
  useLayoutEffect(() => {
    favoritesRef.current = favoriteSet;
  });
  const toggleFavorite = useCallback(
    (trackId: string) => {
      if (!favoritesReady) return;
      const on = !favoritesRef.current.has(trackId);
      favoritesRef.current = new Set(favoritesRef.current);
      if (on) favoritesRef.current.add(trackId);
      else favoritesRef.current.delete(trackId);
      setFavorites((current) =>
        on
          ? [{ trackId, addedAt: new Date().toISOString() }, ...current]
          : current.filter((item) => item.trackId !== trackId),
      );
      setFavorite(trackId, on).catch((caught: unknown) => {
        setFavorites((current) =>
          on
            ? current.filter((item) => item.trackId !== trackId)
            : [{ trackId, addedAt: new Date().toISOString() }, ...current],
        );
        toast({ tone: "error", text: messageOf(caught) });
      });
    },
    [favoritesReady, setFavorites, toast],
  );

  const open = useCallback((next: Place) => {
    setMenu(undefined);
    setOverlay((current) => (current === "lyrics" ? undefined : current));
    setHistory((current) => {
      if (placeKey(current[current.length - 1]) === placeKey(next)) return current;
      return isTopLevel(next) ? [next] : [...current, next];
    });
  }, []);
  const back = () => setHistory((current) => (current.length > 1 ? current.slice(0, -1) : current));

  const replacePlaylist = useCallback(
    (list: Playlist) => setPlaylists((current) => current.map((item) => (item.id === list.id ? list : item))),
    [setPlaylists],
  );
  const createPlaylistFlow = useCallback(
    async (ids: string[] = []) => {
      if (!playlistsReady) return;
      const scope = catalogScope.current;
      const name = await prompt({ title: "新建歌单", label: "歌单名称", confirm: "创建", maxLength: 80 });
      if (!name || scope !== catalogScope.current) return;
      try {
        const list = await createPlaylist(name, ids);
        setPlaylists((current) => [...current, list]);
        toast({
          tone: "done",
          text: ids.length ? `已创建“${list.name}”，加入了 ${ids.length} 首` : `已创建歌单“${list.name}”`,
          action: { label: "查看", run: () => open({ kind: "playlist", id: list.id }) },
        });
      } catch (caught) {
        toast({ tone: "error", text: messageOf(caught) });
      }
    },
    [open, playlistsReady, prompt, setPlaylists, toast],
  );
  const addToPlaylistFlow = useCallback(
    (playlistId: string | undefined, ids: string[]) => {
      if (!playlistsReady || !ids.length) return;
      if (!playlistId) {
        void createPlaylistFlow(ids);
        return;
      }
      addToPlaylist(playlistId, ids).then(
        (list) => {
          replacePlaylist(list);
          toast({ tone: "done", text: `已加入歌单“${list.name}”${ids.length > 1 ? `（${ids.length} 首）` : ""}` });
        },
        (caught: unknown) => toast({ tone: "error", text: messageOf(caught) }),
      );
    },
    [createPlaylistFlow, playlistsReady, replacePlaylist, toast],
  );
  const changePlaylist = (list: Playlist, trackIds: string[]) => {
    replacePlaylist({ ...list, trackIds });
    updatePlaylist(list.id, { trackIds }).then(replacePlaylist, (caught: unknown) => {
      replacePlaylist(list);
      toast({ tone: "error", text: messageOf(caught) });
    });
  };
  const renamePlaylist = async (list: Playlist) => {
    const name = await prompt({
      title: "重命名歌单",
      label: "歌单名称",
      value: list.name,
      confirm: "保存",
      maxLength: 80,
    });
    if (!name || name === list.name) return;
    updatePlaylist(list.id, { name }).then(replacePlaylist, (caught: unknown) =>
      toast({ tone: "error", text: messageOf(caught) }),
    );
  };
  const removePlaylist = async (list: Playlist) => {
    const ok = await confirm({
      title: "删除歌单",
      message: <>删除“{list.name}”后无法恢复。歌单里的歌曲文件不会被删除。</>,
      confirm: "删除",
      danger: true,
    });
    if (!ok) return;
    try {
      await deletePlaylist(list.id);
      setPlaylists((current) => current.filter((item) => item.id !== list.id));
      setHistory([{ kind: "songs" }]);
      toast({ tone: "done", text: `已删除歌单“${list.name}”` });
    } catch (caught) {
      toast({ tone: "error", text: messageOf(caught) });
    }
  };
  const removeFromPlaylist = (playlistId: string, positions: number[]) => {
    const list = playlists.find((item) => item.id === playlistId);
    if (!list) return;
    const drop = new Set(positions);
    changePlaylist(
      list,
      list.trackIds.filter((_, position) => !drop.has(position)),
    );
    toast({
      tone: "done",
      text: `已从“${list.name}”移除 ${positions.length} 首`,
      action: { label: "撤销", run: () => changePlaylist(list, list.trackIds) },
    });
  };

  const clearHistory = async () => {
    if (!recentReady) return;
    const scope = recentScope.current;
    const catalog = catalogScope.current;
    if (clearingHistory.current?.scope === scope) return;
    const filter = { queryKey: recentKey, exact: true } as const;
    const owner = client.getQueryCache().find(filter);
    const sessionCurrent = watchSession();
    const ownsRead = () =>
      sessionCurrent() &&
      recentScope.current === scope &&
      owner?.isActive() &&
      client.getQueryCache().find(filter) === owner;
    if (!ownsRead()) return;
    const ok = await confirm({
      title: "清空播放记录",
      message: "最近播放的列表会被清空，不影响歌曲和收藏。",
      confirm: "清空",
      danger: true,
    });
    if (!ok) return;
    if (catalog !== catalogScope.current) return;
    if (!ownsRead() || clearingHistory.current?.scope === scope) return;
    const clear = { scope };
    clearingHistory.current = clear;
    const refreshHistory = async (confirmed: boolean) => {
      try {
        if (!ownsRead()) return;
        await client.cancelQueries(filter);
        if (!ownsRead()) return;
        await client.refetchQueries({ ...filter, type: "active" }, { cancelRefetch: false, throwOnError: true });
      } catch {
        if (ownsRead()) {
          toast({
            tone: "error",
            text: confirmed ? "清空请求已完成，但未能读取最新播放记录。" : "清空结果未确认，也未能读取最新播放记录。",
            action: { label: "重新读取", run: () => void refreshHistory(confirmed) },
          });
        }
      }
    };
    try {
      const confirmed = await clearRecent();
      if (!ownsRead()) return;
      if (!confirmed) toast({ tone: "error", text: "未收到清空确认，正在读取最新播放记录。" });
      // DELETE and a play may commit in either order. Read the authoritative
      // list; a later play receipt already reconciles reads that it overlaps.
      await refreshHistory(confirmed);
    } catch (caught) {
      if (ownsRead()) toast({ tone: "error", text: messageOf(caught) });
    } finally {
      if (clearingHistory.current === clear) clearingHistory.current = undefined;
    }
  };

  const saveSources = async (custom: boolean, items: Array<{ spaceId: string; folderId?: string }>) => {
    const requestedIn = catalogScope.current;
    const saved = await setSources(
      custom,
      items.map(({ spaceId, folderId }) => ({ spaceId, folderId })),
    );
    if (requestedIn !== catalogScope.current) return;
    catalogScope.current += 1;
    setPreviousSourceVersion(library?.version);
    setStatus(undefined);
    setSourcesState(saved);
    setSourcesOpen(false);
    setHistory([{ kind: "songs" }]);
    rescan();
  };

  // Search loads pinyin matching the first time it is used.
  const searching = place.kind === "search";
  useEffect(() => {
    if (!searching || pinyin) return;
    let live = true;
    loadPinyin().then(
      (match) => {
        if (live) setPinyin(() => match);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [searching, pinyin]);
  const results = useMemo(() => search(index, deferredQuery, pinyin), [index, deferredQuery, pinyin]);
  useEffect(() => {
    const term = query.trim();
    if (!term || !searching) return;
    const timer = window.setTimeout(
      () => setSearches((current) => [term, ...current.filter((item) => item !== term)].slice(0, 8)),
      1500,
    );
    return () => window.clearTimeout(timer);
  }, [query, searching, setSearches]);

  const music: Music = useMemo(
    () => ({
      index,
      player,
      favorites: favoriteSet,
      favoritesReady,
      playlistsReady,
      playlists,
      open,
      toggleFavorite,
      addToPlaylist: addToPlaylistFlow,
      showMenu: (point, target) => {
        const box = appRef.current?.getBoundingClientRect();
        setMenu({ x: point.clientX - (box?.left ?? 0), y: point.clientY - (box?.top ?? 0), target });
      },
    }),
    [index, player, favoriteSet, favoritesReady, playlistsReady, playlists, open, toggleFavorite, addToPlaylistFlow],
  );

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    const typing = Boolean(target.closest("input, textarea, select, [contenteditable=true]"));
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
      event.preventDefault();
      searchRef.current?.focus();
      return;
    }
    if (typing) return;
    if (event.key === " " && !target.closest("button, [role=slider]")) {
      event.preventDefault();
      player.toggle();
    } else if ((event.ctrlKey || event.metaKey) && event.key === "ArrowRight") {
      event.preventDefault();
      player.next();
    } else if ((event.ctrlKey || event.metaKey) && event.key === "ArrowLeft") {
      event.preventDefault();
      player.previous();
    } else if (event.key === "Escape" && overlay === "queue") setOverlay(undefined);
  };

  const plays = useMemo(() => new Map(recent.map((play) => [play.trackId, play.plays])), [recent]);
  const counts = {
    tracks: index.tracks.length,
    albums: index.albums.filter((album) => album.id !== "album:unknown").length,
    artists: index.artists.length,
    genres: index.genres.length,
    favorites: favorites.filter((item) => index.byId.has(item.trackId)).length,
  };

  let content;
  if (loadFailure) {
    content = (
      <div className={`${styles.muView} ${styles.muWelcome}`}>
        <span className={`${styles.muWelcomeArt} ${styles.offline}`}>
          <CircleAlert />
        </span>
        <h1>音乐库暂时打不开</h1>
        <p role="alert">{loadFailure}</p>
        <div className={styles.muHeroActions}>
          <button
            type="button"
            className={styles.muPrimary}
            onClick={() => {
              setLoadFailure("");
              setLoadAttempt((attempt) => attempt + 1);
            }}
          >
            重新载入
          </button>
        </div>
      </div>
    );
  } else if (!library) {
    content = (
      <div className={`${styles.muView} ${styles.muLoading}`} aria-busy="true">
        <span className={`${styles.muSkeleton} ${styles.title}`} />
        {Array.from({ length: 8 }, (_, row) => (
          <span key={row} className={`${styles.muSkeleton} row`} />
        ))}
      </div>
    );
  } else if (sourcePending) {
    const failed = !catalog.isFetching && (catalog.isError || catalog.data !== undefined);
    content = (
      <div className={`${styles.muView} ${styles.muWelcome}`}>
        <h1>{failed ? "已保存音乐文件夹，暂未读取到新列表" : "正在读取新文件夹的歌曲"}</h1>
        {failed && (
          <button type="button" className={styles.muPrimary} onClick={retryCatalog}>
            重试读取歌曲
          </button>
        )}
      </div>
    );
  } else if (place.kind === "recent" && !recentReady) {
    content = (
      <UnavailableCollection
        label="最近播放"
        failed={recentRead.isError && !recentRead.isFetching}
        retry={() => void recentRead.refetch({ cancelRefetch: false })}
      />
    );
  } else if (place.kind === "favorites" && !favoritesReady) {
    content = (
      <UnavailableCollection
        label="收藏"
        failed={favoriteRead.isError && !favoriteRead.isFetching}
        retry={() => void favoriteRead.refetch({ cancelRefetch: false })}
      />
    );
  } else if (!library.items.length && catalogRefresh && place.kind !== "playlist") {
    content = (
      <div className={`${styles.muView} ${styles.muWelcome}`}>
        <h1>歌曲列表尚未更新</h1>
        <p>
          {catalogRefresh === "failed"
            ? "扫描已完成。可以在音乐库状态中重试读取，不用重新扫描。"
            : "扫描已完成，正在读取更新后的歌曲。"}
        </p>
      </div>
    );
  } else if (!library.items.length && place.kind !== "playlist" && place.kind !== "search") {
    const progress = status?.scan.total ? `（${status.scan.done} / ${status.scan.total}）` : "";
    content = (
      <LibraryEmpty
        scanning={scanning || (!status && !scanStartFailed)}
        progress={progress}
        volumeOffline={status?.scan.error === "volume_unavailable"}
        onOpenFiles={onOpenFiles}
        onSources={() => setSourcesOpen(true)}
        onRescan={rescan}
      />
    );
  } else {
    switch (place.kind) {
      case "songs":
        content = <SongsView sort={songSort} onSort={setSongSort} />;
        break;
      case "albums":
        content = <AlbumsView sort={albumSort} onSort={setAlbumSort} />;
        break;
      case "album":
        content = <AlbumView album={index.albumsById.get(place.id)} />;
        break;
      case "artists":
        content = <ArtistsView />;
        break;
      case "artist":
        content = <ArtistView artist={index.artistsByKey.get(place.key)} plays={plays} />;
        break;
      case "genres":
        content = <GenresView />;
        break;
      case "genre":
        content = <GenreView genre={index.genresByKey.get(place.key)} />;
        break;
      case "folders":
        content = <FoldersView folderKey={place.key} sources={sources} />;
        break;
      case "recent":
        content = <RecentView recent={recent} onClear={() => void clearHistory()} />;
        break;
      case "favorites":
        content = <FavoritesView order={favorites.map((item) => item.trackId)} />;
        break;
      case "playlist": {
        const list = playlists.find((item) => item.id === place.id);
        content = (
          <PlaylistView
            playlist={list}
            onRename={() => list && void renamePlaylist(list)}
            onDelete={() => list && void removePlaylist(list)}
            onReorder={(positions, to) => list && changePlaylist(list, moveRows(list.trackIds, positions, to))}
          />
        );
        break;
      }
      case "search":
        content = (
          <SearchView
            query={deferredQuery}
            input={query}
            onInput={setQuery}
            results={results}
            history={searches}
            pinyinReady={Boolean(pinyin)}
            onPick={(term) => {
              setQuery(term);
              searchRef.current?.focus();
            }}
          />
        );
        break;
    }
  }

  const infoTrack = info ? index.byId.get(info) : undefined;
  return (
    <MusicContext.Provider value={music}>
      <div
        className={`${styles.muApp}${overlay === "lyrics" && player.current ? ` ${styles.staged}` : ""}`}
        ref={appRef}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <Sidebar
          place={place}
          query={query}
          searchRef={searchRef}
          status={status}
          scanStartFailed={scanStartFailed}
          catalogRefresh={catalogRefresh}
          onRetryCatalog={retryCatalog}
          counts={counts}
          onPlace={open}
          onQuery={setQuery}
          playlistUnavailable={
            !playlistsReady && (
              <UnavailableCollection
                label="歌单"
                failed={playlistRead.isError && !playlistRead.isFetching}
                retry={() => void playlistRead.refetch({ cancelRefetch: false })}
              />
            )
          }
          onCreatePlaylist={(ids) => void createPlaylistFlow(ids)}
          onRescan={rescan}
          onSources={() => setSourcesOpen(true)}
        />
        <main className={`${styles.muMain}${history.length > 1 ? ` ${styles.hasBack}` : ""}`}>
          <div className={styles.muTopbar}>
            {history.length > 1 && (
              <button type="button" className={styles.muBack} aria-label="返回" onClick={back}>
                <ArrowLeft />
              </button>
            )}
          </div>
          <div className={styles.muContent} key={placeKey(place)}>
            {content}
          </div>
          {overlay === "queue" && <QueuePanel onClose={() => setOverlay(undefined)} />}
        </main>
        {overlay === "lyrics" && player.current && <NowPlaying onClose={() => setOverlay(undefined)} />}
        <PlayerBar view={overlay} onView={setOverlay} />
        {menu && (
          <TrackMenu
            menu={menu}
            onClose={() => setMenu(undefined)}
            onRemoveFromPlaylist={removeFromPlaylist}
            onInfo={setInfo}
          />
        )}
        {infoTrack && <TrackInfo track={infoTrack} sources={sources} onClose={() => setInfo(undefined)} />}
        {sourcesOpen && sources && (
          <SourcesDialog sources={sources} onSave={saveSources} onClose={() => setSourcesOpen(false)} />
        )}
        {dialog}
        {toasts}
      </div>
    </MusicContext.Provider>
  );
}

function TrackInfo({ track, sources, onClose }: { track: Track; sources?: MusicSources; onClose: () => void }) {
  useEffect(() => {
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [onClose]);
  const kind = sources?.items.find((source) => source.spaceId === track.spaceId)?.spaceKind;
  const location = [spaceLabel(kind && { kind }), track.folder, track.name].filter(Boolean).join(" / ");
  const rows: Array<[string, string]> = [
    ["标题", track.title],
    ["歌手", track.artists?.join(" / ") || track.artist || unknownArtist],
    ["专辑", track.album || unknownAlbum],
    ...(track.albumArtist ? [["专辑歌手", track.albumArtist] as [string, string]] : []),
    ...(track.genres?.length ? [["类型", track.genres.join(" / ")] as [string, string]] : []),
    ...(track.year ? [["年份", String(track.year)] as [string, string]] : []),
    ...(track.trackNo
      ? [
          ["曲目", track.discNo ? `第 ${track.discNo} 碟 · 第 ${track.trackNo} 首` : `第 ${track.trackNo} 首`] as [
            string,
            string,
          ],
        ]
      : []),
    ["时长", formatDuration(track.durationMs)],
    ["格式", `${qualityOf(track)} · ${formatBytes(track.sizeBytes)}`],
    ["位置", location],
    ["加入音乐库", new Date(track.addedAt).toLocaleString("zh-CN")],
  ];
  return (
    <div
      className={feedbackStyles.phDialogBackdrop}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className={`${feedbackStyles.phDialog} ${styles.muInfo}`}
        role="dialog"
        aria-modal="true"
        aria-label="歌曲信息"
      >
        <h3>歌曲信息</h3>
        <dl>
          {rows.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <div className={`${styles.phDialogActions} ${feedbackStyles.phDialogActions}`}>
          <button type="button" className="primary" onClick={onClose}>
            完成
          </button>
        </div>
      </div>
    </div>
  );
}

function UnavailableCollection({ label, failed, retry }: { label: string; failed: boolean; retry: () => void }) {
  return failed ? (
    <div>
      <p role="status">暂未读取到{label}</p>
      <button type="button" onClick={retry}>
        重试读取{label}
      </button>
    </div>
  ) : (
    <p role="status">正在读取{label}</p>
  );
}
