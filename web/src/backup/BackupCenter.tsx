import { QueryClient, skipToken, useQueries, useQuery } from "@tanstack/react-query";
import { CalendarClock, Camera, FileSearch, HardDriveUpload, LayoutDashboard, PanelLeft } from "lucide-react";
import {
  createContext,
  FormEvent,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { APIError, watchSession } from "../api/client";
import type { FileEntry, Space } from "../api.generated";
import { BackupCenterIcon } from "../desktop/AppIconArtwork";
import { listSpaces } from "../files/api";
import { spaceLabel } from "../lib/spaces";
import type { TransferLocation } from "../transfers/api";
import { useWindowShown } from "../ui/useWindowShown";
import { Dialog, Spinner, type Toast, useToasts } from "../ui/workspace";
import workspaceStyles from "../ui/workspace.module.css";
import {
  createSnapshot,
  getSchedule,
  isVolumeOffline,
  listSnapshots,
  listSnapshotsForReceiptCheck,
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
import { type Crumb, RestoreDialog, type RestoreRequest } from "./RestoreDialog";
import { SchedulesPage } from "./SchedulesPage";
import { SnapshotsPage } from "./SnapshotsPage";
import { useSnapshotManagement } from "./useSnapshotManagement";

export type Page = "overview" | "snapshots" | "find" | "schedules" | "external";

export interface SpaceData {
  snapshots?: Snapshot[];
  schedule?: SnapshotSchedule;
  // Why the snapshots could not be listed; offline is the data volume.
  error?: string;
  offline?: boolean;
  scheduleError?: string;
}

// Cached snapshots and schedules remain useful to their own views, but a
// failed read is not evidence that the space is currently protected.
export function protectionReadState(data?: SpaceData): "reading" | "unconfirmed" | "offline" | "ready" {
  if (data?.offline) return "offline";
  if (data?.error || data?.scheduleError) return "unconfirmed";
  return data?.snapshots && data.schedule ? "ready" : "reading";
}

type SnapshotDetail = Pick<SpaceData, "snapshots" | "error" | "offline"> & { round: number };

const snapshotDetailKey = (userId: string, spaceId?: string) => ["backup", "snapshot-detail", userId, spaceId] as const;

interface Backup {
  userId: string;
  isAdmin: boolean;
  spaces: Space[];
  data: Record<string, SpaceData>;
  snapshotClient: QueryClient;
  spaceId: string;
  setSpaceId: (id: string) => void;
  // focus is a snapshot the snapshots page should open; it calls
  // consumeFocus once it has, so later refreshes keep the person's choice.
  focus?: string;
  consumeFocus: () => void;
  // restored counts finished restores, so views of what is in a space reload.
  restored: number;
  navigate: (page: Page, options?: { spaceId?: string; focus?: string }) => void;
  refresh: (spaceId?: string) => Promise<void>;
  snapshotManagement: ReturnType<typeof useSnapshotManagement>;
  setSchedule: (schedule: SnapshotSchedule) => void;
  canManage: (space: Space) => boolean;
  createSnapshot: (space: Space) => void;
  restore: (request: RestoreRequest) => void;
  toast: (text: string, tone?: Toast["tone"], action?: Toast["action"]) => void;
  // showInFiles opens the file manager at a folder of a space.
  showInFiles?: (space: Space, folders: Crumb[]) => void;
  openTrash?: () => void;
}

const BackupContext = createContext<Backup | null>(null);

export function useBackup(): Backup {
  const value = useContext(BackupContext);
  if (!value) throw new Error("useBackup outside the backup center");
  return value;
}

export function useBackupSnapshotDetail(spaceId?: string) {
  const { data, snapshotClient, userId } = useBackup();
  const { data: detail } = useQuery(
    { queryKey: snapshotDetailKey(userId, spaceId), queryFn: skipToken },
    snapshotClient,
  );
  const paired = spaceId ? data[spaceId] : undefined;
  return detail ? { ...paired, ...detail } : paired;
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
const narrowWidth = 720;

interface SnapshotCreateVisit {
  key: number;
  userId: string;
  space: Space;
}

interface RestoreJob {
  key: number;
  request: RestoreRequest;
  background: boolean;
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
}: {
  userId: string;
  isAdmin: boolean;
  onShowInFiles?: (location: TransferLocation) => void;
  onOpenTrash?: () => void;
}) {
  const [page, setPage] = useState<Page>("overview");
  const [spaces, setSpaces] = useState<Space[]>();
  const [spaceAttempt, setSpaceAttempt] = useState(0);
  const [failure, setFailure] = useState("");
  const [spaceId, setSpaceId] = useState("");
  const [focus, setFocus] = useState<string>();
  const [data, setData] = useState<Record<string, SpaceData>>({});
  const spaceReads = useRef(new Map<string, { started: number; applied: number; saves: number }>());
  const manual = useRef<AbortSignal | null>(null);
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
  const [restored, setRestored] = useState(0);
  const [width, setWidth] = useState(1000);
  const [drawer, setDrawer] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const shown = useWindowShown(root);
  const [client] = useState(() => {
    const cache = new QueryClient();
    // A verified snapshot remains the detail truth when navigating away.
    // The cache belongs to this window; retire the old account's keys below.
    cache.setQueryDefaults(["backup", "snapshot-detail"], { gcTime: Infinity });
    return cache;
  });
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

  const loadSpace = useCallback(
    async (id: string, signal: AbortSignal) => {
      const read = spaceReads.current.get(id) ?? { started: 0, applied: 0, saves: 0 };
      spaceReads.current.set(id, read);
      const attempt = ++read.started;
      const before = read.saves;
      const signedIn = watchSession();
      const [snapshots, schedule] = await Promise.allSettled([listSnapshots(id, signal), getSchedule(id, signal)]);
      // Allow progress while newer reads wait, but never replace a newer
      // applied result or update after the polling lifecycle ends.
      const element = root.current;
      if (
        !element ||
        signal.aborted ||
        !signedIn() ||
        element.closest("[data-window-id]")?.hasAttribute("hidden") ||
        attempt < read.applied
      )
        return;
      read.applied = attempt;
      client.setQueryData<SnapshotDetail>(snapshotDetailKey(userId, id), (current) =>
        current && current.round > attempt
          ? current
          : {
              ...current,
              ...(snapshots.status === "fulfilled" && { snapshots: snapshots.value }),
              error: snapshots.status === "rejected" ? messageOf(snapshots.reason) : undefined,
              offline: snapshots.status === "rejected" && isVolumeOffline(snapshots.reason),
              round: attempt,
            },
      );
      // A confirmed schedule save makes an earlier read's value or error
      // stale for this space, but the separate snapshot list still applies.
      const scheduleIsCurrent = read.saves === before;
      setData((current) => ({
        ...current,
        [id]: {
          ...current[id],
          snapshots: snapshots.status === "fulfilled" ? snapshots.value : current[id]?.snapshots,
          ...(scheduleIsCurrent && {
            schedule: schedule.status === "fulfilled" ? schedule.value : current[id]?.schedule,
            scheduleError: schedule.status === "rejected" ? messageOf(schedule.reason) : undefined,
          }),
          error: snapshots.status === "rejected" ? messageOf(snapshots.reason) : undefined,
          offline: snapshots.status === "rejected" && isVolumeOffline(snapshots.reason),
        },
      }));
      return snapshots.status === "fulfilled" ? snapshots.value : undefined;
    },
    [client, userId],
  );

  const refresh = useCallback(
    async (id?: string) => {
      const signal = manual.current;
      if (!signal) return;
      const targets = id ? [id] : (spaces ?? []).map((space) => space.id);
      await Promise.all(targets.map((target) => loadSpace(target, signal)));
    },
    [loadSpace, spaces],
  );

  const readManagedSnapshot = useCallback(
    async (id: string) => {
      const signal = manual.current;
      if (!signal || signal.aborted) return;
      const signedIn = watchSession();
      const read = spaceReads.current.get(id) ?? { started: 0, applied: 0, saves: 0 };
      spaceReads.current.set(id, read);
      const round = ++read.started;
      const key = snapshotDetailKey(userId, id);
      const owns = () => {
        const element = root.current;
        return (
          !!element &&
          !signal.aborted &&
          signedIn() &&
          !element.closest("[data-window-id]")?.hasAttribute("hidden") &&
          (client.getQueryData<SnapshotDetail>(key)?.round ?? 0) <= round
        );
      };
      try {
        const snapshots = await listSnapshotsForReceiptCheck(id, signal);
        if (!owns()) return;
        // A receipt check proves only the snapshot detail, not the paired Overview.
        client.setQueryData<SnapshotDetail>(key, { snapshots, error: undefined, offline: false, round });
        return snapshots;
      } catch (error) {
        if (owns()) {
          client.setQueryData<SnapshotDetail>(key, (current) => ({
            ...current,
            error: messageOf(error),
            offline: isVolumeOffline(error),
            round,
          }));
        }
      }
    },
    [client, userId],
  );
  const snapshotManagement = useSnapshotManagement(userId, readManagedSnapshot, toast);

  useEffect(() => {
    client.mount();
    return () => client.unmount();
  }, [client]);

  // A manual refresh may overlap polling and must not cancel a useful
  // earlier response. Both kinds of reads stop when the window is hidden.
  useLayoutEffect(() => {
    if (!shown) return;
    const controller = new AbortController();
    manual.current = controller.signal;
    return () => {
      manual.current = null;
      controller.abort();
    };
  }, [shown, userId]);
  useLayoutEffect(
    () => () => client.removeQueries({ queryKey: ["backup", "snapshot-detail", userId] }),
    [client, userId],
  );

  useQueries(
    {
      queries: shown
        ? (spaces ?? []).map(({ id }) => ({
            queryKey: ["backup", userId, id],
            queryFn: async ({ signal }: { signal: AbortSignal }) => {
              await loadSpace(id, signal);
              return null;
            },
            // Refocus only catches up on a missed poll, not every tab switch.
            staleTime: refreshEvery,
            refetchInterval: refreshEvery,
            retry: false,
            gcTime: 0,
          }))
        : [],
    },
    client,
  );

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
  const setSchedule = useCallback((schedule: SnapshotSchedule) => {
    const read = spaceReads.current.get(schedule.spaceId);
    if (read) read.saves++;
    setData((current) => ({
      ...current,
      [schedule.spaceId]: { ...current[schedule.spaceId], schedule, scheduleError: undefined },
    }));
  }, []);
  const restore = useCallback((request: RestoreRequest) => {
    setRestores((current) => [...current, { key: ++restoreKey.current, request, background: false }]);
  }, []);
  const finishRestore = (key: number) => setRestores((current) => current.filter((job) => job.key !== key));
  const showInFiles = useMemo(
    () =>
      onShowInFiles &&
      ((space: Space, folders: Crumb[]) => onShowInFiles({ spaceId: space.id, spaceKind: space.kind, folders })),
    [onShowInFiles],
  );

  const context = useMemo<Backup>(
    () => ({
      userId,
      isAdmin,
      spaces: spaces ?? [],
      data,
      snapshotClient: client,
      spaceId,
      setSpaceId,
      focus,
      consumeFocus,
      restored,
      navigate,
      refresh,
      snapshotManagement,
      setSchedule,
      canManage,
      createSnapshot: openCreate,
      restore,
      toast,
      showInFiles,
      openTrash: onOpenTrash,
    }),
    [
      userId,
      isAdmin,
      spaces,
      client,
      data,
      spaceId,
      focus,
      consumeFocus,
      restored,
      navigate,
      refresh,
      snapshotManagement,
      setSchedule,
      canManage,
      openCreate,
      restore,
      toast,
      showInFiles,
      onOpenTrash,
    ],
  );

  const background = restores.filter((job) => job.background);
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
              {page === "find" && <FindPage />}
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
        {restores.map((job) => (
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
              setRestored((count) => count + 1);
              toast(
                `已恢复“${entry.name}”到 ${location}`,
                "success",
                showInFiles
                  ? { label: "在文件管理中显示", run: () => showInFiles(job.request.space, folders) }
                  : undefined,
              );
            }}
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
function snapshotCreateRefused(error: unknown): boolean {
  if (!(error instanceof APIError)) return false;
  switch (`${error.status}:${error.code}`) {
    case "400:invalid_request":
    case "401:authentication_required":
    case "403:csrf_failed":
    case "403:forbidden":
    case "403:not_allowed_for_vnas":
    case "403:password_change_required":
    case "404:not_found":
    case "409:name_conflict":
    case "413:request_too_large":
    case "422:validation_failed":
    case "423:volume_unavailable":
      return true;
    default:
      return false;
  }
}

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
      if (snapshotCreateRefused(caught)) {
        setError(messageOf(caught).replace("目标位置已有同名项目", "这个空间已有同名快照"));
      } else {
        setCreatingAnother(false);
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
      const items = await listSnapshotsForReceiptCheck(space.id, operation.signal);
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
            <span>“{checkingName}”的创建结果未确认。这一步不会重发。</span>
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
          <li>冻结这个空间此刻的全部文件，之后只读，可随时浏览和恢复。</li>
          <li>适合在整理、批量改名或删除文件之前拍一份，出了差错可以整份找回。</li>
          <li>创建时几乎不占空间；之后修改或删除的文件，旧内容会保留到快照被删除。</li>
          <li>手动快照不会被定时快照的保留规则删除。</li>
        </ul>
      </form>
    </Dialog>
  );
}
