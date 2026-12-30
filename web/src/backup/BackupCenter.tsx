import { QueryClient, queryOptions, skipToken, useQueries, useQuery } from "@tanstack/react-query";
import { CalendarClock, Camera, FileSearch, HardDriveUpload, LayoutDashboard, PanelLeft } from "lucide-react";
import {
  createContext,
  FormEvent,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { APIError, watchSession } from "../api/client";
import { readInTime } from "../api/readInTime";
import { afterFailedWrite, refusalReason, rereadLabel, type WriteFailure } from "../api/unanswered";
import type { FileEntry, Space, Volume } from "../api.generated";
import { BackupCenterIcon } from "../desktop/AppIconArtwork";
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
  type Snapshot,
  type SnapshotSchedule,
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

export type Page = "overview" | "snapshots" | "find" | "schedules" | "external";

export interface SpaceData {
  snapshots?: Snapshot[];
  schedule?: SnapshotSchedule;
  // Why the snapshots could not be listed; offline is the data volume.
  error?: string;
  offline?: boolean;
  snapshotsTimedOut?: boolean;
  scheduleError?: string;
  // What to say while saving waits for a reading of the schedule: a save got
  // no answer, and the schedule could not be read after it.
  saveHeld?: string;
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
// Round 0 has only the schedule so far. scheduleSavedAt is the round of a later
// save, which an older pair keeps.
type PairState = DetailState & { scheduleSavedAt?: number };

function snapshotRead(snapshots: Snapshot[]): SpaceData {
  return { snapshots, error: undefined, offline: false, snapshotsTimedOut: false };
}

// A failed snapshot read keeps the rows already shown.
function snapshotFailure(error: unknown): SpaceData {
  return { error: spaceReadError(error), offline: isVolumeOffline(error), snapshotsTimedOut: readTimedOut(error) };
}

function scheduleRead(schedule: SnapshotSchedule): SpaceData {
  return { schedule, scheduleError: undefined, saveHeld: undefined };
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
  refresh: (spaceId: string) => Promise<void>;
  // explainFailure says how a write that failed left a space, once it has
  // read the space again.
  explainFailure: (error: unknown, spaceId: string, changed: "snapshots" | "schedule") => Promise<WriteFailure>;
  setSchedule: (schedule: SnapshotSchedule) => void;
  holdSaving: (spaceId: string, text: string) => void;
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

function readTimedOut(error: unknown) {
  return error instanceof DOMException && error.name === "TimeoutError";
}

function spaceReadError(error: unknown) {
  return readTimedOut(error) ? "读取超时。" : messageOf(error);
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
  const [creating, setCreating] = useState<Space>();
  // The name of a snapshot asked for without an answer, by space.
  const [unanswered, setUnanswered] = useState<Record<string, string | undefined>>({});
  // Tab reaches the page under the dialog, whose buttons leave an open one alone.
  const openCreate = useCallback((space: Space) => setCreating((current) => current ?? space), []);
  const [restores, setRestores] = useState<RestoreJob[]>([]);
  const [restoredBySpace, setRestoredBySpace] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [width, setWidth] = useState(1000);
  const [drawer, setDrawer] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const shown = useWindowShown(root);
  const client = useLocalQueryClient();
  const readRound = useRef(0);
  const restoreKey = useRef(0);
  const { toast: showToast, element: toasts } = useToasts();
  // The answer to a write can come after the window closed.
  const toast = useCallback<typeof showToast>(
    (...args) => {
      if (root.current) showToast(...args);
    },
    [showToast],
  );
  const narrow = width < narrowWidth;

  useEffect(() => {
    const element = root.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // A restore into a space makes what was compared with it stale, whether made
  // here, in 回收站 or in 历史版本.
  useEffect(
    () => onRestored((id) => setRestoredBySpace((before) => new Map(before).set(id, (before.get(id) ?? 0) + 1))),
    [],
  );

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
  const loadPair = useCallback(
    async (id: string, round: number, signal: AbortSignal): Promise<SpaceData> => {
      const signedIn = watchSession();
      const owns = () => !signal.aborted && signedIn() && visible();
      if (!owns()) return {};
      const snapshotReadKey = snapshotsKey(userId, id);
      const scheduleReadKey = scheduleKey(userId, id);
      const publish = (key: typeof snapshotReadKey | typeof scheduleReadKey, patch: SpaceData) => {
        if (owns()) {
          client.setQueryData<DetailState>(key, (known) =>
            known && known.round > round ? known : { ...known, ...patch, round },
          );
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
              (items) => publish(snapshotReadKey, snapshotRead(items)),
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
        client.setQueryData<PairState>(pairKey(userId, id), (known) => {
          if (known && known.round > round) return known;
          return {
            ...known,
            ...snapshots,
            ...((known?.scheduleSavedAt ?? 0) > round ? {} : schedule),
            round,
          };
        });
        return { ...snapshots, ...schedule };
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    },
    [client, userId, visible],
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

  const readSpace = useCallback(
    (id: string) => {
      const round = ++readRound.current;
      return client.fetchQuery({
        queryKey: [...spaceKey(userId, id), "refresh", round],
        queryFn: ({ signal }) => loadPair(id, round, signal),
      });
    },
    [client, loadPair, userId],
  );
  const refresh = useCallback(
    async (id: string) => {
      await readSpace(id).catch(() => undefined);
    },
    [readSpace],
  );
  const explainFailure = useCallback<Backup["explainFailure"]>(
    (error, id, changed) =>
      afterFailedWrite(
        error,
        async () => {
          if (!(await readSpace(id))[changed]) throw new Error(`the ${changed} could not be read`);
        },
        { domain: "backup", shown: changed === "schedule" ? "设置" : undefined },
      ),
    [readSpace],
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
  // A confirmed save carries a schedule newer than any pair read that
  // started before it; such reads keep it (loadPair).
  const setSchedule = useCallback(
    (schedule: SnapshotSchedule) => {
      const patch = scheduleRead(schedule);
      const round = ++readRound.current;
      client.setQueryData<DetailState>(scheduleKey(userId, schedule.spaceId), { ...patch, round });
      client.setQueryData<PairState>(pairKey(userId, schedule.spaceId), (known) => ({
        round: 0,
        ...known,
        ...patch,
        scheduleSavedAt: round,
      }));
    },
    [client, userId],
  );
  const holdSaving = useCallback(
    (id: string, text: string) => {
      client.setQueryData<DetailState>(scheduleKey(userId, id), (known) => known && { ...known, saveHeld: text });
    },
    [client, userId],
  );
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
      explainFailure,
      setSchedule,
      holdSaving,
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
      explainFailure,
      setSchedule,
      holdSaving,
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
            space={creating}
            unanswered={unanswered[creating.id]}
            onUnanswered={(name) => setUnanswered((names) => ({ ...names, [creating.id]: name }))}
            onClose={() => setCreating(undefined)}
            onCreated={(name, id) => {
              setCreating(undefined);
              setUnanswered((names) => ({ ...names, [creating.id]: undefined }));
              void refresh(creating.id);
              toast(id ? `已创建快照“${name}”` : `快照“${name}”已在列表中，没有重复创建`, "success", {
                label: "查看",
                run: () => navigate("snapshots", { spaceId: creating.id, focus: id }),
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

function CreateSnapshotDialog({
  space,
  unanswered,
  onUnanswered,
  onClose,
  onCreated,
}: {
  space: Space;
  unanswered?: string;
  onUnanswered: (name?: string) => void;
  onClose: () => void;
  // Without an id, the snapshot of that name was already there.
  onCreated: (name: string, id?: string) => void;
}) {
  const { detailData, explainFailure } = useBackup();
  // A name left as offered names the snapshot after the minute it is first
  // sent. It then stays: under a new name, a second try would make a second
  // snapshot when the first had only lost its answer.
  const [offered] = useState(defaultSnapshotName);
  const [sent, setSent] = useState(Boolean(unanswered));
  const [name, setName] = useState(unanswered ?? offered);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<WriteFailure & { error: unknown }>();

  const explain = async (error: unknown) => {
    setBusy(true);
    const { text, stale } = await explainFailure(error, space.id, "snapshots");
    setFailure({ text: text.replace("目标位置已有同名项目", "这个空间已有同名快照"), stale, error });
    setBusy(false);
  };

  // Once the list was read again the member can see what became of the first
  // try: a dialog opened later is for another snapshot.
  const close = () => {
    if (failure && !failure.stale) onUnanswered();
    onClose();
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !name.trim()) return;
    const chosen = !sent && name === offered ? defaultSnapshotName() : name.trim();
    // A snapshot listed before the first try is not the one asked for.
    const listed = detailData[space.id]?.snapshots?.some((snapshot) => snapshot.name === chosen);
    setSent(true);
    setName(chosen);
    setFailure(undefined);
    setBusy(true);
    try {
      onCreated(chosen, (await createSnapshot(space.id, chosen)).id);
    } catch (error) {
      if (chosen === unanswered && error instanceof APIError && error.code === "name_conflict") {
        onCreated(chosen);
        return;
      }
      if (!listed && !refusalReason(error, "backup")) onUnanswered(chosen);
      await explain(error);
    }
  };

  return (
    <Dialog
      title="创建快照"
      icon={<Camera />}
      busy={busy}
      onClose={close}
      footer={
        <>
          <button type="button" className={workspaceStyles.bkSecondary} disabled={busy} onClick={close}>
            取消
          </button>
          <button
            type="submit"
            form="bk-create-form"
            className={workspaceStyles.bkPrimary}
            disabled={busy || !name.trim()}
          >
            {busy && !failure ? (
              <>
                <Spinner small />
                正在创建…
              </>
            ) : (
              "创建快照"
            )}
          </button>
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
            data-autofocus
            value={name}
            disabled={busy}
            maxLength={80}
            onChange={(event) => setName(event.target.value)}
            aria-label="快照名称"
          />
        </label>
        {failure && (
          <div className={workspaceStyles.bkInlineError} role="alert">
            <span>{failure.text}</span>
            {failure.stale && (
              <button
                type="button"
                className={workspaceStyles.bkLink}
                disabled={busy}
                onClick={() => void explain(failure.error)}
              >
                {rereadLabel}
              </button>
            )}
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
