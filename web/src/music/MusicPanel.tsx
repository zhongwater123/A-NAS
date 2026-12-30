import { replaceEqualDeep, useMutation, useQuery } from "@tanstack/react-query";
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
import { afterFailedWrite, rereadLabel } from "../api/unanswered";
import { formatBytes } from "../lib/bytes";
import { spaceLabel } from "../lib/spaces";
import { useDialogs, useToasts } from "../ui/feedback";
import feedbackStyles from "../ui/feedback.module.css";
import { useLocalQueryClient } from "../ui/useLocalQueryClient";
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
  sameOrder,
  scanMusic,
  setSources,
  type Track,
  updatePlaylist,
} from "./api";
import { type Music, MusicProviders, MusicReadNotice, type Place, type TrackMenuOrigin } from "./context";
import {
  buildIndex,
  canMatchPinyin,
  formatDuration,
  type PinyinMatch,
  qualityOf,
  type SongSort,
  search,
  unknownAlbum,
  unknownArtist,
} from "./library";
import { type MenuState, TrackMenu } from "./Menu";
import styles from "./music.module.css";
import { NowPlaying } from "./NowPlaying";
import { openingKeys, useOpeningResource } from "./opening";
import { PlayerBar } from "./PlayerBar";
import { loadPinyin } from "./pinyin";
import { usePlayer } from "./player";
import { QueuePanel } from "./QueuePanel";
import { playlistsUnread, Sidebar } from "./Sidebar";
import { SourcesDialog } from "./SourcesDialog";
import { useFavoriteIntents } from "./useFavoriteIntents";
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

interface Props {
  userId: string;
  onOpenFiles?: () => void;
}

const emptyRecent: PlayRecord[] = [];
const emptyPlaylists: Playlist[] = [];
const statusPoll = 1500;
// While a scan runs the library reloads at most this often.
const reloadInterval = 5000;
const scanKey = ["music", "scan"] as const;

interface ScanIntent {
  scope: number;
  controller: AbortController;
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
const isTopLevel = (place: Place) =>
  topLevel.has(place.kind) || (place.kind === "folders" && !place.key && !place.sourceRoot);

const placeKey = (place: Place) => {
  switch (place.kind) {
    case "album":
    case "playlist":
      return `${place.kind}:${place.id}`;
    case "artist":
    case "genre":
      return `${place.kind}:${place.key}`;
    case "folders":
      return place.sourceRoot
        ? `source:${JSON.stringify([place.sourceRoot.spaceId, place.sourceRoot.folderId])}`
        : `folders:${place.key ?? ""}`;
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

function MemberMusicPanel({ userId, onOpenFiles }: Props) {
  const [stillSignedIn] = useState(watchSession);
  const [{ library, observedSourceVersion }, setCatalogueView] = useState<{
    library?: MusicLibrary;
    observedSourceVersion?: number;
  }>({});
  const [status, setStatus] = useState<MusicStatus>();
  const [loadFailure, setLoadFailure] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const catalogScope = useRef(0);
  const [sourceRevision, setSourceRevision] = useState(0);
  // A finished scan that advanced the library may have followed a renamed
  // source folder. Read the sources once for that library version.
  const sourceBaseline = useRef<number | undefined>(undefined);
  const currentSourceTarget = useRef<number | undefined>(undefined);
  const [sourceRead, setSourceRead] = useState<number>();
  const onScanStatus = useCallback((next: MusicStatus) => {
    // A poll that found nothing new renders nothing.
    setStatus((current) => replaceEqualDeep(current, next));
    if (
      next.scan.state === "idle" &&
      !next.scan.error &&
      sourceBaseline.current !== undefined &&
      next.version > Math.max(sourceBaseline.current, currentSourceTarget.current ?? 0)
    ) {
      currentSourceTarget.current = next.version;
      setSourceRead(next.version);
    }
  }, []);
  const scanIntent = useRef<ScanIntent>(undefined);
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
  const [lyricsOpener, setLyricsOpener] = useState<HTMLButtonElement>();
  const [menu, setMenu] = useState<MenuState>();
  const [info, setInfo] = useState<{
    id: string;
    origin?: TrackMenuOrigin;
    focus: (dialog: HTMLDivElement) => void;
  }>();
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
  const [pinyin, setPinyin] = useState<{ match: PinyinMatch } | "failed">();
  const { prompt, confirm, dialog } = useDialogs();
  const { toast, element: toasts } = useToasts();
  const client = useLocalQueryClient();
  const ended = useCallback((signal: AbortSignal) => !sessionActive() || signal.aborted, [sessionActive]);
  // writeFailed reads the list again and tells the member how the write went.
  // hold gets the retry of a list that could not be read.
  const writeFailed = useCallback(
    async function tell(
      error: unknown,
      signal: AbortSignal,
      reread: (signal: AbortSignal) => Promise<unknown>,
      hold?: (retry: () => void) => void,
    ) {
      if (ended(signal)) return;
      const { text, stale } = await afterFailedWrite(error, reread, { domain: "music", cancelled: signal });
      if (ended(signal)) return;
      const retry = () => void tell(error, signal, reread, hold);
      if (stale) hold?.(retry);
      toast({ tone: "error", text, action: stale ? { label: rereadLabel, run: retry } : undefined });
    },
    [ended, toast],
  );
  const { favorites, loadFavorites, markFavorites, toggleFavorite } = useFavoriteIntents(writeSignal, writeFailed);
  const readScanStatus = useCallback(
    async (signal: AbortSignal) => {
      const scope = catalogScope.current;
      const next = await getMusicStatus(signal);
      if (!signal.aborted && scope === catalogScope.current && sessionActive()) onScanStatus(next);
    },
    [onScanStatus, sessionActive],
  );
  const appRef = useRef<HTMLDivElement>(null);
  const lyricsStage = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const inlineSearchRef = useRef<HTMLInputElement>(null);
  const inlineSearchOrigin = useRef<Element | null>(null);
  const index = useMemo(() => buildIndex(library?.items ?? []), [library]);

  const ownsScan = (intent: ScanIntent) =>
    intent.scope === catalogScope.current && !intent.controller.signal.aborted && sessionActive();
  const { mutate: requestScan, isPending: scanStarting } = useMutation(
    {
      // The shared client asks an offline browser only for reads.
      networkMode: "always",
      gcTime: 0,
      mutationKey: scanKey,
      mutationFn: (intent: ScanIntent) => {
        if (!ownsScan(intent)) throw new DOMException("Scan no longer belongs to this window", "AbortError");
        return scanMusic(intent.controller.signal);
      },
      onSuccess: (started, intent) => {
        if (ownsScan(intent)) onScanStatus(started);
      },
      onError: async (caught, intent) => {
        if (!ownsScan(intent)) return;
        // The scan may run all the same, so the status shown so far is void.
        setStatus(undefined);
        await writeFailed(caught, intent.controller.signal, readScanStatus);
      },
    },
    client,
  );

  const startScan = useCallback(() => {
    const scope = catalogScope.current;
    const previous = scanIntent.current;
    const lifetime = writeSignal();
    // Check the mutation synchronously: the disabled buttons render later.
    // Saving sources advances the scope, so its own scan is never suppressed.
    if (
      !lifetime ||
      (previous?.scope === scope &&
        client.isMutating({
          mutationKey: scanKey,
          exact: true,
          predicate: (write) => write.state.variables === previous,
        }))
    )
      return;
    const controller = new AbortController();
    // Closing the window or an observed sign-out retires the request too.
    lifetime.addEventListener("abort", () => controller.abort(), { once: true });
    const intent = { scope, controller };
    scanIntent.current = intent;
    requestScan(intent);
  }, [client, requestScan, writeSignal]);

  // Only the indexed tracks gate playback and the automatic scan. The
  // other opening reads run in parallel and recover independently.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void readTracks(signal).then(
      (tracks) => {
        if (signal.aborted || !sessionActive()) return;
        sourceBaseline.current = tracks.version;
        currentSourceTarget.current = undefined;
        setSourceRead(undefined);
        setCatalogueView({ library: tracks });
        startScan();
      },
      (caught: unknown) => {
        if (signal.aborted || !sessionActive()) return;
        controller.abort();
        void client.cancelQueries({ queryKey: openingKeys(loadAttempt) });
        setLoadFailure(errorText(caught, "music"));
      },
    );
    return () => controller.abort();
  }, [client, loadAttempt, sessionActive, startScan]);

  const opening = !loadFailure;
  const favoritesRead = useOpeningResource(client, loadAttempt, "favorites", listFavorites, opening, sessionActive);
  const playlistsRead = useOpeningResource(client, loadAttempt, "playlists", listPlaylists, opening, sessionActive);
  // The newest scan result a sources read is known to reflect: a read that
  // starts after a finished scan was seen needs no refresh for that scan.
  const sourcesFreshFor = useRef(0);
  const readSources = useCallback(async (signal: AbortSignal) => {
    const covers = currentSourceTarget.current ?? 0;
    const result = await listSources(signal);
    sourcesFreshFor.current = Math.max(sourcesFreshFor.current, covers);
    return result;
  }, []);
  const sourcesRead = useOpeningResource(client, loadAttempt, "sources", readSources, opening, sessionActive);
  // A read while a play is being recorded could miss that play.
  const playWrites = useRef<Promise<unknown>>(undefined);
  const readRecent = useCallback(async (signal: AbortSignal) => {
    for (;;) {
      const writes = playWrites.current;
      await writes;
      const items = await listRecent(signal);
      if (writes === playWrites.current) return items;
    }
  }, []);
  const recentRead = useOpeningResource(client, loadAttempt, "recent", readRecent, opening, sessionActive);
  const { data: favoriteItems } = favoritesRead;
  const { data: playlistItems, update: setPlaylists } = playlistsRead;
  const { data: sources, update: setSourcesState } = sourcesRead;
  const { data: recentItems, update: setRecent } = recentRead;
  // The opening read seeds the favorites; from then on the member's gestures
  // and the reads after a failed write change them.
  useLayoutEffect(() => {
    if (favoriteItems) loadFavorites(favoriteItems);
  }, [favoriteItems, loadFavorites]);
  const favoritesReady = Boolean(library && favoriteItems);
  const playlistsReady = Boolean(library && playlistItems);
  const playlistsPending = playlistsReady ? undefined : playlistsRead.pending;
  const playlists = playlistItems ?? emptyPlaylists;
  const recent = recentItems ?? emptyRecent;

  const scanning = status?.scan.state === "scanning";
  const shown = useWindowShown(appRef);
  if (!shown && menu) setMenu(undefined);

  const refreshSources = useQuery(
    {
      queryKey: ["music", "sources", userId, sourceRevision, sourceRead],
      enabled: (query) =>
        shown &&
        query.state.status !== "error" &&
        sourceRead !== undefined &&
        sourceRead > sourcesFreshFor.current &&
        sources?.custom === true &&
        sources.items.some((source) => !!source.folderId),
      staleTime: Infinity,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      queryFn: async ({ signal }) => {
        const scope = catalogScope.current;
        const next = await listSources(signal);
        if (
          !signal.aborted &&
          sessionActive() &&
          scope === catalogScope.current &&
          sourceRead === currentSourceTarget.current
        ) {
          sourcesFreshFor.current = Math.max(sourcesFreshFor.current, sourceRead ?? 0);
          setSourcesState(() => next);
        }
        return next;
      },
    },
    client,
  );
  // Without a status nobody knows whether a scan runs: read until there is one.
  const polling = shown && !!library && !scanStarting && (!status || scanning);
  useQuery(
    {
      queryKey: ["music", "status", userId, sourceRevision, polling],
      enabled: polling,
      initialData: null,
      staleTime: Infinity,
      refetchInterval: polling ? statusPoll : false,
      queryFn: async ({ signal }) => {
        if (!sessionActive()) throw new DOMException("Scan status no longer belongs to this window", "AbortError");
        await readScanStatus(signal);
        return null;
      },
    },
    client,
  );
  const rescan = () => {
    if (library && !scanning) startScan();
  };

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
    !sourcePending && !scanning && status && !status.scan.error && outdated
      ? !catalog.isFetching && (catalog.isError || (catalog.data !== undefined && catalog.data < status.version))
        ? "failed"
        : "reading"
      : undefined;
  const retryCatalog = () => void catalog.refetch();

  const rereadRecent = useCallback(
    async (signal: AbortSignal) => {
      const items = await readRecent(signal);
      setRecent(() => items);
    },
    [readRecent, setRecent],
  );
  const onPlayed = useCallback(
    (trackId: string) => {
      const signal = writeSignal();
      if (!signal) return;
      setRecent((current) => [
        {
          trackId,
          playedAt: new Date().toISOString(),
          plays: (current.find((play) => play.trackId === trackId)?.plays ?? 0) + 1,
        },
        ...current.filter((play) => play.trackId !== trackId),
      ]);
      const write = recordPlay(trackId, signal);
      playWrites.current = Promise.allSettled([playWrites.current, write]);
      void write.catch(() => (ended(signal) ? undefined : rereadRecent(signal))).catch(() => undefined);
    },
    [ended, rereadRecent, setRecent, writeSignal],
  );
  const onError = useCallback(
    (track: Track) => {
      toast({
        tone: "error",
        text: track.transcode ? `无法播放“${track.title}”的转码音频` : `无法播放“${track.title}”`,
      });
    },
    [toast],
  );
  const player = usePlayer({
    storageKey: `a-nas.music.${userId}.player`,
    tracks: index.byId,
    ready: Boolean(library),
    admissionBlocked: sourcePending,
    restoreReady: Boolean(
      library &&
        status?.scan.state === "idle" &&
        status.scan.finishedAt &&
        !status.scan.error &&
        !scanStarting &&
        !sourcePending &&
        library.version === status.version,
    ),
    onPlayed,
    onError,
    onStartBlocked: () => toast({ tone: "error", text: "浏览器阻止了播放，请再次点按播放" }),
  });

  // A stage with no current song has ended. A later track must open its own
  // stage; a direct track-to-track advance stays open.
  if (overlay === "lyrics" && !player.current) {
    setLyricsOpener(undefined);
    setOverlay(undefined);
  }

  const open = useCallback((next: Place) => {
    setMenu(undefined);
    setLyricsOpener(undefined);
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

  // Playlists with a write under way: true until it is answered, false during
  // the read after a failure.
  const playlistWrites = useRef(new Map<string, boolean>());
  const changePlaylists = useCallback(
    (change: (lists: Playlist[]) => Playlist[]) => {
      setPlaylists(change);
      // An open menu names rows of the list it was opened on.
      setMenu((open) => (open?.target.playlist ? undefined : open));
    },
    [setPlaylists],
  );
  // Another try at creating a playlist or adding songs could do it twice, so
  // both wait for this read once their answer and the list were lost.
  const [readPlaylistsFirst, setReadPlaylistsFirst] = useState<() => void>();
  const holdAdding = useCallback((retry: () => void) => setReadPlaylistsFirst(() => retry), []);
  const addingHeld = useCallback(() => {
    if (!readPlaylistsFirst) return false;
    toast({ tone: "error", text: playlistsUnread, action: { label: rereadLabel, run: readPlaylistsFirst } });
    return true;
  }, [readPlaylistsFirst, toast]);
  const rereadPlaylists = useCallback(
    async (signal: AbortSignal) => {
      const items = await listPlaylists(signal);
      changePlaylists((lists) =>
        items.map((item) => (playlistWrites.current.get(item.id) && lists.find(({ id }) => id === item.id)) || item),
      );
      setReadPlaylistsFirst(undefined);
    },
    [changePlaylists],
  );
  // savePlaylist sends one change and shows the playlist the NAS answers with,
  // or null once it is deleted. It resolves empty when the change failed.
  const savePlaylist = useCallback(
    async (
      list: Playlist,
      write: (signal: AbortSignal) => Promise<Playlist | null>,
      { shown, hold }: { shown?: Playlist; hold?: (retry: () => void) => void } = {},
    ) => {
      const { id } = list;
      const signal = writeSignal();
      if (!signal) return;
      if (playlistWrites.current.has(id)) {
        toast({ tone: "error", text: "这个歌单正在保存，请稍后再试" });
        return;
      }
      const show = (value: Playlist | null) =>
        changePlaylists((lists) =>
          value ? lists.map((item) => (item.id === id ? value : item)) : lists.filter((item) => item.id !== id),
        );
      playlistWrites.current.set(id, true);
      if (shown) show(shown);
      try {
        const saved = await write(signal);
        if (ended(signal)) return;
        show(saved);
        return saved;
      } catch (caught) {
        playlistWrites.current.set(id, false);
        if (shown) show(list);
        await writeFailed(caught, signal, rereadPlaylists, hold);
      } finally {
        playlistWrites.current.delete(id);
      }
    },
    [changePlaylists, ended, rereadPlaylists, toast, writeFailed, writeSignal],
  );
  const creating = useRef(false);
  const createPlaylistFlow = useCallback(
    async (ids: string[] = []) => {
      const signal = writeSignal();
      if (!signal || addingHeld()) return;
      if (creating.current) {
        toast({ tone: "error", text: "正在创建歌单，请稍后再试" });
        return;
      }
      const name = await prompt({ title: "新建歌单", label: "歌单名称", confirm: "创建", maxLength: 80 });
      if (!name || ended(signal)) return;
      creating.current = true;
      try {
        const list = await createPlaylist(name, ids, signal);
        if (ended(signal)) return;
        setPlaylists((lists) => [...lists.filter((item) => item.id !== list.id), list]);
        toast({
          tone: "done",
          text: ids.length ? `已创建“${list.name}”，加入了 ${ids.length} 首` : `已创建歌单“${list.name}”`,
          action: { label: "查看", run: () => open({ kind: "playlist", id: list.id }) },
        });
      } catch (caught) {
        await writeFailed(caught, signal, rereadPlaylists, holdAdding);
      } finally {
        creating.current = false;
      }
    },
    [addingHeld, ended, holdAdding, open, prompt, rereadPlaylists, setPlaylists, toast, writeFailed, writeSignal],
  );
  const addToPlaylistFlow = useCallback(
    async (playlistId: string | undefined, ids: string[]) => {
      if (!ids.length) return;
      if (!playlistId) return createPlaylistFlow(ids);
      const list = playlists.find((item) => item.id === playlistId);
      if (!list || addingHeld()) return;
      const saved = await savePlaylist(list, (signal) => addToPlaylist(playlistId, ids, signal), { hold: holdAdding });
      if (saved)
        toast({ tone: "done", text: `已加入歌单“${saved.name}”${ids.length > 1 ? `（${ids.length} 首）` : ""}` });
    },
    [addingHeld, createPlaylistFlow, holdAdding, playlists, savePlaylist, toast],
  );
  const orderPlaylist = (list: Playlist, trackIds: string[], shown?: Playlist) =>
    savePlaylist(list, (signal) => updatePlaylist(list.id, { trackIds, updatedAt: list.updatedAt }, signal), { shown });
  const reorderPlaylist = (list: Playlist, trackIds: string[]) => {
    if (!sameOrder(trackIds, list.trackIds)) void orderPlaylist(list, trackIds, { ...list, trackIds });
  };
  const renamePlaylist = async (list: Playlist) => {
    const name = await prompt({
      title: "重命名歌单",
      label: "歌单名称",
      value: list.name,
      confirm: "保存",
      maxLength: 80,
    });
    if (name && name !== list.name) await savePlaylist(list, (signal) => updatePlaylist(list.id, { name }, signal));
  };
  const removePlaylist = async (list: Playlist) => {
    const ok = await confirm({
      title: "删除歌单",
      message: <>删除“{list.name}”后无法恢复。歌单里的歌曲文件不会被删除。</>,
      confirm: "删除",
      danger: true,
    });
    if (!ok || (await savePlaylist(list, (signal) => deletePlaylist(list.id, signal))) !== null) return;
    setHistory((history) => {
      const current = history.at(-1);
      return current?.kind === "playlist" && current.id === list.id ? [{ kind: "songs" }] : history;
    });
    toast({ tone: "done", text: `已删除歌单“${list.name}”` });
  };
  const removeFromPlaylist = async (playlistId: string, positions: number[]) => {
    const list = playlists.find((item) => item.id === playlistId);
    if (!list) return;
    const drop = new Set(positions);
    const saved = await orderPlaylist(
      list,
      list.trackIds.filter((_, position) => !drop.has(position)),
    );
    if (!saved) return;
    toast({
      tone: "done",
      text: `已从“${saved.name}”移除 ${drop.size} 首`,
      action: { label: "撤销", run: () => void orderPlaylist(saved, list.trackIds) },
    });
  };

  const [clearing, setClearing] = useState(false);
  const clearHistory = async () => {
    const signal = writeSignal();
    const ok = await confirm({
      title: "清空播放记录",
      message: "最近播放的列表会被清空，不影响歌曲和收藏。",
      confirm: "清空",
      danger: true,
    });
    if (!ok || !signal || ended(signal)) return;
    setClearing(true);
    try {
      await clearRecent(signal);
      setRecent(() => []);
    } catch (caught) {
      await writeFailed(caught, signal, rereadRecent);
    } finally {
      setClearing(false);
    }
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
    sourceBaseline.current = library?.version;
    currentSourceTarget.current = undefined;
    setSourceRead(undefined);
    setSourceRevision((current) => current + 1);
    setCatalogueView((current) => ({ library: current.library }));
    scanIntent.current?.controller.abort();
    setPreviousSourceVersion(library?.version);
    setStatus(undefined);
    setSourcesState(() => saved);
    setSourcesOpen(false);
    setHistory([{ kind: "songs" }]);
    startScan();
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

  // Typing another eligible word reuses the same in-flight load. A failure
  // leaves text search available; only the retry button starts another load.
  const searching = place.kind === "search";
  const needsPinyin = searching && canMatchPinyin(query);
  useEffect(() => {
    if (!needsPinyin || pinyin) return;
    let live = true;
    loadPinyin().then(
      (match) => {
        if (live) setPinyin({ match });
      },
      () => {
        if (live) setPinyin("failed");
      },
    );
    return () => {
      live = false;
    };
  }, [needsPinyin, pinyin]);
  const matcher = pinyin === "failed" ? undefined : pinyin?.match;
  // Only the search view shows results; elsewhere a kept query costs nothing.
  const searched = searching ? deferredQuery : "";
  const results = useMemo(() => search(index, searched, matcher), [index, searched, matcher]);
  const pinyinStatus =
    needsPinyin && query === deferredQuery && !matcher ? (pinyin === "failed" ? "failed" : "loading") : undefined;
  useEffect(() => {
    const term = query.trim();
    if (!term || !searching) return;
    const timer = window.setTimeout(
      () => setSearches((current) => [term, ...current.filter((item) => item !== term)].slice(0, 8)),
      1500,
    );
    return () => window.clearTimeout(timer);
  }, [query, searching, setSearches]);

  const showMenu = useCallback<Music["showMenu"]>((point, target) => {
    setMenu({ x: point.clientX, y: point.clientY, target, keyboardOrigin: point.keyboardOrigin });
  }, []);
  const music: Music = useMemo(
    () => ({
      index,
      player,
      favorites,
      favoritesReady,
      playlists,
      playlistsPending,
      open,
      markFavorites,
      toggleFavorite,
      addToPlaylist: addToPlaylistFlow,
      showMenu,
    }),
    [
      index,
      player,
      favorites,
      favoritesReady,
      playlists,
      playlistsPending,
      open,
      markFavorites,
      toggleFavorite,
      addToPlaylistFlow,
      showMenu,
    ],
  );

  const focusSearch = () => {
    const tryFocus = (input: HTMLInputElement | null) => {
      if (!input) return false;
      if (input.ownerDocument.activeElement !== input) input.focus();
      return input.ownerDocument.activeElement === input;
    };
    return tryFocus(searchRef.current) || tryFocus(inlineSearchRef.current);
  };
  useLayoutEffect(() => {
    const origin = inlineSearchOrigin.current;
    inlineSearchOrigin.current = null;
    const input = inlineSearchRef.current;
    if (!origin || !input) return;
    const { activeElement, body } = input.ownerDocument;
    if (activeElement === origin || (activeElement === body && !origin.isConnected)) {
      input.focus({ preventScroll: true });
    }
  }, [place.kind]);

  const closeLyrics = (restoreFocus: boolean) => {
    const opener = lyricsOpener;
    setLyricsOpener(undefined);
    if (
      restoreFocus &&
      opener?.isConnected &&
      !opener.disabled &&
      !opener.closest("[hidden], [inert]") &&
      opener.checkVisibility?.({ visibilityProperty: true }) !== false
    ) {
      opener.focus({ preventScroll: true });
    }
    setOverlay(undefined);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (event.defaultPrevented || target.closest("[role=menu]")) return;
    if (shown && overlay === "lyrics" && event.key === "Escape") {
      const focused = event.currentTarget.ownerDocument.activeElement;
      const stage = lyricsStage.current;
      const fromStage = Boolean(stage?.contains(target) && stage.contains(focused));
      const fromOpener = lyricsOpener === target && !lyricsOpener.disabled && focused === target;
      if (event.currentTarget.contains(target) && (fromStage || fromOpener)) {
        event.preventDefault();
        event.stopPropagation();
        closeLyrics(fromStage);
        return;
      }
    }
    const typing = Boolean(target.closest("input, textarea, select, [contenteditable=true]"));
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
      if (event.nativeEvent.isComposing || event.altKey || event.shiftKey || !event.currentTarget.contains(target))
        return;
      if (focusSearch()) {
        event.preventDefault();
      } else if (
        place.kind !== "search" &&
        overlay !== "lyrics" &&
        !loadFailure &&
        library &&
        !sourcePending &&
        (library.items.length > 0 || !catalogRefresh)
      ) {
        const origin = event.currentTarget.ownerDocument.activeElement;
        if (!origin || !event.currentTarget.contains(origin)) return;
        event.preventDefault();
        inlineSearchOrigin.current = origin;
        open({ kind: "search" });
      }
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
  // The view keeps favorites the catalog does not list (#1319); the count does not.
  const favoriteOrder = useMemo(() => [...favorites].reverse(), [favorites]);
  const favoriteIds = useMemo(() => favoriteOrder.filter((id) => index.byId.has(id)), [favoriteOrder, index.byId]);
  const counts = {
    tracks: index.tracks.length,
    albums: index.albums.filter((album) => album.id !== "album:unknown").length,
    artists: index.artists.length,
    genres: index.genres.length,
    favorites: favoriteIds.length,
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
        <p>{catalogRefresh === "failed" ? "可以在音乐库状态中重试读取，不用重新扫描。" : "正在读取更新后的歌曲。"}</p>
      </div>
    );
  } else if (!library.items.length && place.kind !== "playlist" && place.kind !== "search") {
    const progress = status?.scan.total ? `（${status.scan.done} / ${status.scan.total}）` : "";
    content = (
      <LibraryEmpty
        scanState={scanning ? "scanning" : scanStarting || !status ? "waiting" : undefined}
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
        content = (
          <>
            {refreshSources.isError ? (
              <button type="button" onClick={() => void refreshSources.refetch({ cancelRefetch: false })}>
                重试读取音乐来源
              </button>
            ) : null}
            <FoldersView
              folderKey={place.key}
              sourceRoot={place.sourceRoot}
              sources={sources}
              sourceRefresh={refreshSources.isFetching ? "reading" : refreshSources.isError ? "failed" : undefined}
            />
          </>
        );
        break;
      case "recent":
        content = <RecentView recent={recent} onClear={() => void clearHistory()} clearing={clearing} />;
        break;
      case "favorites":
        content = <FavoritesView order={favoriteOrder} />;
        break;
      case "playlist": {
        const list = playlists.find((item) => item.id === place.id);
        content = (
          <PlaylistView
            playlist={list}
            onRename={() => list && void renamePlaylist(list)}
            onDelete={() => list && void removePlaylist(list)}
            onReorder={(positions, to) => list && reorderPlaylist(list, moveRows(list.trackIds, positions, to))}
          />
        );
        break;
      }
      case "search":
        content = (
          <SearchView
            query={deferredQuery}
            input={query}
            inputRef={inlineSearchRef}
            onInput={setQuery}
            results={results}
            history={searches}
            pinyinStatus={pinyinStatus}
            onRetryPinyin={() => setPinyin(undefined)}
            onPick={(term) => {
              setQuery(term);
              focusSearch();
            }}
          />
        );
        break;
    }
  }

  const infoTrack = info ? index.byId.get(info.id) : undefined;
  return (
    <MusicProviders value={music} shown={shown}>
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
          scanStarting={scanStarting}
          catalogRefresh={catalogRefresh}
          onRetryCatalog={retryCatalog}
          counts={counts}
          onPlace={open}
          onQuery={setQuery}
          onCreatePlaylist={(ids) => void createPlaylistFlow(ids)}
          onReadPlaylists={readPlaylistsFirst}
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
        {overlay === "lyrics" && player.current && (
          <NowPlaying userId={userId} queryClient={client} stage={lyricsStage} onClose={closeLyrics} />
        )}
        <PlayerBar
          view={overlay}
          onView={(next, opener) => {
            setLyricsOpener(next === "lyrics" ? opener : undefined);
            setOverlay(next);
          }}
        />
        <TrackMenu
          menu={menu}
          onClose={() => setMenu(undefined)}
          onRemoveFromPlaylist={removeFromPlaylist}
          onInfo={(id, action) => {
            const app = appRef.current;
            if (!app) return;
            const doc = app.ownerDocument;
            const outgoing = doc.activeElement;
            const owned =
              outgoing && (app.contains(outgoing) || (action instanceof Element && action.contains(outgoing)));
            setInfo({
              id,
              origin: menu?.keyboardOrigin,
              focus: (dialog) => {
                const active = doc.activeElement;
                // The menu is portaled; its selected item may disappear before
                // the dialog commits. Outside focus is not part of the handoff.
                if (
                  owned &&
                  (active === outgoing || app.contains(active) || (active === doc.body && !outgoing.isConnected))
                )
                  dialog.focus({ preventScroll: true });
              },
            });
          }}
        />
        {info && infoTrack && (
          <TrackInfo
            track={infoTrack}
            sources={sources}
            origin={info.origin}
            focus={info.focus}
            onClose={() => setInfo(undefined)}
          />
        )}
        {sourcesOpen && sources && (
          <SourcesDialog
            sources={sources}
            onSave={saveSources}
            onObserve={observeSources}
            sessionActive={sessionActive}
            container={appRef}
            onClose={() => setSourcesOpen(false)}
          />
        )}
        {dialog}
        {toasts}
      </div>
    </MusicProviders>
  );
}

function TrackInfo({
  track,
  sources,
  origin,
  focus,
  onClose,
}: {
  track: Track;
  sources?: MusicSources;
  origin?: TrackMenuOrigin;
  focus: (dialog: HTMLDivElement) => void;
  onClose: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // The invoking menu hands focus to this dialog for each selection.
    if (panel.current) focus(panel.current);
  }, [focus]);
  const close = () => {
    const dialog = panel.current;
    if (dialog?.contains(dialog.ownerDocument.activeElement) && origin?.isCurrent()) origin.restoreFocus();
    onClose();
  };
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
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        className={`${feedbackStyles.phDialog} ${styles.muInfo}`}
        role="dialog"
        aria-label="歌曲信息"
        ref={panel}
        tabIndex={-1}
        onKeyDown={(event) => {
          if (
            event.key !== "Escape" ||
            event.defaultPrevented ||
            !event.currentTarget.contains(event.target as Node) ||
            !event.currentTarget.contains(event.currentTarget.ownerDocument.activeElement)
          )
            return;
          event.preventDefault();
          event.stopPropagation();
          close();
        }}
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
          <button type="button" className="primary" onClick={close}>
            完成
          </button>
        </div>
      </div>
    </div>
  );
}
