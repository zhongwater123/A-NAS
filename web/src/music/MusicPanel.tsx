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
  listSources,
  type MusicLibrary,
  type MusicSources,
  type MusicStatus,
  type Playlist,
  type Play as PlayRecord,
  readTracks,
  recordPlay,
  scanMusic,
  setFavorite,
  setSources,
  type Track,
  updatePlaylist,
} from "./api";
import { type Music, MusicContext, MusicReadNotice, type Place } from "./context";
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
import { openingKeys, useOpeningResource } from "./opening";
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

const emptyRecent: PlayRecord[] = [];
const emptyPlaylists: Playlist[] = [];
const statusPoll = 1500;
// While a scan runs the library reloads at most this often.
const reloadInterval = 5000;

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

// Settings identity describes the draft; catalog reads use space and path.
function sameCatalogScopes(previous: MusicSources, next: MusicSources): boolean {
  const key = ({ spaceId, path }: MusicSources["items"][number]) => JSON.stringify([spaceId, path]);
  const before = new Set(previous.items.map(key));
  const after = new Set(next.items.map(key));
  return before.size === after.size && [...before].every((scope) => after.has(scope));
}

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
export function MusicPanel(props: Props) {
  return <MemberMusicPanel key={props.userId} {...props} />;
}

type RecentRecovery = {
  phase: "deleting" | "ready" | "reading" | "failed";
  generation: number;
  clearResult?: boolean;
  playNeedsRead: boolean;
  ownsRead: () => boolean;
  ownsQuery: () => boolean;
  retryRead: () => void;
  cancelRead: () => void;
  flush: () => Promise<void>;
};

function MemberMusicPanel({ userId, onOpenFiles }: Props) {
  const [stillSignedIn] = useState(watchSession);
  const [{ library, observedSourceVersion }, setCatalogueView] = useState<{
    library?: MusicLibrary;
    observedSourceVersion?: number;
  }>({});
  const [status, setStatus] = useState<MusicStatus>();
  const [loadFailure, setLoadFailure] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [scanStartFailed, setScanStartFailed] = useState(false);
  const catalogScope = useRef(0);
  const [sourceRevision, setSourceRevision] = useState(0);
  const [previousSourceVersion, setPreviousSourceVersion] = useState<number>();
  const windowLifetime = useRef<AbortController>(null);
  useLayoutEffect(() => {
    const lifetime = new AbortController();
    windowLifetime.current = lifetime;
    return () => {
      lifetime.abort();
      catalogScope.current += 1;
    };
  }, []);
  const sessionActive = useCallback(() => {
    // The desktop reports a 401 before React has necessarily unmounted
    // this window. Retire requests still waiting at the write gate.
    if (stillSignedIn()) return true;
    windowLifetime.current?.abort();
    return false;
  }, [stillSignedIn]);
  const writeSignal = useCallback(() => {
    const signal = windowLifetime.current?.signal;
    return sessionActive() && !signal?.aborted ? signal : undefined;
  }, [sessionActive]);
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

  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }));
  useEffect(() => {
    client.mount();
    return () => client.unmount();
  }, [client]);
  const startScan = useCallback(() => {
    const scope = catalogScope.current;
    const signal = writeSignal();
    if (!signal) return;
    void scanMusic(signal).then(
      (started) => {
        if (signal.aborted || !sessionActive() || scope !== catalogScope.current) return;
        setScanStartFailed(false);
        setStatus(started);
      },
      (caught: unknown) => {
        if (signal.aborted || !sessionActive() || scope !== catalogScope.current) return;
        setScanStartFailed(true);
        toast({ tone: "error", text: messageOf(caught) });
      },
    );
  }, [sessionActive, toast, writeSignal]);
  const rescan = () => {
    if (library) startScan();
  };

  // Only the indexed tracks gate playback and the automatic scan. The
  // other opening reads run in parallel and recover independently.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void readTracks(signal).then(
      (tracks) => {
        if (signal.aborted || !sessionActive()) return;
        setCatalogueView({ library: tracks });
        startScan();
      },
      (caught: unknown) => {
        if (signal.aborted || !sessionActive()) return;
        controller.abort();
        void client.cancelQueries({ queryKey: openingKeys(loadAttempt) });
        setLoadFailure(messageOf(caught));
      },
    );
    return () => controller.abort();
  }, [client, loadAttempt, sessionActive, startScan]);

  const opening = !loadFailure;
  const [earlyPlays, setEarlyPlays] = useState(0);
  const [recentRevision, setRecentRevision] = useState(0);
  const favoritesRead = useOpeningResource(client, loadAttempt, "favorites", listFavorites, opening, sessionActive);
  const playlistsRead = useOpeningResource(client, loadAttempt, "playlists", listPlaylists, opening, sessionActive);
  const sourcesRead = useOpeningResource(client, loadAttempt, "sources", listSources, opening, sessionActive);
  const recentRead = useOpeningResource(
    client,
    loadAttempt,
    `recent:${recentRevision}`,
    listRecent,
    opening && !earlyPlays,
    sessionActive,
  );
  const { data: favorites, update: setFavorites } = favoritesRead;
  const { data: playlistItems, update: setPlaylists } = playlistsRead;
  const { data: sources, update: setSourcesState } = sourcesRead;
  const { data: recentItems, update: setRecent, cancel: cancelRecentRead } = recentRead;
  const favoritesReady = Boolean(library && favorites);
  const playlistsReady = Boolean(library && playlistItems);
  const playlistsPending = playlistsReady ? undefined : playlistsRead.pending;
  const playlists = playlistItems ?? emptyPlaylists;
  const recent = recentItems ?? emptyRecent;

  const scanning = status?.scan.state === "scanning";
  const shown = useWindowShown(appRef);

  const polling = shown && scanning;
  useQuery(
    {
      queryKey: ["music", "status", userId, sourceRevision, polling],
      enabled: polling,
      initialData: null,
      staleTime: Infinity,
      refetchInterval: statusPoll,
      queryFn: async ({ signal }) => {
        const scope = catalogScope.current;
        const next = await getMusicStatus(signal);
        if (!signal.aborted && sessionActive() && scope === catalogScope.current) setStatus(next);
        return null;
      },
    },
    client,
  );

  // A slow partial read can finish across several status polls. Switch
  // to a separate, manually retryable read for the final version.
  // SetSources advances the library version even when the scan fails.
  const sourcePending =
    observedSourceVersion !== undefined ||
    (previousSourceVersion !== undefined && !!library && library.version <= previousSourceVersion);
  const outdated = sourcePending || (!!status && !!library && status.version > library.version);
  const catalog = useQuery(
    {
      queryKey: [
        "music",
        "tracks",
        userId,
        sourceRevision,
        previousSourceVersion,
        observedSourceVersion,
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
          sessionActive() &&
          scope === catalogScope.current &&
          (!status || scanning || next.version >= status.version)
        ) {
          setCatalogueView((current) => {
            const floor = current.observedSourceVersion;
            if (floor !== observedSourceVersion) return current;
            if (floor !== undefined && next.version < floor) return current;
            if (
              current.library &&
              (current.library.version > next.version ||
                (current.library.version === next.version && floor === undefined))
            )
              return current;
            return { library: next };
          });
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

  const pendingHistoryPlays = useRef(0);
  const recentRecovery = useRef<RecentRecovery | undefined>(undefined);
  const [recentProgress, setRecentProgress] = useState<{ intent: RecentRecovery; failed: boolean }>();
  const prepareRecentRecovery = useCallback(
    (signal: AbortSignal, phase: "deleting" | "ready") => {
      const filter = { queryKey: [...openingKeys(loadAttempt), `recent:${recentRevision}`], exact: true } as const;
      const owner = client.getQueryCache().find(filter);
      const ownsQuery = () => owner !== undefined && owner === client.getQueryCache().find(filter);
      const ownsRead = () => writeSignal() === signal && ownsQuery() && owner?.isActive() === true;
      const recovery: RecentRecovery = {
        phase,
        playNeedsRead: phase === "ready",
        generation: 0,
        ownsRead,
        ownsQuery,
        retryRead: () => {
          if (!ownsRead() || recentRecovery.current !== recovery || recovery.phase !== "failed") return;
          recovery.phase = "ready";
          setRecentProgress({ intent: recovery, failed: false });
          void recovery.flush();
        },
        cancelRead: () => void client.cancelQueries(filter),
        flush: async () => {
          if (
            !ownsRead() ||
            recentRecovery.current !== recovery ||
            recovery.phase !== "ready" ||
            pendingHistoryPlays.current
          )
            return;
          const generation = recovery.generation;
          recovery.phase = "reading";
          const stillCurrent = () =>
            ownsRead() && recentRecovery.current === recovery && recovery.generation === generation;
          try {
            await client.cancelQueries(filter);
            if (!stillCurrent() || !owner) return;
            await owner.fetch(undefined, { cancelRefetch: false });
            if (stillCurrent()) {
              recentRecovery.current = undefined;
              setRecentProgress(undefined);
            }
          } catch {
            if (!stillCurrent()) return;
            recovery.phase = "failed";
            setRecentProgress({ intent: recovery, failed: true });
            toast({
              tone: "error",
              text:
                recovery.clearResult === undefined
                  ? "未能核对最新播放记录。"
                  : recovery.clearResult
                    ? "清空请求已完成，但未能读取最新播放记录。"
                    : "清空结果未确认，也未能读取最新播放记录。",
            });
          }
        },
      };
      return recovery;
    },
    [client, loadAttempt, recentRevision, toast, writeSignal],
  );
  const onPlayed = useCallback(
    (trackId: string) => {
      const signal = writeSignal();
      if (!signal) return;
      pendingHistoryPlays.current += 1;
      const clear = recentRecovery.current;
      if (clear?.phase === "reading" && clear.ownsRead()) {
        clear.generation += 1;
        clear.phase = "ready";
        clear.cancelRead(); // synchronous Query cancel/revert before optimistic change
      }
      const updated = setRecent((current) => [
        {
          trackId,
          playedAt: new Date().toISOString(),
          plays: (current.find((play) => play.trackId === trackId)?.plays ?? 0) + 1,
        },
        ...current.filter((play) => play.trackId !== trackId),
      ]);
      if (!updated) {
        // Discard an initial read that might not include this play. Once
        // early writes settle, Recent reads the server, never replays a POST.
        cancelRecentRead();
        setEarlyPlays((pending) => pending + 1);
      }
      const recovery = updated ? prepareRecentRecovery(signal, "ready") : undefined;
      void recordPlay(trackId, signal)
        .then((confirmed) => {
          if (confirmed || !recovery?.ownsRead()) return;
          const current = recentRecovery.current;
          if (current?.ownsRead()) {
            // Keep the play's obligation if a concurrent clear later fails.
            current.playNeedsRead = true;
            return;
          }
          recentRecovery.current = recovery;
          setRecentProgress({ intent: recovery, failed: false });
        })
        .catch(() => undefined)
        .finally(() => {
          if (!updated) {
            setEarlyPlays((pending) => pending - 1);
            setRecentRevision((current) => current + 1);
          }
          pendingHistoryPlays.current -= 1;
          void recentRecovery.current?.flush();
        });
    },
    [cancelRecentRead, prepareRecentRecovery, setRecent, writeSignal],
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
    admissionBlocked: sourcePending,
    onPlayed,
    onError,
  });

  const favoriteSet = useMemo(() => new Set(favorites?.map((item) => item.trackId)), [favorites]);
  // Quick toggles see each other's changes before the next render.
  const favoritesRef = useRef(favoriteSet);
  useLayoutEffect(() => {
    favoritesRef.current = favoriteSet;
  });
  const toggleFavorite = useCallback(
    (trackId: string) => {
      const signal = writeSignal();
      if (!favoritesReady || !signal) return;
      const on = !favoritesRef.current.has(trackId);
      favoritesRef.current = new Set(favoritesRef.current);
      if (on) favoritesRef.current.add(trackId);
      else favoritesRef.current.delete(trackId);
      setFavorites((current) =>
        on
          ? [{ trackId, addedAt: new Date().toISOString() }, ...current]
          : current.filter((item) => item.trackId !== trackId),
      );
      setFavorite(trackId, on, signal).catch((caught: unknown) => {
        setFavorites((current) =>
          on
            ? current.filter((item) => item.trackId !== trackId)
            : [{ trackId, addedAt: new Date().toISOString() }, ...current],
        );
        toast({ tone: "error", text: messageOf(caught) });
      });
    },
    [favoritesReady, setFavorites, toast, writeSignal],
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
  const openSources = () => {
    if (!library) return;
    if (sources) setSourcesOpen(true);
    else open({ kind: "folders" });
  };

  const replacePlaylist = useCallback(
    (list: Playlist) => setPlaylists((current) => current.map((item) => (item.id === list.id ? list : item))),
    [setPlaylists],
  );
  const createPlaylistFlow = useCallback(
    async (ids: string[] = []) => {
      if (!playlistsReady || !writeSignal()) return;
      const name = await prompt({ title: "新建歌单", label: "歌单名称", confirm: "创建", maxLength: 80 });
      const signal = writeSignal();
      if (!name || !signal) return;
      try {
        const list = await createPlaylist(name, ids, signal);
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
    [open, playlistsReady, prompt, setPlaylists, toast, writeSignal],
  );
  const addToPlaylistFlow = useCallback(
    (playlistId: string | undefined, ids: string[]) => {
      const signal = writeSignal();
      if (!ids.length || !playlistsReady || !signal) return;
      if (!playlistId) {
        void createPlaylistFlow(ids);
        return;
      }
      addToPlaylist(playlistId, ids, signal).then(
        (list) => {
          replacePlaylist(list);
          toast({ tone: "done", text: `已加入歌单“${list.name}”${ids.length > 1 ? `（${ids.length} 首）` : ""}` });
        },
        (caught: unknown) => toast({ tone: "error", text: messageOf(caught) }),
      );
    },
    [createPlaylistFlow, playlistsReady, replacePlaylist, toast, writeSignal],
  );
  const changePlaylist = (list: Playlist, trackIds: string[]) => {
    const signal = writeSignal();
    if (!playlistsReady || !signal) return;
    replacePlaylist({ ...list, trackIds });
    updatePlaylist(list.id, { trackIds }, signal).then(replacePlaylist, (caught: unknown) => {
      replacePlaylist(list);
      toast({ tone: "error", text: messageOf(caught) });
    });
  };
  const renamePlaylist = async (list: Playlist) => {
    if (!playlistsReady || !writeSignal()) return;
    const name = await prompt({
      title: "重命名歌单",
      label: "歌单名称",
      value: list.name,
      confirm: "保存",
      maxLength: 80,
    });
    const signal = writeSignal();
    if (!name || name === list.name || !signal) return;
    updatePlaylist(list.id, { name }, signal).then(replacePlaylist, (caught: unknown) =>
      toast({ tone: "error", text: messageOf(caught) }),
    );
  };
  const removePlaylist = async (list: Playlist) => {
    if (!playlistsReady || !writeSignal()) return;
    const ok = await confirm({
      title: "删除歌单",
      message: <>删除“{list.name}”后无法恢复。歌单里的歌曲文件不会被删除。</>,
      confirm: "删除",
      danger: true,
    });
    const signal = writeSignal();
    if (!ok || !signal) return;
    try {
      await deletePlaylist(list.id, signal);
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
    if (!recentItems || !writeSignal()) return;
    const catalogAtOpen = catalogScope.current;
    const signalAtOpen = writeSignal();
    if (!signalAtOpen) return;
    const clear = prepareRecentRecovery(signalAtOpen, "deleting");
    const { ownsRead } = clear;
    const busy = () => recentRecovery.current?.ownsRead();
    if (!ownsRead() || busy()) return;
    const ok = await confirm({
      title: "清空播放记录",
      message: "最近播放的列表会被清空，不影响歌曲和收藏。",
      confirm: "清空",
      danger: true,
    });
    if (!ok || !signalAtOpen || !ownsRead() || catalogAtOpen !== catalogScope.current) return;
    if (busy()) return;

    recentRecovery.current = clear;
    setRecentProgress({ intent: clear, failed: false });
    let confirmed: boolean;
    try {
      confirmed = await clearRecent(signalAtOpen);
    } catch (caught) {
      if (ownsRead() && recentRecovery.current === clear) toast({ tone: "error", text: messageOf(caught) });
      if (recentRecovery.current === clear) {
        if (ownsRead() && clear.playNeedsRead) {
          clear.phase = "ready";
          await clear.flush();
          return;
        }
        recentRecovery.current = undefined;
        if (ownsRead()) setRecentProgress(undefined);
      }
      return;
    }
    if (!ownsRead() || recentRecovery.current !== clear) {
      if (recentRecovery.current === clear) recentRecovery.current = undefined;
      return;
    }
    if (!confirmed) toast({ tone: "error", text: "未收到清空确认，正在读取最新播放记录。" });
    clear.clearResult = confirmed;
    clear.phase = "ready";
    await clear.flush();
  };

  const saveSources = async (custom: boolean, items: Array<{ spaceId: string; folderId?: string }>) => {
    const signal = writeSignal();
    if (!sources || !signal) return;
    const requestedIn = catalogScope.current;
    const saved = await setSources(
      custom,
      items.map(({ spaceId, folderId }) => ({ spaceId, folderId })),
      signal,
    );
    if (!sessionActive() || requestedIn !== catalogScope.current) return;
    catalogScope.current += 1;
    setSourceRevision((current) => current + 1);
    setCatalogueView((current) => ({ library: current.library }));
    setPreviousSourceVersion(library?.version);
    setStatus(undefined);
    setSourcesState(() => saved);
    setSourcesOpen(false);
    setHistory([{ kind: "songs" }]);
    rescan();
  };

  const observeSources = async () => {
    const signal = writeSignal();
    const scope = catalogScope.current;
    const filter = { queryKey: sourcesRead.queryKey, exact: true } as const;
    const owner = client.getQueryCache().find<MusicSources>(filter);
    if (!owner || !signal || !sources || !library) return;
    const result = await owner.fetch(undefined, { cancelRefetch: false });
    if (writeSignal() !== signal || scope !== catalogScope.current || owner !== client.getQueryCache().find(filter)) {
      return;
    }
    if (!sameCatalogScopes(sources, result)) {
      catalogScope.current += 1;
      setSourceRevision((current) => current + 1);
      setPreviousSourceVersion(undefined);
      setCatalogueView((current) => ({
        library: current.library,
        observedSourceVersion: current.library?.version ?? library.version,
      }));
      setStatus(undefined);
      setHistory([{ kind: "songs" }]);
    }
    return result;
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
      playlists,
      playlistsPending,
      open,
      toggleFavorite,
      addToPlaylist: addToPlaylistFlow,
      showMenu: (point, target) => {
        const box = appRef.current?.getBoundingClientRect();
        setMenu({ x: point.clientX - (box?.left ?? 0), y: point.clientY - (box?.top ?? 0), target });
      },
    }),
    [index, player, favoriteSet, favoritesReady, playlists, playlistsPending, open, toggleFavorite, addToPlaylistFlow],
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
    favorites: favorites?.filter((item) => index.byId.has(item.trackId)).length ?? 0,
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
    const failedTitle =
      observedSourceVersion !== undefined ? "暂未读取到当前设置的歌曲" : "已保存音乐文件夹，暂未读取到新列表";
    content = (
      <div className={`${styles.muView} ${styles.muWelcome}`}>
        <h1>{failed ? failedTitle : "正在读取新文件夹的歌曲"}</h1>
        {failed && (
          <button type="button" className={styles.muPrimary} onClick={retryCatalog}>
            重试读取歌曲
          </button>
        )}
      </div>
    );
  } else if (place.kind === "favorites" && !favoritesReady) {
    content = (
      <div className={styles.muView}>
        <MusicReadNotice name="收藏" read={favoritesRead.pending} />
      </div>
    );
  } else if (place.kind === "recent" && !recentItems) {
    content = (
      <div className={styles.muView}>
        <MusicReadNotice name="播放记录" read={recentRead.pending} />
      </div>
    );
  } else if (place.kind === "folders" && !sources) {
    content = (
      <div className={styles.muView}>
        <MusicReadNotice name="音乐文件夹" read={sourcesRead.pending} />
      </div>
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
        onSources={openSources}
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
      case "recent": {
        const progress = recentProgress?.intent.ownsQuery() ? recentProgress : undefined;
        content = (
          <RecentView
            recent={recent}
            onClear={() => void clearHistory()}
            clearBusy={Boolean(progress)}
            onClearRetry={progress?.failed ? progress.intent.retryRead : undefined}
          />
        );
        break;
      }
      case "favorites":
        content = <FavoritesView order={favorites?.map((item) => item.trackId) ?? []} />;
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
          libraryReady={Boolean(library)}
          scanStartFailed={scanStartFailed}
          catalogRefresh={catalogRefresh}
          onRetryCatalog={retryCatalog}
          counts={counts}
          onPlace={open}
          onQuery={setQuery}
          onCreatePlaylist={(ids) => void createPlaylistFlow(ids)}
          onRescan={rescan}
          onSources={openSources}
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
          <SourcesDialog
            sources={sources}
            onSave={saveSources}
            onObserve={observeSources}
            onClose={() => setSourcesOpen(false)}
          />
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
