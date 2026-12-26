import { QueryClient, queryOptions, skipToken, useQueries, useQuery } from "@tanstack/react-query";
import { CalendarClock, Camera, FileSearch, HardDriveUpload, LayoutDashboard, PanelLeft } from "lucide-react";
import {
  createContext,
  FormEvent,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { currentSessionEpoch, watchSession } from "../api/client";
import { readInTime } from "../api/readInTime";
import type { FileEntry, Space, Volume } from "../api.generated";
import { BackupCenterIcon } from "../desktop/AppIconArtwork";
import { useWindowActive } from "../desktop/windowActivation";
import { listSpaces } from "../files/api";
import { onRestored } from "../files/changes";
import type { FileLocationIntent } from "../files/model";
import { spaceLabel } from "../lib/spaces";
import { listVolumes } from "../settings/api";
import { useLocalQueryClient } from "../ui/useLocalQueryClient";
import { appWindowShown, useWindowShown } from "../ui/useWindowShown";
import { Dialog, Notice, Spinner, type Toast, useToasts } from "../ui/workspace";
import workspaceStyles from "../ui/workspace.module.css";
import {
  createSnapshot,
  getSchedule,
  isVolumeOffline,
  listSnapshots,
  messageOf,
  refused,
  type Snapshot,
  type SnapshotSchedule,
  statedReason,
} from "./api";
import styles from "./backup.module.css";
import { ExternalPage } from "./ExternalPage";
import { FindPage } from "./FindPage";
import { defaultSnapshotName, spaceAudience } from "./format";
import { OverviewPage } from "./OverviewPage";
import { SpaceIcon } from "./parts";
import {
  type Crumb,
  type RestoreAttempt,
  RestoreDialog,
  type RestoreRequest,
  restoreReviewText,
} from "./RestoreDialog";
import { SchedulesPage } from "./SchedulesPage";
import { SnapshotsPage } from "./SnapshotsPage";
import { useScheduleOperations } from "./useScheduleOperations";
import { useSnapshotManagement } from "./useSnapshotManagement";

export type Page = "overview" | "snapshots" | "find" | "schedules" | "external";

export interface SpaceData {
  snapshots?: Snapshot[];
  schedule?: SnapshotSchedule;
  // Why the snapshots could not be listed; offline is the data volume.
  error?: string;
  offline?: boolean;
  snapshotsTimedOut?: boolean;
  scheduleError?: string;
}

// Cached snapshots and schedules remain useful to their own views, but a
// failed read is not evidence that the space is currently protected.
export function protectionReadState(data?: SpaceData): "reading" | "unconfirmed" | "offline" | "ready" {
  if (data?.offline) return "offline";
  if (data?.error || data?.scheduleError) return "unconfirmed";
  return data?.snapshots && data.schedule ? "ready" : "reading";
}

// Each resource is stored by Query. The separate pair query is the only
// poll driver and is the only source for the Overview's completed read.
const spaceKey = (user: string, space: string) => ["backup", user, space] as const;
const snapshotsKey = (user: string, space: string) => [...spaceKey(user, space), "snapshots"] as const;
const scheduleKey = (user: string, space: string) => [...spaceKey(user, space), "schedule"] as const;
const pairKey = (user: string, space: string) => [...spaceKey(user, space), "pair"] as const;
const pollKey = (user: string, space: string) => [...spaceKey(user, space), "poll"] as const;
type DetailState = SpaceData & { round: number };
// Round 0 has only one half so far. The other two are the rounds of a later
// read or save of one half, which an older pair keeps.
type PairState = DetailState & { snapshotsReadAt?: number; scheduleSavedAt?: number };

function snapshotRead(snapshots: Snapshot[]): SpaceData {
  return { snapshots, error: undefined, offline: false, snapshotsTimedOut: false };
}

// A failed snapshot read keeps the rows already shown.
function snapshotFailure(error: unknown): SpaceData {
  return { error: spaceReadError(error), offline: isVolumeOffline(error), snapshotsTimedOut: readTimedOut(error) };
}

function scheduleRead(schedule: SnapshotSchedule): SpaceData {
  return { schedule, scheduleError: undefined };
}

interface Backup {
  userId: string;
  queryClient: QueryClient;
  isAdmin: boolean;
  spaces: Space[];
  // The overview and protection summary use complete pairs, not details that
  // happen to settle first. The two detail pages read the latest of their own.
  data: Record<string, SpaceData>;
  detailData: Record<string, SpaceData>;
  spaceId: string;
  setSpaceId: (id: string) => void;
  // focus is a snapshot the snapshots page should open; it calls
  // consumeFocus once it has, so later refreshes keep the person's choice.
  focus?: string;
  consumeFocus: () => void;
  // A finished restore invalidates live comparisons in its destination space.
  restoredBySpace: ReadonlyMap<string, number>;
  navigate: (page: Page, options?: { spaceId?: string; focus?: string }) => void;
  refresh: (spaceId?: string) => Promise<void>;
  snapshotManagement: ReturnType<typeof useSnapshotManagement>;
  scheduleOperations: ReturnType<typeof useScheduleOperations>;
  canManage: (space: Space) => boolean;
  createSnapshot: (space: Space) => void;
  restore: (request: RestoreRequest) => void;
  toast: (text: string, tone?: Toast["tone"], action?: Toast["action"]) => void;
  // showInFiles opens the file manager at a folder of a space.
  showInFiles?: (space: Space, folders: Crumb[], receiptTarget?: true) => void;
  openTrash?: () => void;
  // volume is the data volume, whose layout decides what a failed disk
  // takes; undefined until read or when the read failed.
  volume?: Volume | null;
  // openStorage opens the storage settings, for an administrator.
  openStorage?: () => void;
}

const BackupContext = createContext<Backup | null>(null);

export function useBackup(): Backup {
  const value = useContext(BackupContext);
  if (!value) throw new Error("useBackup outside the backup center");
  return value;
}

export function SpaceReadRetry({ space }: { space: Space }) {
  const { refresh } = useBackup();
  const [retrying, setRetrying] = useState(false);
  const retry = async () => {
    setRetrying(true);
    try {
      await refresh(space.id);
    } finally {
      setRetrying(false);
    }
  };
  return (
    <button
      type="button"
      className={workspaceStyles.bkSecondary}
      aria-label={`重试读取${spaceLabel(space)}的保护状态`}
      disabled={retrying}
      onClick={() => void retry()}
    >
      {retrying ? "正在重试…" : "重试"}
    </button>
  );
}

const refreshEvery = 60_000;
const spaceReadLimit = 30_000;
const narrowWidth = 720;

const restoreReader = (userId: string) => ({
  userId,
  sameSession: watchSession(),
  pending: new Set<string>(),
  revisions: new Map<string, number>(),
});

function readTimedOut(error: unknown) {
  return error instanceof DOMException && error.name === "TimeoutError";
}

function spaceReadError(error: unknown) {
  return readTimedOut(error) ? "读取超时。" : messageOf(error);
}

interface SnapshotCreateVisit {
  key: number;
  userId: string;
  space: Space;
}

interface RestoreJob {
  key: number;
  request: RestoreRequest;
  background: boolean;
  review?: RestoreAttempt;
}

// Finding a lost file is why most people open the backup center, so it
// comes right after the overview.
const navigation: { page: Page; label: string; icon: ReactNode }[] = [
  { page: "overview", label: "概览", icon: <LayoutDashboard /> },
  { page: "find", label: "找回文件", icon: <FileSearch /> },
  { page: "snapshots", label: "快照", icon: <Camera /> },
  { page: "schedules", label: "定时快照", icon: <CalendarClock /> },
];

// BackupCenter is the 备份中心 window: snapshots of each space, their
// schedules, finding and restoring files, and where backups to other disks
// will live. The server decides every permission.
export function BackupCenter({
  userId,
  isAdmin,
  onShowInFiles,
  onOpenTrash,
  onOpenStorage,
}: {
  userId: string;
  isAdmin: boolean;
  onShowInFiles?: (location: FileLocationIntent) => void;
  onOpenTrash?: () => void;
  onOpenStorage?: () => void;
}) {
  const [page, setPage] = useState<Page>("overview");
  const [spaces, setSpaces] = useState<Space[]>();
  const [spaceAttempt, setSpaceAttempt] = useState(0);
  const [failure, setFailure] = useState("");
  const [spaceId, setSpaceId] = useState("");
  const [focus, setFocus] = useState<string>();
  const [createVisit, setCreateVisit] = useState<SnapshotCreateVisit>();
  const [unconfirmedCreates, setUnconfirmedCreates] = useState<Record<string, string | undefined>>({});
  const createKey = useRef(0);
  const creating = createVisit?.userId === userId ? createVisit : undefined;
  const createScope = creating ? JSON.stringify([userId, creating.space.id]) : "";
  const openCreate = useCallback(
    (space: Space) => {
      const next = { key: ++createKey.current, userId, space };
      // Tab can reach the underlying page. Never retire a same-user dialog
      // (or its unresolved submission) just by activating another opener.
      setCreateVisit((current) => (current?.userId === userId ? current : next));
    },
    [userId],
  );
  const [restores, setRestores] = useState<RestoreJob[]>([]);
  const [restoreReads, setRestoreReads] = useState(() => restoreReader(userId));
  const restoredBySpace = restoreReads.revisions;
  const [width, setWidth] = useState(1000);
  const [drawer, setDrawer] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const shown = useWindowShown(root);
  const active = useWindowActive();
  const client = useLocalQueryClient();
  const readRound = useRef(0);
  const restoreKey = useRef(0);
  const { toast, element: toasts } = useToasts();
  const narrow = width < narrowWidth;

  useEffect(() => {
    const element = root.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Viewing another member's space is for browsing files, not for managing
  // its snapshots, so the backup center shows only the user's own spaces.
  useEffect(() => {
    const controller = new AbortController();
    listSpaces(controller.signal)
      .then((items) => {
        if (controller.signal.aborted) return;
        const own = items
          .filter((space) => !space.viewing)
          .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "private" ? -1 : 1));
        setSpaces(own);
        setSpaceId((current) => current || own[0]?.id || "");
      })
      .catch((caught) => {
        if (!controller.signal.aborted) setFailure(messageOf(caught));
      });
    return () => controller.abort();
  }, [spaceAttempt]);

  const visible = useCallback(() => !!root.current && appWindowShown(root.current), []);
  // The recycle bin, history and this window announce the same confirmed
  // restore once. Keep the affected spaces while another window is active.
  // Apply their revisions before rendering returning Find readers, so no
  // old-revision GET starts when a minimized comparison is shown again.
  if (restoreReads.userId !== userId) {
    setRestoreReads(restoreReader(userId));
  } else if (active && shown && restoreReads.pending.size) {
    const revisions = new Map(restoreReads.revisions);
    if (restoreReads.sameSession())
      for (const id of restoreReads.pending) {
        if (spaces?.some((space) => space.id === id)) revisions.set(id, (revisions.get(id) ?? 0) + 1);
      }
    setRestoreReads({ ...restoreReads, pending: new Set(), revisions });
  }
  const restoredElsewhere = useEffectEvent((spaceId: string) => {
    if (!spaces?.some((space) => space.id === spaceId)) return;
    setRestoreReads((current) =>
      current.userId !== userId || !current.sameSession() || current.pending.has(spaceId)
        ? current
        : { ...current, pending: new Set(current.pending).add(spaceId) },
    );
  });
  useLayoutEffect(() => {
    const sameSession = watchSession();
    return onRestored((id) => {
      if (sameSession()) restoredElsewhere(id);
    });
  }, [userId]);
  const patchPair = useCallback(
    (id: string, patch: Partial<PairState>) => {
      client.setQueryData<PairState>(pairKey(userId, id), (known) => ({ round: 0, ...known, ...patch }));
    },
    [client, userId],
  );

  // A receipt check reads only the strict snapshot list of one space, without
  // waiting for the schedule. The Overview takes the new list into the pair it
  // already has; alone, the list does not complete a first pair.
  const readManagedSnapshot = useCallback(
    async (id: string) => {
      if (!shown || !visible()) return;
      const signedIn = watchSession();
      const round = ++readRound.current;
      const key = snapshotsKey(userId, id);
      const owns = () => signedIn() && visible() && (client.getQueryData<DetailState>(key)?.round ?? 0) <= round;
      try {
        const snapshots = await client.fetchQuery({
          queryKey: [...key, round],
          queryFn: ({ signal }) => readInTime((child) => listSnapshots(id, child, true), signal, spaceReadLimit),
        });
        if (!owns()) return;
        const patch = snapshotRead(snapshots);
        client.setQueryData<DetailState>(key, (known) => ({ ...known, ...patch, round }));
        patchPair(id, { ...patch, snapshotsReadAt: round });
        return snapshots;
      } catch (error) {
        if (owns()) {
          client.setQueryData<DetailState>(key, (known) => ({ ...known, ...snapshotFailure(error), round }));
        }
      }
    },
    [client, patchPair, shown, userId, visible],
  );
  const snapshotManagement = useSnapshotManagement(userId, readManagedSnapshot, toast);
  const settleSnapshots = snapshotManagement.settle;

  const loadPair = useCallback(
    async (id: string, round: number, signal: AbortSignal): Promise<SpaceData> => {
      const signedIn = watchSession();
      const owns = () => !signal.aborted && signedIn() && visible();
      if (!owns()) return {};
      const snapshotReadKey = snapshotsKey(userId, id);
      const scheduleReadKey = scheduleKey(userId, id);
      const publish = (
        key: typeof snapshotReadKey | typeof scheduleReadKey,
        patch: SpaceData,
        accepted?: () => void,
      ) => {
        if (owns() && (client.getQueryData<DetailState>(key)?.round ?? 0) <= round) {
          client.setQueryData<DetailState>(key, (known) => ({ ...known, ...patch, round }));
          accepted?.();
        }
        return patch;
      };
      // Explicit refreshes may overlap a poll or one another. Give each
      // attempt its own short-lived keys, and let Query own the actual reads.
      // A useful earlier return can be shown until a later round settles.
      const snapshotsAttempt = [...snapshotReadKey, round];
      const scheduleAttempt = [...scheduleReadKey, round];
      const cancel = () => {
        void client.cancelQueries({ queryKey: snapshotsAttempt, exact: true });
        void client.cancelQueries({ queryKey: scheduleAttempt, exact: true });
      };
      signal.addEventListener("abort", cancel, { once: true });
      try {
        const [snapshots, schedule] = await Promise.all([
          client
            .fetchQuery({
              queryKey: snapshotsAttempt,
              queryFn: ({ signal: detail }) => readInTime((child) => listSnapshots(id, child), detail, spaceReadLimit),
            })
            .then(
              // A superseded list must not settle an operation on a snapshot
              // that the newer visible list still contains.
              (items) => publish(snapshotReadKey, snapshotRead(items), () => settleSnapshots(id, items)),
              (error: unknown) => publish(snapshotReadKey, snapshotFailure(error)),
            ),
          client
            .fetchQuery({
              queryKey: scheduleAttempt,
              queryFn: ({ signal: detail }) => readInTime((child) => getSchedule(id, child), detail, spaceReadLimit),
            })
            .then(
              (plan) => publish(scheduleReadKey, scheduleRead(plan)),
              (error: unknown) => publish(scheduleReadKey, { scheduleError: spaceReadError(error) }),
            ),
        ]);
        if (!owns()) return {};
        const paired = client.setQueryData<PairState>(pairKey(userId, id), (known) => {
          if (known && known.round > round) return known;
          return {
            ...known,
            ...((known?.snapshotsReadAt ?? 0) > round ? {} : snapshots),
            ...((known?.scheduleSavedAt ?? 0) > round ? {} : schedule),
            round,
          };
        });
        return paired ?? {};
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    },
    [client, settleSnapshots, userId, visible],
  );

  useQueries(
    {
      queries: (spaces ?? []).map(({ id }) => ({
        queryKey: pollKey(userId, id),
        queryFn: ({ signal }: { signal: AbortSignal }) => loadPair(id, ++readRound.current, signal),
        enabled: shown,
        staleTime: refreshEvery,
        refetchInterval: refreshEvery,
        // It only drives the reads; the queries below render what they store.
        notifyOnChangeProps: [],
      })),
    },
    client,
  );
  const pairs = useQueries(
    {
      queries: (spaces ?? []).map(({ id }) =>
        queryOptions<PairState>({ queryKey: pairKey(userId, id), queryFn: skipToken }),
      ),
    },
    client,
  );
  const snapshots = useQueries(
    {
      queries: (spaces ?? []).map(({ id }) =>
        queryOptions<DetailState>({ queryKey: snapshotsKey(userId, id), queryFn: skipToken }),
      ),
    },
    client,
  );
  const schedules = useQueries(
    {
      queries: (spaces ?? []).map(({ id }) =>
        queryOptions<DetailState>({ queryKey: scheduleKey(userId, id), queryFn: skipToken }),
      ),
    },
    client,
  );

  useEffect(() => {
    if (!shown) return;
    return () => {
      const queryKey = ["backup", userId];
      // The open snapshot folder reads once and stays mounted, so nothing would
      // start its read again.
      void client.cancelQueries({ queryKey, predicate: ({ queryKey: key }) => key[3] !== "snapshot-folder" });
      // Reopen with a fresh pair even if the earlier cached result is recent.
      void client.invalidateQueries({
        queryKey,
        predicate: ({ queryKey: key }) => key[3] === "poll",
        refetchType: "none",
      });
    };
  }, [client, shown, userId]);

  const data = Object.fromEntries(
    (spaces ?? []).flatMap((space, index) => {
      const pair = pairs[index].data;
      return pair?.round ? [[space.id, pair]] : [];
    }),
  );
  const detailData = Object.fromEntries(
    (spaces ?? []).map((space, index) => [space.id, { ...snapshots[index].data, ...schedules[index].data }]),
  );

  const refresh = useCallback(
    async (id?: string) => {
      if (!shown || !visible()) return;
      const targets = id ? [id] : (spaces ?? []).map((space) => space.id);
      await Promise.allSettled(
        targets.map((target) => {
          const round = ++readRound.current;
          return client.fetchQuery({
            queryKey: [...spaceKey(userId, target), "refresh", round],
            queryFn: ({ signal }) => loadPair(target, round, signal),
          });
        }),
      );
    },
    [client, loadPair, shown, spaces, userId, visible],
  );

  // A volume that could not be read again is not known to be whole any
  // more: the last answer is not shown as the current one.
  const volumeQuery = useQuery(
    {
      queryKey: ["backup", userId, "volume"],
      queryFn: async ({ signal }) => {
        const volumes = await readInTime(listVolumes, signal, spaceReadLimit);
        return volumes.find((item) => item.id === "volume:data") ?? volumes[0] ?? null;
      },
      enabled: shown,
      staleTime: refreshEvery,
      refetchInterval: refreshEvery,
      retry: false,
    },
    client,
  );
  const volume = volumeQuery.isError ? undefined : volumeQuery.data;

  const navigate = useCallback((next: Page, options?: { spaceId?: string; focus?: string }) => {
    if (options?.spaceId) setSpaceId(options.spaceId);
    setFocus(options?.focus);
    setPage(next);
    setDrawer(false);
  }, []);

  const consumeFocus = useCallback(() => setFocus(undefined), []);
  const canManage = useCallback(
    (space: Space) =>
      data[space.id]?.schedule?.canManage ?? (space.kind === "shared" ? isAdmin : space.ownerUserId === userId),
    [data, isAdmin, userId],
  );
  // A confirmed save or an explicit check carries a schedule newer than any
  // pair read that started before it; such reads keep it (loadPair).
  const publishSchedule = useCallback(
    (schedule: SnapshotSchedule, round: number) => {
      const patch = scheduleRead(schedule);
      client.setQueryData<DetailState>(scheduleKey(userId, schedule.spaceId), { ...patch, round });
      patchPair(schedule.spaceId, { ...patch, scheduleSavedAt: round });
    },
    [client, patchPair, userId],
  );
  const setSchedule = useCallback(
    (schedule: SnapshotSchedule) => publishSchedule(schedule, ++readRound.current),
    [publishSchedule],
  );
  // checkSchedule reads one space's schedule after a save whose result is
  // unknown. It answers true only when this read is the newest the editor
  // has: a later read or a confirmed save makes it stale.
  const checkSchedule = useCallback(
    async (id: string) => {
      if (!shown || !visible()) return false;
      const signedIn = watchSession();
      const epoch = currentSessionEpoch();
      const round = ++readRound.current;
      const schedule = await client.fetchQuery({
        queryKey: [...scheduleKey(userId, id), round],
        queryFn: ({ signal }) => readInTime((child) => getSchedule(id, child), signal, spaceReadLimit),
      });
      if (!signedIn() || currentSessionEpoch() !== epoch || !visible()) return false;
      const known = client.getQueryData<DetailState>(scheduleKey(userId, id));
      if (known && known.round > round) return false;
      publishSchedule(schedule, round);
      return true;
    },
    [client, publishSchedule, shown, userId, visible],
  );
  const scheduleOperations = useScheduleOperations(userId, setSchedule, checkSchedule, toast);
  const restore = useCallback((request: RestoreRequest) => {
    setRestores((current) => [...current, { key: ++restoreKey.current, request, background: false }]);
  }, []);
  const finishRestore = (key: number) => setRestores((current) => current.filter((job) => job.key !== key));
  const showInFiles = useMemo(
    () =>
      onShowInFiles &&
      ((space: Space, folders: Crumb[], receiptTarget?: true) =>
        onShowInFiles({
          spaceId: space.id,
          spaceKind: space.kind,
          folders,
          ...(receiptTarget ? { receiptTarget } : {}),
        })),
    [onShowInFiles],
  );

  const context = useMemo<Backup>(
    () => ({
      userId,
      queryClient: client,
      isAdmin,
      spaces: spaces ?? [],
      data,
      detailData,
      spaceId,
      setSpaceId,
      focus,
      consumeFocus,
      restoredBySpace,
      navigate,
      refresh,
      snapshotManagement,
      scheduleOperations,
      canManage,
      createSnapshot: openCreate,
      restore,
      toast,
      showInFiles,
      openTrash: onOpenTrash,
      volume,
      openStorage: onOpenStorage,
    }),
    [
      userId,
      client,
      isAdmin,
      spaces,
      data,
      detailData,
      spaceId,
      focus,
      consumeFocus,
      restoredBySpace,
      navigate,
      refresh,
      snapshotManagement,
      scheduleOperations,
      canManage,
      openCreate,
      restore,
      toast,
      showInFiles,
      onOpenTrash,
      volume,
      onOpenStorage,
    ],
  );

  const background = restores.filter((job) => job.background && !job.review);
  const sidebarOpen = !narrow || drawer;

  return (
    <BackupContext.Provider value={context}>
      <div ref={root} className={`${styles.bkApp} ${workspaceStyles.bkApp}${narrow ? ` ${styles.narrow}` : ""}`}>
        {narrow && drawer && <div className={styles.bkScrim} onClick={() => setDrawer(false)} />}
        {sidebarOpen && (
          <nav className={styles.bkSidebar} aria-label="备份中心导航">
            <div className={styles.bkBrand}>
              <span className={styles.bkBrandMark}>
                <BackupCenterIcon />
              </span>
              <div>
                <strong>备份中心</strong>
                <small>快照 · 恢复 · 备份</small>
              </div>
            </div>
            <div className={styles.bkNav}>
              {navigation.map((item) => (
                <button
                  key={item.page}
                  type="button"
                  className={page === item.page ? `${styles.active} ${workspaceStyles.active}` : ""}
                  aria-current={page === item.page ? "page" : undefined}
                  onClick={() => navigate(item.page)}
                >
                  {item.icon}
                  <span>{item.label}</span>
                </button>
              ))}
            </div>
            <p className={styles.bkNavHeading}>备份到其他位置</p>
            <div className={styles.bkNav}>
              <button
                type="button"
                className={page === "external" ? `${styles.active} ${workspaceStyles.active}` : ""}
                aria-current={page === "external" ? "page" : undefined}
                onClick={() => navigate("external")}
              >
                <HardDriveUpload />
                <span>外部备份</span>
                <small className={styles.bkChip}>规划中</small>
              </button>
            </div>
            <div className={styles.bkSidebarFill} />
            {background.length > 0 && (
              <div className={styles.bkActivity} role="status">
                <Spinner small />
                <div>
                  <strong>正在恢复 {background.length} 项</strong>
                  <small>{background.map((job) => job.request.entry.name).join("、")}</small>
                </div>
              </div>
            )}
            <SidebarStatus spaces={spaces ?? []} data={data} />
          </nav>
        )}
        <main className={styles.bkMain}>
          {narrow && (
            <div className={styles.bkTopbar}>
              <button
                type="button"
                className={workspaceStyles.bkIconButton}
                aria-label="显示导航"
                onClick={() => setDrawer(true)}
              >
                <PanelLeft />
              </button>
              <span className={`${styles.bkBrandMark} ${styles.small} ${workspaceStyles.small}`}>
                <BackupCenterIcon />
              </span>
              <strong>备份中心</strong>
            </div>
          )}
          {restores.map((job) => {
            const attempt = job.review;
            if (!attempt) return null;
            return (
              <Notice key={job.key} tone="danger">
                <div>
                  <p>{restoreReviewText(attempt)}</p>
                  {showInFiles && (
                    <button
                      type="button"
                      className={workspaceStyles.bkLink}
                      onClick={() => showInFiles(job.request.space, attempt.folders, true)}
                    >
                      核对目标文件夹
                    </button>
                  )}
                  <button type="button" className={workspaceStyles.bkLink} onClick={() => finishRestore(job.key)}>
                    关闭这条提醒
                  </button>
                </div>
              </Notice>
            );
          })}
          {!spaces ? (
            <div className={styles.bkLoading}>
              {failure ? (
                <>
                  <p role="alert">{failure}</p>
                  <button
                    type="button"
                    className={workspaceStyles.bkSecondary}
                    onClick={() => {
                      setFailure("");
                      setSpaceAttempt((attempt) => attempt + 1);
                    }}
                  >
                    重试
                  </button>
                </>
              ) : (
                <>
                  <Spinner />
                  正在读取空间…
                </>
              )}
            </div>
          ) : (
            <div className={styles.bkPageScroll}>
              {page === "overview" && <OverviewPage />}
              {page === "snapshots" && <SnapshotsPage />}
              {page === "find" && <FindPage shown={shown} />}
              {page === "schedules" && <SchedulesPage />}
              {page === "external" && <ExternalPage />}
            </div>
          )}
        </main>
        {creating && (
          <CreateSnapshotDialog
            key={creating.key}
            space={creating.space}
            unconfirmed={unconfirmedCreates[createScope]}
            onUnconfirmed={(name) => setUnconfirmedCreates((current) => ({ ...current, [createScope]: name }))}
            onClose={() => setCreateVisit((current) => (current === creating ? undefined : current))}
            onCreated={(snapshot) => {
              setCreateVisit((current) => (current === creating ? undefined : current));
              void refresh(snapshot.spaceId);
              toast(`已创建快照“${snapshot.name}”`, "success", {
                label: "查看",
                run: () => navigate("snapshots", { spaceId: snapshot.spaceId, focus: snapshot.id }),
              });
            }}
          />
        )}
        {restores
          .filter((job) => !job.review)
          .map((job) => (
            <RestoreDialog
              key={job.key}
              request={job.request}
              onClose={() => finishRestore(job.key)}
              onBackground={() =>
                setRestores((current) =>
                  current.map((item) => (item.key === job.key ? { ...item, background: true } : item)),
                )
              }
              onRestored={(entry: FileEntry, location: string, folders: Crumb[]) => {
                finishRestore(job.key);
                toast(
                  `已恢复“${entry.name}”到 ${location}`,
                  "success",
                  showInFiles
                    ? { label: "在文件管理中显示", run: () => showInFiles(job.request.space, folders) }
                    : undefined,
                );
              }}
              onReview={(attempt) =>
                setRestores((current) =>
                  current.map((item) => (item.key === job.key ? { ...item, review: attempt } : item)),
                )
              }
              onCheckTarget={showInFiles && ((folders) => showInFiles(job.request.space, folders, true))}
              onFailed={(message) => {
                finishRestore(job.key);
                toast(message, "error");
              }}
              onOpenTrash={onOpenTrash}
            />
          ))}
        {toasts}
      </div>
    </BackupContext.Provider>
  );
}

// SidebarStatus sums up protection at the bottom of the navigation.
function SidebarStatus({ spaces, data }: { spaces: Space[]; data: Record<string, SpaceData> }) {
  if (!spaces.length) return null;
  const reads = spaces.map((space) => protectionReadState(data[space.id]));
  const offline = reads.includes("offline");
  const unconfirmed = reads.includes("unconfirmed");
  const reading = reads.includes("reading");
  const failed = spaces.some((space) => data[space.id]?.schedule?.lastRun?.status === "failed");
  const scheduled = spaces.filter((space) => data[space.id]?.schedule?.enabled).length;
  // Scheduled is not yet protected: a space without a snapshot has nothing to find.
  const protectedNow = scheduled === spaces.length && spaces.every((space) => data[space.id]?.snapshots?.length);
  const tone = offline || unconfirmed || failed ? "warning" : !reading && protectedNow ? "ok" : "idle";
  const text = offline
    ? "数据卷离线"
    : unconfirmed
      ? "保护状态未确认"
      : reading
        ? "正在检查保护状态…"
        : failed
          ? "最近一次定时快照失败"
          : scheduled
            ? `${scheduled}/${spaces.length} 个空间已开启定时快照`
            : "尚未开启定时快照";
  return (
    <div className={`${styles.bkSidebarStatus} ${styles[tone] ?? ""}`}>
      <i />
      {text}
    </div>
  );
}

// Only the existing create endpoint's explicit refusals are safe to correct
// directly; an unrecognizable error is not proof the snapshot was not taken.
const snapshotCreateRefusals = {
  403: ["forbidden"],
  404: ["not_found"],
  409: ["name_conflict"],
  422: ["validation_failed"],
  423: ["volume_unavailable"],
};

function CreateSnapshotDialog({
  space,
  unconfirmed,
  onUnconfirmed,
  onClose,
  onCreated,
}: {
  space: Space;
  unconfirmed?: string;
  onUnconfirmed: (name: string | undefined) => void;
  onClose: () => void;
  onCreated: (snapshot: Snapshot) => void;
}) {
  const [offered, setOffered] = useState(defaultSnapshotName);
  const [name, setName] = useState(unconfirmed ?? offered);
  const [creatingAnother, setCreatingAnother] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    // The recovery button is removed when the new draft is shown.
    if (creatingAnother) nameInput.current?.focus();
  }, [creatingAnother]);
  const checkingName = creatingAnother ? undefined : unconfirmed;
  const [busy, setBusy] = useState<"creating" | "checking">();
  const checkButton = useRef<HTMLButtonElement>(null);
  const previousCheckingName = useRef(checkingName);
  useLayoutEffect(() => {
    if (busy) return;
    const previous = previousCheckingName.current;
    previousCheckingName.current = checkingName;
    const button = checkButton.current;
    if (!checkingName || previous === checkingName || !button) return;
    const doc = button.ownerDocument;
    // The submit button disappeared. Keep keyboard access if focus was on
    // that button or the now read-only name, without overriding new focus.
    if (doc.activeElement === doc.body || doc.activeElement === nameInput.current) button.focus();
  }, [busy, checkingName]);
  const [error, setError] = useState("");
  const [reason, setReason] = useState("");
  const [listed, setListed] = useState<boolean>();
  const active = useRef<AbortController | null>(null);
  const inFlight = useRef(false);
  useLayoutEffect(() => {
    const control = new AbortController();
    active.current = control;
    return () => control.abort();
  }, []);

  const begin = (operation: NonNullable<typeof busy>) => {
    const signal = active.current?.signal;
    if (!signal || signal.aborted || inFlight.current) return;
    inFlight.current = true;
    setBusy(operation);
    setError("");
    const sessionCurrent = watchSession();
    return {
      signal,
      isCurrent: () => !signal.aborted && sessionCurrent(),
      finish: () => {
        inFlight.current = false;
        if (!signal.aborted) setBusy(undefined);
      },
    };
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (checkingName || !name.trim()) return;
    // A name left as offered names the snapshot after the minute it is taken,
    // not the minute the dialog opened.
    const asOffered = name === offered;
    const chosen = asOffered ? defaultSnapshotName() : name.trim();
    if (chosen === unconfirmed) {
      setError("请为新的快照使用不同的名称。");
      return;
    }
    const operation = begin("creating");
    if (!operation) return;
    if (asOffered) setOffered(chosen);
    setName(chosen);
    try {
      // The POST may already have made a snapshot when the dialog closes.
      // We only retire its reply; changing dialogs cannot cancel that write.
      const snapshot = await createSnapshot(space.id, chosen);
      if (operation.isCurrent()) {
        if (unconfirmed) onUnconfirmed(undefined);
        onCreated(snapshot);
      }
    } catch (caught) {
      if (!operation.isCurrent()) return;
      if (refused(caught, snapshotCreateRefusals)) {
        setError(messageOf(caught).replace("目标位置已有同名项目", "这个空间已有同名快照"));
      } else {
        setCreatingAnother(false);
        setReason(statedReason(caught));
        onUnconfirmed(chosen);
      }
    } finally {
      operation.finish();
    }
  };

  const check = async () => {
    if (!checkingName) return;
    const operation = begin("checking");
    if (!operation) return;
    setListed(undefined);
    try {
      const items = await readInTime((child) => listSnapshots(space.id, child, true), operation.signal, spaceReadLimit);
      if (!operation.isCurrent()) return;
      setListed(items.some((item) => item.name === checkingName));
    } catch {
      if (operation.isCurrent()) setError("未能读取快照列表，请稍后再核对。");
    } finally {
      operation.finish();
    }
  };

  const startAnother = () => {
    if (!checkingName || listed === undefined || inFlight.current) return;
    const draft = defaultSnapshotName();
    setCreatingAnother(true);
    setOffered(draft);
    setName(draft === checkingName ? "" : draft);
    setListed(undefined);
    setError("");
  };

  return (
    <Dialog
      title="创建快照"
      icon={<Camera />}
      busy={Boolean(busy)}
      onClose={onClose}
      footer={
        <>
          <button type="button" className={workspaceStyles.bkSecondary} disabled={Boolean(busy)} onClick={onClose}>
            {checkingName ? "稍后核对" : "取消"}
          </button>
          {checkingName ? (
            <>
              <button
                ref={checkButton}
                type="button"
                data-autofocus
                className={listed === undefined ? workspaceStyles.bkPrimary : workspaceStyles.bkSecondary}
                disabled={Boolean(busy)}
                onClick={() => void check()}
              >
                {busy === "checking" ? "正在核对…" : "核对快照"}
              </button>
              {listed !== undefined && (
                <button type="button" className={workspaceStyles.bkPrimary} onClick={startAnother}>
                  另建一份快照
                </button>
              )}
            </>
          ) : (
            <button
              type="submit"
              form="bk-create-form"
              className={workspaceStyles.bkPrimary}
              disabled={Boolean(busy) || !name.trim()}
            >
              {busy ? (
                <>
                  <Spinner small />
                  正在创建…
                </>
              ) : (
                "创建快照"
              )}
            </button>
          )}
        </>
      }
    >
      <form id="bk-create-form" className="bk-create" onSubmit={(event) => void submit(event)}>
        <div className={styles.bkCreateSpace}>
          <SpaceIcon space={space} />
          <div>
            <strong>{spaceLabel(space)}</strong>
            <small>{spaceAudience(space)}</small>
          </div>
        </div>
        <label className={workspaceStyles.bkField}>
          <span className={workspaceStyles.bkFieldLabel}>快照名称</span>
          <input
            ref={nameInput}
            data-autofocus
            value={name}
            readOnly={Boolean(checkingName)}
            disabled={Boolean(busy)}
            maxLength={80}
            onChange={(event) => setName(event.target.value)}
            aria-label="快照名称"
          />
        </label>
        {checkingName && (
          <div className={workspaceStyles.bkInlineError} role="alert">
            <span>
              “{checkingName}”的创建结果未确认。{reason && `${reason}。`}这一步不会重发。
            </span>
          </div>
        )}
        {listed !== undefined && (
          <p role="status">{listed ? "列表中已有同名快照" : "列表中未列出同名快照"}，仍无法确认上次创建的结果。</p>
        )}
        {error && (
          <div className={workspaceStyles.bkInlineError} role={checkingName ? "status" : "alert"}>
            <span>{error}</span>
          </div>
        )}
        <ul className={styles.bkFacts}>
          <li>快照只读，可随时浏览和恢复；手动快照不会被自动删除。</li>
          <li>之后修改或删除的文件，旧内容会一直占用空间，直到删除这份快照。</li>
        </ul>
      </form>
    </Dialog>
  );
}
