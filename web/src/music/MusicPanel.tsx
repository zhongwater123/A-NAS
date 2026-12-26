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

import { APIError, watchSession } from "../api/client";
import { errorText } from "../api/errorMessages";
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
import { Sidebar } from "./Sidebar";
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
  type PlaylistCheck,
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
        ? `source:${JSON.stringify([place.sourceRoot.spaceId, place.sourceRoot.folderId, place.sourceRoot.relative ?? []])}`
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

type PlaylistMutation =
  | { kind: "append" | "replace"; trackIds: string[] }
  | { kind: "rename"; name: string }
  | { kind: "delete" };

interface PlaylistEdit {
  kind: PlaylistMutation["kind"];
  state: "pending" | "unknown" | "settled";
  intended?: Playlist | null;
  confirmed?: Playlist | null;
}

function sameOrder(a: string[], b: string[]) {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

// Track IDs are ordered occurrences, not a set: both unavailable tracks
// and repeated appearances matter when deciding whether a write took effect.
function matchesPlaylist(actual: Playlist | null, intended: Playlist | null) {
  if (!actual || !intended) return actual === intended;
  return (
    actual.id === intended.id &&
    actual.createdAt === intended.createdAt &&
    actual.name === intended.name &&
    sameOrder(actual.trackIds, intended.trackIds)
  );
}

function observesPlaylistChange(actual: Playlist | null, expected: Playlist | null, kind: PlaylistMutation["kind"]) {
  if (kind === "delete") return actual === null;
  if (
    !actual ||
    !expected ||
    actual.id !== expected.id ||
    actual.createdAt !== expected.createdAt ||
    !actual.name.trim()
  ) {
    return false;
  }
  if (kind === "rename") return actual.name === expected.name;
  return sameOrder(actual.trackIds, expected.trackIds);
}

function confirmsPlaylistWrite(
  saved: Playlist | null,
  list: Playlist,
  expected: Playlist | null,
  change: PlaylistMutation,
) {
  if (change.kind !== "append") return observesPlaylistChange(saved, expected, change.kind);
  // The append receipt is transactional. It can include earlier server
  // changes, but must show its new ordered suffix, not the old projection.
  return (
    saved !== null &&
    saved.id === list.id &&
    saved.createdAt === list.createdAt &&
    saved.name.trim() !== "" &&
    !sameOrder(saved.trackIds, list.trackIds) &&
    sameOrder(saved.trackIds.slice(-change.trackIds.length), change.trackIds)
  );
}

function projectPlaylist(list: Playlist, change: PlaylistMutation): Playlist | null {
  switch (change.kind) {
    case "append":
      return { ...list, trackIds: [...list.trackIds, ...change.trackIds] };
    case "replace":
      return { ...list, trackIds: change.trackIds };
    case "rename":
      return { ...list, name: change.name };
    case "delete":
      return null;
  }
}

async function writePlaylist(id: string, change: PlaylistMutation, signal: AbortSignal): Promise<Playlist | null> {
  switch (change.kind) {
    case "append":
      return addToPlaylist(id, change.trackIds, signal);
    case "replace":
      return updatePlaylist(id, { trackIds: change.trackIds }, signal);
    case "rename":
      return updatePlaylist(id, { name: change.name }, signal);
    case "delete":
      await deletePlaylist(id, signal);
      return null;
  }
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
  const [scanReceipt, setScanReceipt] = useState<"rejected" | "unknown" | "observed">();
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
  const {
    favorites,
    loadFavorites,
    markFavorites,
    toggleFavorite,
    locked: favoriteLocked,
    saving: favoriteSaving,
    check: favoriteCheck,
    checkFavorites,
  } = useFavoriteIntents(userId, client, toast, writeSignal);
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
      onError: (caught, intent) => {
        if (!ownsScan(intent)) return;
        // StartScan can start or queue the scan before returning its status.
        // An error after sending the request is not proof that it did nothing.
        const rejected = caught instanceof APIError && caught.status === 403 && caught.code === "not_allowed_for_vnas";
        setScanReceipt(rejected ? "rejected" : "unknown");
        toast({ tone: "error", text: rejected ? messageOf(caught) : "未收到扫描确认，可以查看当前扫描状态。" });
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
    setScanReceipt(undefined);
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
  // The newest scan result a sources read is known to reflect: a read that
  // starts after a finished scan was seen needs no refresh for that scan.
  const [sourcesFreshFor, setSourcesFreshFor] = useState(0);
  const readSources = useCallback(async (signal: AbortSignal) => {
    const covers = currentSourceTarget.current ?? 0;
    const result = await listSources(signal);
    setSourcesFreshFor((current) => Math.max(current, covers));
    return result;
  }, []);
  const sourcesRead = useOpeningResource(client, loadAttempt, "sources", readSources, opening, sessionActive);
  const recentRead = useOpeningResource(
    client,
    loadAttempt,
    `recent:${recentRevision}`,
    listRecent,
    opening && !earlyPlays,
    sessionActive,
  );
  const { data: favoriteItems } = favoritesRead;
  const { data: playlistItems, update: setPlaylists } = playlistsRead;
  const { data: sources, update: setSourcesState } = sourcesRead;
  const { data: recentItems, update: setRecent, cancel: cancelRecentRead } = recentRead;
  // The opening read seeds the favorite intents; from then on they own the
  // displayed set, so the read is never written back.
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
  // Transient surfaces belong to the tracks that could be selected in the
  // accepted catalog. A later scan must not revive an old dialog or let a
  // stale menu act on a song that is no longer available.
  const unavailableMenuTarget = useMemo(
    () => menu?.target.ids.some((id) => !index.byId.has(id)) ?? false,
    [menu, index.byId],
  );
  if (info && library && !index.byId.has(info.id)) setInfo(undefined);
  if (menu && (!shown || (library && unavailableMenuTarget))) setMenu(undefined);

  const refreshSources = useQuery(
    {
      queryKey: ["music", "sources", userId, sourceRevision, sourceRead],
      enabled: (query) =>
        shown &&
        query.state.status !== "error" &&
        sourceRead !== undefined &&
        sourceRead > sourcesFreshFor &&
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
          setSourcesFreshFor((current) => Math.max(current, sourceRead ?? 0));
          setSourcesState(() => next);
        }
        return next;
      },
    },
    client,
  );
  const scanUnknown = scanReceipt === "unknown";
  const checkingScan = shown && scanUnknown;
  const polling = shown && scanning && !scanUnknown;
  const scanStatus = useQuery(
    {
      queryKey: ["music", "status", userId, sourceRevision, polling, checkingScan],
      enabled: polling,
      initialData: null,
      staleTime: Infinity,
      refetchInterval: polling ? statusPoll : false,
      queryFn: async ({ signal }) => {
        const scope = catalogScope.current;
        if (!sessionActive()) throw new DOMException("Scan status no longer belongs to this window", "AbortError");
        const next = await getMusicStatus(signal);
        if (!signal.aborted && scope === catalogScope.current && sessionActive()) {
          onScanStatus(next);
          // The GET describes the current scanner, not the lost POST receipt.
          if (checkingScan) setScanReceipt("observed");
        }
        return null;
      },
    },
    client,
  );
  const readScanStatus = () => {
    if (checkingScan && sessionActive()) void scanStatus.refetch({ cancelRefetch: false });
  };
  const rescan = () => {
    if (library && !scanUnknown && !scanning) startScan();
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
    !sourcePending &&
    (!scanReceipt || scanReceipt === "observed") &&
    !scanning &&
    status &&
    !status.scan.error &&
    outdated
      ? !catalog.isFetching && (catalog.isError || (catalog.data !== undefined && catalog.data < status.version))
        ? "failed"
        : "reading"
      : undefined;
  const retryCatalog = () => void catalog.refetch();
  // A completed scan gives the source path and track reads a common minimum
  // catalog version. Each can finish first (or wait for an explicit GET).
  const sourceMetadataPending =
    sourceRead !== undefined &&
    sourceRead > sourcesFreshFor &&
    sources?.custom &&
    sources.items.some((source) => !!source.folderId);
  const sourceMetadataRefresh = sourceMetadataPending ? (refreshSources.isError ? "failed" : "reading") : undefined;
  const sourceCatalogRefresh =
    sourceRead !== undefined && library && library.version < sourceRead
      ? catalog.fetchStatus === "idle" && (catalog.isError || (catalog.data !== undefined && catalog.data < sourceRead))
        ? "failed"
        : "reading"
      : undefined;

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
        // A failed receipt can follow a committed play. Reconcile the owned
        // snapshot rather than replaying the write or retaining a phantom play.
        .catch(() => false)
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
        !scanReceipt &&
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

  // A whole-order PATCH must not cross an unresolved edit of this playlist.
  // The tokens retain at most one intent and confirmation per edited ID in
  // this window. A new edit expires its predecessor's undo immediately.
  // Every write carries the window's write signal, so closing the window or
  // an observed sign-out retires it.
  const playlistEdits = useRef(new Map<string, PlaylistEdit>());
  const [playlistChecks, setPlaylistChecks] = useState<Partial<Record<string, PlaylistCheck>>>({});
  useLayoutEffect(
    () => () => {
      playlistEdits.current.clear();
      void client.cancelQueries({ queryKey: ["music", "playlist-check", userId] });
    },
    [client, userId],
  );
  const markPlaylistCheck = useCallback((id: string, value?: PlaylistCheck) => {
    setPlaylistChecks((current) => {
      if (value) return { ...current, [id]: value };
      const next = { ...current };
      delete next[id];
      return next;
    });
  }, []);
  const replacePlaylist = useCallback(
    (id: string, list: Playlist | null) => {
      setPlaylists((current) =>
        list ? current.map((item) => (item.id === id ? list : item)) : current.filter((item) => item.id !== id),
      );
    },
    [setPlaylists],
  );
  const settlePlaylist = useCallback(
    (id: string, edit: PlaylistEdit, list: Playlist | null) => {
      edit.state = "settled";
      edit.intended = undefined;
      edit.confirmed = list;
      replacePlaylist(id, list);
      setMenu((menu) => (menu?.target.playlist?.id === id ? undefined : menu));
      if (!list) {
        setHistory((history) => {
          const current = history.at(-1);
          return current?.kind === "playlist" && current.id === id ? [{ kind: "songs" }] : history;
        });
      }
    },
    [replacePlaylist],
  );
  const checkPlaylist = async (id: string) => {
    const edit = playlistEdits.current.get(id);
    const key = ["music", "playlist-check", userId, id] as const;
    if (
      edit?.state !== "unknown" ||
      edit.intended === undefined ||
      !sessionActive() ||
      client.isFetching({ queryKey: key, exact: true })
    )
      return;
    const intended = edit.intended;
    const current = () => edit.state === "unknown" && playlistEdits.current.get(id) === edit && sessionActive();
    markPlaylistCheck(id, "checking");
    try {
      // The endpoint lists all playlists, but this GET owns only the target.
      // Another playlist may have finished a newer edit while the GET was out.
      const items = await client.fetchQuery({
        queryKey: key,
        queryFn: ({ signal }) => listPlaylists(signal),
        staleTime: 0,
      });
      if (!current()) return;
      const matches = items.filter((item) => item.id === id);
      const actual = matches[0] ?? null;
      if (matches.length > 1 || !observesPlaylistChange(actual, intended, edit.kind)) {
        markPlaylistCheck(id, "unconfirmed");
        return;
      }
      settlePlaylist(id, edit, actual);
      markPlaylistCheck(id);
      toast({
        tone: "done",
        text: actual ? "已读取歌单当前内容，可以继续编辑" : "当前列表已没有这个歌单",
      });
    } catch {
      if (current()) markPlaylistCheck(id, "failed");
    }
  };
  const editPlaylist = useCallback(
    async (list: Playlist, change: PlaylistMutation, onSaved?: (saved: Playlist, current: () => boolean) => void) => {
      const signal = writeSignal();
      if (!playlistsReady || !signal) return;
      const { id } = list;
      const last = playlistEdits.current.get(id);
      if (last?.state === "pending" || last?.state === "unknown") {
        toast({
          tone: "error",
          text: last.state === "pending" ? "这个歌单正在保存，请稍后再试" : "请先查看歌单当前内容",
        });
        return;
      }
      // The registry is updated before React paints the confirmed row. An
      // already-rendered callback must not replace from the older snapshot.
      if (
        last?.confirmed !== undefined &&
        (!matchesPlaylist(list, last.confirmed) || list.updatedAt !== last.confirmed?.updatedAt)
      ) {
        toast({ tone: "error", text: "歌单已更新，请重新选择后操作" });
        return;
      }
      const expected = projectPlaylist(list, change);
      if (expected && matchesPlaylist(list, expected)) return;
      const edit: PlaylistEdit = { kind: change.kind, state: "pending", intended: expected };
      playlistEdits.current.set(id, edit);
      const current = () => playlistEdits.current.get(id) === edit && writeSignal() === signal;
      const optimistic = change.kind === "replace";
      if (optimistic) replacePlaylist(id, expected);
      try {
        const saved = await writePlaylist(id, change, signal);
        if (!current()) return;
        if (!confirmsPlaylistWrite(saved, list, expected, change)) throw new APIError(200, "malformed_response");
        settlePlaylist(id, edit, saved);
        if (saved) onSaved?.(saved, current);
        else toast({ tone: "done", text: `已删除歌单“${list.name}”` });
      } catch (caught) {
        if (!current()) return;
        if (optimistic) replacePlaylist(id, list);
        const rejected =
          caught instanceof APIError &&
          ((change.kind !== "delete" && caught.status === 422 && caught.code === "validation_failed") ||
            (caught.status === 404 && caught.code === "not_found") ||
            (caught.status === 403 && caught.code === "not_allowed_for_vnas"));
        if (rejected) {
          edit.state = "settled";
          edit.intended = undefined;
          edit.confirmed = list;
          toast({ tone: "error", text: messageOf(caught) });
        } else {
          edit.state = "unknown";
          markPlaylistCheck(id, "unknown");
          toast({
            tone: "error",
            text: "歌单修改未确认，请查看当前内容",
            action: {
              label: "查看歌单",
              run: () => {
                if (current()) open({ kind: "playlist", id });
              },
            },
          });
        }
      } finally {
        if (current()) setMenu((open) => (open?.target.playlist?.id === id ? undefined : open));
      }
    },
    [markPlaylistCheck, open, playlistsReady, replacePlaylist, settlePlaylist, toast, writeSignal],
  );
  const createIntent = useRef<{ phase: "creating" | "unknown" | "reading"; signal: AbortSignal } | undefined>(
    undefined,
  );
  const [createRecovery, setCreateRecovery] = useState<"unknown" | "reading">();
  const createPlaylistFlow = useCallback(
    async (ids: string[] = []) => {
      const signal = writeSignal();
      if (!playlistsReady || !signal) return;
      if (createIntent.current) {
        toast({
          tone: "error",
          text: createIntent.current.phase === "creating" ? "正在创建歌单，请稍后再试" : "请先核对歌单",
        });
        return;
      }
      const intent = { phase: "creating" as const, signal };
      createIntent.current = intent;
      const current = () => createIntent.current === intent && writeSignal() === signal;
      try {
        const name = await prompt({ title: "新建歌单", label: "歌单名称", confirm: "创建", maxLength: 80 });
        if (!name || !current()) return;
        const list = await createPlaylist(name, ids, signal);
        if (!current()) return;
        if (
          list.name !== name.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "") ||
          !sameOrder(list.trackIds, ids) ||
          playlists.some((item) => item.id === list.id) ||
          playlistEdits.current.has(list.id)
        ) {
          throw new APIError(201, "malformed_response");
        }
        setPlaylists((old) =>
          old.some((item) => item.id === list.id) || playlistEdits.current.has(list.id) ? old : [...old, list],
        );
        toast({
          tone: "done",
          text: ids.length ? `已创建“${list.name}”，加入了 ${ids.length} 首` : `已创建歌单“${list.name}”`,
          action: { label: "查看", run: () => open({ kind: "playlist", id: list.id }) },
        });
      } catch (caught) {
        if (!current()) return;
        if (caught instanceof APIError && caught.status === 422 && caught.code === "validation_failed") {
          toast({ tone: "error", text: messageOf(caught) });
          return;
        }
        createIntent.current = { ...intent, phase: "unknown" };
        setCreateRecovery("unknown");
        toast({ tone: "error", text: "歌单创建结果未确认，请先核对歌单。" });
      } finally {
        if (createIntent.current === intent) createIntent.current = undefined;
      }
    },
    [open, playlists, playlistsReady, prompt, setPlaylists, toast, writeSignal],
  );
  const checkCreatedPlaylist = async () => {
    const intent = createIntent.current;
    if (intent?.phase !== "unknown" || writeSignal() !== intent.signal) return;
    intent.phase = "reading";
    setCreateRecovery("reading");
    const current = () => createIntent.current === intent && writeSignal() === intent.signal;
    try {
      const items = await listPlaylists(intent.signal);
      if (!current()) return;
      if (new Set(items.map((item) => item.id)).size !== items.length) throw new APIError(200, "malformed_response");
      setPlaylists((old) => {
        const known = new Set(old.map((item) => item.id));
        return [...old, ...items.filter((item) => !known.has(item.id) && !playlistEdits.current.has(item.id))];
      });
      createIntent.current = undefined;
      setCreateRecovery(undefined);
      toast({ tone: "done", text: "已核对当前歌单，无法确认上次创建结果。" });
    } catch {
      if (!current()) return;
      intent.phase = "unknown";
      setCreateRecovery("unknown");
      toast({ tone: "error", text: "未能读取歌单，请重试核对。" });
    }
  };
  const addToPlaylistFlow = useCallback(
    (playlistId: string | undefined, ids: string[]) => {
      if (!ids.length || !playlistsReady || !writeSignal()) return;
      if (!playlistId) {
        void createPlaylistFlow(ids);
        return;
      }
      const list = playlists.find((item) => item.id === playlistId);
      if (!list) return;
      void editPlaylist(list, { kind: "append", trackIds: ids }, (saved) => {
        toast({ tone: "done", text: `已加入歌单“${saved.name}”${ids.length > 1 ? `（${ids.length} 首）` : ""}` });
      });
    },
    [createPlaylistFlow, editPlaylist, playlists, playlistsReady, toast, writeSignal],
  );
  const changePlaylist = (
    list: Playlist,
    trackIds: string[],
    onSaved?: (saved: Playlist, current: () => boolean) => void,
  ) => {
    void editPlaylist(list, { kind: "replace", trackIds }, onSaved);
  };
  const renamePlaylist = async (list: Playlist) => {
    if (!playlistsReady || !writeSignal()) return;
    const name = (
      await prompt({
        title: "重命名歌单",
        label: "歌单名称",
        value: list.name,
        confirm: "保存",
        maxLength: 80,
      })
    )?.trim();
    if (!name || name === list.name) return;
    await editPlaylist(list, { kind: "rename", name });
  };
  const removePlaylist = async (list: Playlist) => {
    if (!playlistsReady || !writeSignal()) return;
    const ok = await confirm({
      title: "删除歌单",
      message: <>删除“{list.name}”后无法恢复。歌单里的歌曲文件不会被删除。</>,
      confirm: "删除",
      danger: true,
    });
    if (!ok) return;
    await editPlaylist(list, { kind: "delete" });
  };
  const removeFromPlaylist = (playlistId: string, positions: number[]) => {
    const list = playlists.find((item) => item.id === playlistId);
    if (!list) return;
    const drop = new Set(positions);
    changePlaylist(
      list,
      list.trackIds.filter((_, position) => !drop.has(position)),
      (saved, current) => {
        toast({
          tone: "done",
          text: `已从“${saved.name}”移除 ${drop.size} 首`,
          action: {
            label: "撤销",
            run: () => {
              if (!current()) {
                toast({ tone: "error", text: "歌单已有其他操作，无法撤销这次移除" });
                return;
              }
              changePlaylist(saved, list.trackIds);
            },
          },
        });
      },
    );
  };

  const clearHistory = async () => {
    const catalogAtOpen = catalogScope.current;
    const signalAtOpen = recentItems && writeSignal();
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
    if (!ok || !ownsRead() || catalogAtOpen !== catalogScope.current) return;
    if (busy()) return;

    recentRecovery.current = clear;
    setRecentProgress({ intent: clear, failed: false });
    let confirmed: boolean;
    try {
      confirmed = await clearRecent(signalAtOpen);
    } catch (caught) {
      // The clear may have completed before its transport response was lost.
      const lost = caught instanceof APIError && caught.status === 0 && caught.code === "network_error";
      if (ownsRead() && recentRecovery.current === clear)
        toast({ tone: "error", text: lost ? "未收到清空确认，正在读取最新播放记录。" : messageOf(caught) });
      if (recentRecovery.current === clear) {
        if (ownsRead() && (lost || clear.playNeedsRead)) {
          if (lost) clear.clearResult = false;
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
      favoriteLocked,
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
      favoriteLocked,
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
        scanState={scanStarting ? "starting" : scanUnknown ? "unknown" : scanning ? "scanning" : undefined}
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
            {sourceMetadataRefresh === "failed" ? (
              <button type="button" onClick={() => void refreshSources.refetch({ cancelRefetch: false })}>
                重试读取音乐来源
              </button>
            ) : null}
            {sourceCatalogRefresh === "failed" && catalogRefresh !== "failed" && (!place.key || place.sourceRoot) ? (
              <button type="button" onClick={retryCatalog}>
                重试读取歌曲
              </button>
            ) : null}
            <FoldersView
              folderKey={place.key}
              sourceRoot={place.sourceRoot}
              sources={sources}
              sourceRefresh={sourceMetadataRefresh}
              catalogRefresh={sourceCatalogRefresh}
            />
          </>
        );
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
        content = <FavoritesView order={favoriteOrder} />;
        break;
      case "playlist": {
        const list = playlists.find((item) => item.id === place.id);
        content = (
          <PlaylistView
            playlist={list}
            check={playlistChecks[place.id]}
            onCheck={() => void checkPlaylist(place.id)}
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
          scanRequest={
            scanStarting
              ? "starting"
              : scanUnknown
                ? scanStatus.isFetching
                  ? "checking"
                  : scanStatus.isError
                    ? "check-failed"
                    : "unknown"
                : scanReceipt
          }
          catalogRefresh={catalogRefresh}
          onRetryCatalog={retryCatalog}
          onReadScanStatus={readScanStatus}
          counts={counts}
          onPlace={open}
          onQuery={setQuery}
          onCreatePlaylist={(ids) => void createPlaylistFlow(ids)}
          createRecovery={createRecovery}
          canCreatePlaylist={playlistsReady && !createRecovery}
          onCheckCreate={() => void checkCreatedPlaylist()}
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
          {favoriteSaving && (
            <div className={styles.muFavoriteStatus}>
              <p role="status">正在保存收藏，关闭窗口会停止尚未发送的修改。</p>
            </div>
          )}
          {favoriteLocked.size > 0 && (
            <div className={styles.muFavoriteStatus}>
              <p role="status">
                {favoriteCheck === "observed"
                  ? "已读取当前收藏状态，未确认的歌曲在本窗口仍不能修改。"
                  : favoriteCheck === "failed"
                    ? "暂未读到收藏状态，未确认的歌曲在本窗口仍不能修改。"
                    : `${favoriteLocked.size} 首歌曲的收藏修改未确认，在本窗口不能再修改这些歌曲的收藏。`}
              </p>
              <button
                type="button"
                className={styles.muSecondary}
                disabled={favoriteCheck === "reading"}
                onClick={() => void checkFavorites()}
              >
                {favoriteCheck === "reading" ? "正在读取收藏状态…" : "查看收藏状态"}
              </button>
            </div>
          )}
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
          shown={shown}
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
