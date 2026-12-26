import { useQuery } from "@tanstack/react-query";
import {
  ArchiveRestore,
  ArrowLeft,
  CalendarClock,
  Camera,
  ChevronRight,
  Download,
  FolderOpen,
  Pin,
  RefreshCw,
  Trash2,
} from "lucide-react";
import {
  type MouseEvent,
  type Ref,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { formatBytes } from "../lib/bytes";
import { spaceLabel } from "../lib/spaces";
import { rowGestures } from "../ui/rowGestures";
import { Dialog, EmptyState, EntryIcon, Notice, Spinner } from "../ui/workspace";
import workspaceStyles from "../ui/workspace.module.css";
import {
  canRetryBackupRead,
  isVolumeOffline,
  listSnapshotEntries,
  messageOf,
  type Snapshot,
  type SnapshotChange,
  type SnapshotEntry,
  snapshotDownloadURL,
} from "./api";
import { useBackup } from "./BackupCenter";
import styles from "./backup.module.css";
import { formatClock, formatCount, formatDateTime, formatDay, restoredSnapshotName, snapshotTitle } from "./format";
import { OriginBadge, SegmentedRadio, SpaceSwitcher } from "./parts";

interface Crumb {
  id: string;
  name: string;
}

const twoPaneWidth = 700;

const changeBadge: Record<SnapshotChange, { label: string; title: string }> = {
  removed: { label: "已不在空间中", title: "现在的空间里没有它：已删除、移走或改了名" },
  modified: { label: "已修改", title: "现在空间里的这个文件与快照中的不同" },
  inside: { label: "内有变化", title: "文件夹里有文件已删除或修改" },
};

// changeSince words how a snapshot's totals differ from the one before it,
// so a long run of alike scheduled snapshots shows where something happened.
// Equal totals say nothing: files can change without changing them.
function changeSince(snapshot: Snapshot, before?: Snapshot): { text: string; tone: "more" | "less" } | undefined {
  if (!before) return undefined;
  const files = snapshot.fileCount - before.fileCount;
  const bytes = snapshot.sizeBytes - before.sizeBytes;
  if (files)
    return {
      text: `${files > 0 ? "+" : "−"}${formatCount(Math.abs(files))} 个文件`,
      tone: files > 0 ? "more" : "less",
    };
  if (bytes)
    return { text: `${bytes > 0 ? "+" : "−"}${formatBytes(Math.abs(bytes))}`, tone: bytes > 0 ? "more" : "less" };
  return undefined;
}

export function SnapshotsPage() {
  const {
    spaces,
    data,
    detailData,
    spaceId,
    setSpaceId,
    focus,
    consumeFocus,
    canManage,
    createSnapshot,
    navigate,
    refresh,
    snapshotManagement,
  } = useBackup();
  const space = spaces.find((item) => item.id === spaceId) ?? spaces[0];
  const spaceData = space ? detailData[space.id] : undefined;
  const snapshots = spaceData?.snapshots;
  // A local timeout leaves a previous non-empty list worth seeing, but not
  // new proof that any snapshot is still there or available to act on.
  const showPrevious = Boolean(spaceData?.snapshotsTimedOut && snapshots?.length);
  const [selectedId, setSelectedId] = useState<string>();
  const [showDetail, setShowDetail] = useState(false);
  const [width, setWidth] = useState(1000);
  const root = useRef<HTMLDivElement>(null);
  const twoPane = width >= twoPaneWidth;
  const selectedOptionRef = useRef<HTMLButtonElement>(null);
  const detailHeadingRef = useRef<HTMLHeadingElement>(null);
  const focusAfterNavigation = useRef<"detail" | "timeline" | undefined>(undefined);

  useLayoutEffect(() => {
    const target = focusAfterNavigation.current;
    focusAfterNavigation.current = undefined;
    if (!target || !root.current) return;
    const document = root.current.ownerDocument;
    // Only recover focus lost as the narrow view replaces the focused control.
    if (document.activeElement && document.activeElement !== document.body) return;
    (target === "detail" ? detailHeadingRef : selectedOptionRef).current?.focus({ preventScroll: true });
  }, [showDetail, selectedId]);

  useEffect(() => {
    const element = root.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Keep the selection while snapshots refresh; follow a requested focus.
  const focused = Boolean(focus && snapshots?.some((snapshot) => snapshot.id === focus));
  const [selectedFor, setSelectedFor] = useState<{ snapshots: Snapshot[]; focus: typeof focus }>();
  if (snapshots && (selectedFor?.snapshots !== snapshots || selectedFor.focus !== focus)) {
    setSelectedFor({ snapshots, focus });
    if (focused) {
      setSelectedId(focus);
      setShowDetail(true);
    } else
      setSelectedId((current) =>
        current && snapshots.some((snapshot) => snapshot.id === current) ? current : snapshots[0]?.id,
      );
  }
  useEffect(() => {
    if (focused) consumeFocus();
  }, [focused, consumeFocus]);

  const groups = useMemo(() => {
    const result: { day: string; items: { snapshot: Snapshot; before?: Snapshot }[] }[] = [];
    (snapshots ?? []).forEach((snapshot, index, all) => {
      const day = formatDay(snapshot.createdAt);
      const item = { snapshot, before: all[index + 1] };
      if (result.at(-1)?.day === day) result.at(-1)!.items.push(item);
      else result.push({ day, items: [item] });
    });
    return result;
  }, [snapshots]);

  if (!space)
    return (
      <div className={styles.bkPage}>
        <EmptyState icon={<Camera />} title="没有可用的空间" />
      </div>
    );
  const selected = snapshots?.find((snapshot) => snapshot.id === selectedId);
  const manage = spaceData?.schedule?.canManage ?? canManage(space);
  // A fast list can open the browser before the schedule says who manages
  // this space. The existing role fallback still applies once the pair settles.
  const manageSelected = manage && Boolean(spaceData?.schedule || data[space.id]);

  return (
    <div ref={root} className={`${styles.bkPage} ${styles.bkSnapshotsPage}`}>
      <header className={styles.bkPageHead}>
        <div>
          <h2>快照</h2>
          <p>选一个时间点，浏览{spaceLabel(space)}当时的样子。</p>
        </div>
        <div className={styles.bkHeadActions}>
          <SpaceSwitcher
            spaces={spaces}
            value={space.id}
            onChange={(id) => {
              setSpaceId(id);
              setShowDetail(false);
            }}
          />
          <button
            type="button"
            className={workspaceStyles.bkIconButton}
            aria-label="刷新快照"
            onClick={() => void refresh(space.id)}
          >
            <RefreshCw />
          </button>
          <button
            type="button"
            className={workspaceStyles.bkPrimary}
            disabled={!manage || spaceData?.offline}
            title={manage ? undefined : "共享空间的快照由管理员创建"}
            onClick={() => createSnapshot(space)}
          >
            <Camera />
            创建快照
          </button>
        </div>
      </header>

      {snapshotManagement.pending
        .filter((item) => item.spaceId === space.id && item.status !== "writing")
        .map((item) => (
          <Notice tone="warning" key={item.id}>
            {item.status === "unknown"
              ? `无法确认“${item.name}”的操作结果。${item.reason ? `${item.reason}。` : ""}`
              : `“${item.name}”的操作已确认，快照列表尚未确认更新。`}{" "}
            <button type="button" disabled={item.checking} onClick={() => void snapshotManagement.verify(item)}>
              核对快照列表
            </button>
          </Notice>
        ))}
      {spaceData?.error && (
        <Notice tone={spaceData.offline ? "warning" : "danger"}>
          {spaceData.offline ? "数据卷当前不可用，恢复后才能浏览快照。" : spaceData.error}
          {showPrevious && "仍显示上次读取的快照列表。"}
        </Notice>
      )}
      {spaceData?.error && !showPrevious ? null : !snapshots ? (
        <div className={`${styles.bkLoading} ${styles.inline}`}>
          <Spinner />
          正在读取快照…
        </div>
      ) : snapshots.length === 0 ? (
        <EmptyState
          icon={<Camera />}
          title={`${spaceLabel(space)}还没有快照`}
          actions={
            <>
              {manage && (
                <button type="button" className={workspaceStyles.bkPrimary} onClick={() => createSnapshot(space)}>
                  <Camera />
                  创建第一份快照
                </button>
              )}
              <button
                type="button"
                className={workspaceStyles.bkSecondary}
                onClick={() => navigate("schedules", { spaceId: space.id })}
              >
                <CalendarClock />
                设置定时快照
              </button>
            </>
          }
        >
          快照会冻结空间此刻的全部文件。之后误删或改坏文件，可以从快照里找回。
        </EmptyState>
      ) : (
        <div className={`${styles.bkSnapshots}${twoPane && !showPrevious ? "" : ` ${styles.stacked}`}`}>
          {(showPrevious || twoPane || !showDetail) && (
            <div className={styles.bkTimeline} role="listbox" aria-label="快照列表">
              {groups.map((group) => (
                <div key={group.day} className={styles.bkTimelineGroup}>
                  <p className={styles.bkTimelineDay}>
                    {group.day}
                    <span>{group.items.length} 份</span>
                  </p>
                  {group.items.map(({ snapshot, before }) => {
                    const change = changeSince(snapshot, before);
                    return (
                      <button
                        key={snapshot.id}
                        type="button"
                        role="option"
                        aria-selected={snapshot.id === selected?.id}
                        disabled={showPrevious}
                        className={`${styles.bkSnap}${snapshot.id === selected?.id ? ` ${styles.active} ${workspaceStyles.active}` : ""}${snapshot.origin === "manual" ? ` ${workspaceStyles.manual}` : ""}`}
                        ref={snapshot.id === selected?.id ? selectedOptionRef : undefined}
                        onClick={(event) => {
                          if (!twoPane && event.currentTarget === event.currentTarget.ownerDocument.activeElement) {
                            focusAfterNavigation.current = "detail";
                          }
                          setSelectedId(snapshot.id);
                          setShowDetail(true);
                        }}
                      >
                        <span className={styles.bkSnapTime}>{formatClock(snapshot.createdAt)}</span>
                        <span className={styles.bkSnapMain}>
                          <strong>{snapshotTitle(snapshot)}</strong>
                          <small>
                            {formatCount(snapshot.fileCount)} 个文件 · {formatBytes(snapshot.sizeBytes)}
                            {change && (
                              <b
                                className={`${styles.bkSnapChange} ${styles[change.tone] ?? ""}`}
                                title={`与前一份（${formatDateTime(before!.createdAt)}）相比`}
                              >
                                {change.text}
                              </b>
                            )}
                          </small>
                        </span>
                        {/* The title already says 定时快照; only a manual one needs a mark. */}
                        {snapshot.origin === "manual" && <OriginBadge origin="manual" />}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
          {!showPrevious && selected && (twoPane || showDetail) && (
            <SnapshotBrowser
              key={selected.id}
              snapshot={selected}
              manage={manageSelected}
              headingRef={detailHeadingRef}
              onBack={
                twoPane
                  ? undefined
                  : (event) => {
                      if (event.currentTarget === event.currentTarget.ownerDocument.activeElement) {
                        focusAfterNavigation.current = "timeline";
                      }
                      setShowDetail(false);
                    }
              }
            />
          )}
        </div>
      )}
    </div>
  );
}

function SnapshotBrowser({
  snapshot,
  manage,
  headingRef,
  onBack,
}: {
  snapshot: Snapshot;
  manage: boolean;
  headingRef: Ref<HTMLHeadingElement>;
  onBack?: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const { userId, queryClient, spaces, restore, restoredBySpace, snapshotManagement } = useBackup();
  const space = spaces.find((item) => item.id === snapshot.spaceId)!;
  const restored = restoredBySpace.get(snapshot.spaceId) ?? 0;
  const [trail, setTrail] = useState<Crumb[]>([]);
  const entriesRef = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<string>();
  const [confirming, setConfirming] = useState(false);
  const operation = snapshotManagement.pending.find(
    (item) => item.spaceId === snapshot.spaceId && item.id === snapshot.id,
  );
  const busy = operation?.status === "writing";
  const [onlyChanged, setOnlyChanged] = useState(false);
  const allRef = useRef<HTMLButtonElement>(null);
  const differencesRef = useRef<HTMLButtonElement>(null);
  const diffShortcutRef = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    return () => {
      // A comparison refresh can remove the focused shortcut without changing
      // the selected filter. Move focus before its DOM node is retired.
      if (button.ownerDocument.activeElement === button) allRef.current?.focus({ preventScroll: true });
    };
  }, []);
  const parentId = trail.at(-1)?.id ?? "";
  const snapshotId = snapshot.id;
  const instance = useId();
  const folder = useMemo(
    () => ["backup", userId, space.id, "snapshot-folder", instance, snapshotId, parentId] as const,
    [userId, space.id, instance, snapshotId, parentId],
  );
  const {
    data,
    error: readError,
    isFetching,
    refetch,
  } = useQuery(
    {
      queryKey: folder,
      queryFn: async ({ signal }) => ({ entries: await listSnapshotEntries(snapshotId, parentId, signal), restored }),
      staleTime: Infinity,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
    queryClient,
  );
  const [selectionScope, setSelectionScope] = useState({ folder, restored });
  if (selectionScope.folder !== folder || selectionScope.restored !== restored) {
    setSelectionScope({ folder, restored });
    setSelected(undefined);
  }
  const lastComparison = useRef({ folder, restored });
  useEffect(() => {
    const previous = lastComparison.current;
    lastComparison.current = { folder, restored };
    if (previous.folder !== folder || previous.restored === restored) return;
    // On restoration, refresh the existing folder query. TanStack retains its
    // immutable rows while the new live comparison is in flight.
    void queryClient.cancelQueries({ queryKey: folder, exact: true });
    void refetch();
  }, [folder, restored, queryClient, refetch]);

  // A temporary failure keeps the rows already read; one that will not pass
  // by retrying, or an offline volume, does not.
  const temporary = canRetryBackupRead(readError) && !isVolumeOffline(readError);
  const entries = !readError || temporary ? data?.entries : undefined;
  const compared = !readError && !isFetching && data?.restored === restored;
  const error = !isFetching && readError ? messageOf(readError) : "";
  const changed = compared ? entries?.filter((entry) => entry.change) : undefined;
  const removedCount = changed?.filter((entry) => entry.change === "removed").length ?? 0;
  const modifiedCount = (changed?.length ?? 0) - removedCount;
  const shown = onlyChanged ? changed : entries;

  const open = (entry: SnapshotEntry) => {
    if (entry.kind === "directory") setTrail([...trail, { id: entry.id, name: entry.name }]);
  };
  const openWithFocus = (entry: SnapshotEntry, control: HTMLElement) => {
    if (entry.kind !== "directory") return;
    if (control === control.ownerDocument.activeElement) entriesRef.current?.focus({ preventScroll: true });
    open(entry);
  };
  const navigateFolder = (event: MouseEvent<HTMLButtonElement>, next: Crumb[]) => {
    if (event.currentTarget === event.currentTarget.ownerDocument.activeElement) {
      entriesRef.current?.focus({ preventScroll: true });
    }
    setTrail(next);
  };
  const source = { id: snapshot.id, name: snapshotTitle(snapshot), createdAt: snapshot.createdAt };
  const restoreEntry = (entry: SnapshotEntry) =>
    restore({
      space,
      snapshot: source,
      entry: { id: entry.id, name: entry.name, kind: entry.kind },
      folders: trail.map((crumb) => crumb.name),
    });
  // At the top level everything comes back in a new folder; inside a folder,
  // that folder comes back to where it was.
  const restoreHere = () => {
    const folder = trail.at(-1);
    restore(
      folder
        ? {
            space,
            snapshot: source,
            entry: { id: folder.id, name: folder.name, kind: "directory" },
            folders: trail.slice(0, -1).map((crumb) => crumb.name),
          }
        : {
            space,
            snapshot: source,
            entry: {
              id: "",
              name: restoredSnapshotName(snapshotTitle(snapshot), snapshot.createdAt),
              kind: "directory",
            },
            folders: [],
            whole: true,
          },
    );
  };
  const keep = () => snapshotManagement.run(snapshot, "keep");
  const remove = async () => {
    if (await snapshotManagement.run(snapshot, "delete")) setConfirming(false);
  };

  return (
    <section className={styles.bkBrowser} aria-label={`快照 ${snapshot.name}`} data-vnas-private="快照里的文件">
      <header className={styles.bkBrowserHead}>
        {onBack && (
          <button type="button" className={workspaceStyles.bkIconButton} aria-label="返回快照列表" onClick={onBack}>
            <ArrowLeft />
          </button>
        )}
        <div className={styles.bkBrowserTitle}>
          <h3 tabIndex={-1} ref={headingRef}>
            {snapshot.name}
          </h3>
          <p>
            {formatDateTime(snapshot.createdAt)} · <OriginBadge origin={snapshot.origin} /> ·{" "}
            {formatCount(snapshot.fileCount)} 个文件 · {formatBytes(snapshot.sizeBytes)}
          </p>
        </div>
        <div className={styles.bkBrowserActions}>
          <button
            type="button"
            className={`${workspaceStyles.bkSecondary} ${styles.small} ${workspaceStyles.small}`}
            disabled={busy}
            onClick={restoreHere}
          >
            <ArchiveRestore />
            {trail.length ? "恢复此文件夹" : "全部恢复"}
          </button>
          {manage && snapshot.origin === "scheduled" && (
            <button
              type="button"
              className={`${workspaceStyles.bkSecondary} ${styles.small} ${workspaceStyles.small}`}
              disabled={Boolean(operation)}
              title="转为手动快照，不会再被定时清理"
              onClick={() => void keep()}
            >
              <Pin />
              长期保留
            </button>
          )}
          {manage && (
            <button
              type="button"
              className={`${workspaceStyles.bkSecondary} ${styles.small} ${workspaceStyles.small} ${styles.danger} ${workspaceStyles.danger}`}
              disabled={Boolean(operation)}
              onClick={() => setConfirming(true)}
            >
              <Trash2 />
              删除
            </button>
          )}
        </div>
      </header>
      <div className={styles.bkBrowserBar}>
        <nav className={styles.bkCrumbs} aria-label="快照中的位置">
          <button type="button" disabled={!trail.length} onClick={(event) => navigateFolder(event, [])}>
            <FolderOpen />
            {spaceLabel(space)}
          </button>
          {trail.map((crumb, index) => (
            <span key={crumb.id}>
              <ChevronRight />
              <button
                type="button"
                disabled={index === trail.length - 1}
                onClick={(event) => navigateFolder(event, trail.slice(0, index + 1))}
              >
                {crumb.name}
              </button>
            </span>
          ))}
        </nav>
        <SegmentedRadio
          className={`${styles.small} ${workspaceStyles.small}`}
          label="显示"
          value={onlyChanged ? "different" : "all"}
          onChange={(id) => setOnlyChanged(id === "different")}
          options={[
            { id: "all", label: "全部", ref: allRef },
            {
              id: "different",
              ref: differencesRef,
              label: <>与现在不同{changed ? <span className={styles.bkCount}>{changed.length}</span> : null}</>,
            },
          ]}
        />
      </div>
      {entries && !compared && !onlyChanged && !error && (
        <div className={`${styles.bkLoading} ${styles.inline}`}>
          <Spinner small />
          正在比对快照与现在的空间…
        </div>
      )}
      {changed && changed.length > 0 && !onlyChanged && (
        <p className={styles.bkDiffSummary}>
          与现在的{spaceLabel(space)}相比，这里
          {removedCount > 0 && (
            <>
              <span className={`${styles.bkDiffDot} ${styles.removed}`} />
              {removedCount} 项已不在空间中
            </>
          )}
          {removedCount > 0 && modifiedCount > 0 && "，"}
          {modifiedCount > 0 && (
            <>
              <span className={`${styles.bkDiffDot} ${styles.modified}`} />
              {modifiedCount} 项有改动
            </>
          )}
          <button
            type="button"
            className={`${styles.bkLink} ${workspaceStyles.bkLink}`}
            ref={diffShortcutRef}
            onClick={(event) => {
              if (event.currentTarget.ownerDocument.activeElement === event.currentTarget) {
                differencesRef.current?.focus({ preventScroll: true });
              }
              setOnlyChanged(true);
            }}
          >
            只看这些
          </button>
        </p>
      )}
      <div ref={entriesRef} className={styles.bkEntries} role="grid" aria-label="快照中的文件" tabIndex={-1}>
        <div className={styles.bkEntriesHead} role="row">
          <span role="columnheader">名称</span>
          <span role="columnheader">修改时间</span>
          <span role="columnheader">大小</span>
          <span role="columnheader" className={styles.bkSr}>
            操作
          </span>
        </div>
        {error && (
          <Notice tone="danger">
            <span>{entries ? `未能比对快照与现在的空间。${error}` : error}</span>
            {/* A removed or inaccessible folder does not come back by reading it again. */}
            {canRetryBackupRead(readError) && (
              <button
                type="button"
                className={workspaceStyles.bkLink}
                onClick={(event) => {
                  // Preserve focus only when this retry replaces the focused button.
                  if (event.currentTarget === event.currentTarget.ownerDocument.activeElement) {
                    entriesRef.current?.focus({ preventScroll: true });
                  }
                  void refetch({ cancelRefetch: false });
                }}
              >
                重试读取
              </button>
            )}
          </Notice>
        )}
        {!shown ? (
          !error && (
            <div className={`${styles.bkLoading} ${styles.inline}`}>
              <Spinner small />
              正在读取…
            </div>
          )
        ) : shown.length === 0 ? (
          <p className={styles.bkEntriesEmpty}>
            {onlyChanged ? "这一层与现在的空间相同" : trail.length ? "这个文件夹是空的" : "这份快照里没有文件"}
          </p>
        ) : (
          shown.map((entry) => (
            <div
              key={entry.id}
              role="row"
              aria-selected={selected === entry.id}
              tabIndex={0}
              className={`${styles.bkEntry}${selected === entry.id ? ` ${styles.selected}` : ""}`}
              {...rowGestures({ open: () => open(entry), select: () => setSelected(entry.id) })}
              onKeyDown={(event) => {
                if (event.key === "Enter" && event.target === event.currentTarget)
                  openWithFocus(entry, event.currentTarget);
              }}
            >
              <span role="gridcell" className={styles.bkEntryName}>
                <EntryIcon kind={entry.kind} className={styles.bkEntryIcon} />
                {entry.kind === "directory" ? (
                  <button
                    type="button"
                    className={styles.bkEntryLink}
                    onClick={(event) => {
                      event.stopPropagation();
                      openWithFocus(entry, event.currentTarget);
                    }}
                  >
                    {entry.name}
                  </button>
                ) : (
                  <span>{entry.name}</span>
                )}
                {compared && entry.change && (
                  <span
                    className={`${styles.bkChange} ${styles[entry.change] ?? ""}`}
                    title={changeBadge[entry.change].title}
                  >
                    {changeBadge[entry.change].label}
                  </span>
                )}
              </span>
              <span role="gridcell" className={styles.bkEntryMeta}>
                {entry.modifiedAt ? formatDateTime(entry.modifiedAt) : "—"}
              </span>
              <span role="gridcell" className={styles.bkEntryMeta}>
                {entry.kind === "file" ? formatBytes(entry.sizeBytes) : "文件夹"}
              </span>
              <span role="gridcell" className={styles.bkEntryActions}>
                {entry.kind === "file" && (
                  <a
                    className={workspaceStyles.bkIconButton}
                    href={snapshotDownloadURL(snapshot.id, entry.id)}
                    download={entry.name}
                    aria-label={`下载 ${entry.name}`}
                    title="下载"
                    onClick={(event) => event.stopPropagation()}
                  >
                    <Download />
                  </a>
                )}
                <button
                  type="button"
                  className={workspaceStyles.bkRestoreButton}
                  aria-label={`恢复 ${entry.name}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    restoreEntry(entry);
                  }}
                >
                  <ArchiveRestore />
                  恢复
                </button>
              </span>
            </div>
          ))
        )}
      </div>
      {confirming && (
        <Dialog
          title="删除这份快照？"
          icon={<Trash2 />}
          tone="danger"
          busy={busy}
          onClose={() => setConfirming(false)}
          footer={
            <>
              <button
                type="button"
                className={workspaceStyles.bkSecondary}
                disabled={busy}
                onClick={() => setConfirming(false)}
              >
                取消
              </button>
              <button type="button" className={workspaceStyles.bkDanger} disabled={busy} onClick={() => void remove()}>
                {busy ? (
                  <>
                    <Spinner small />
                    正在删除…
                  </>
                ) : (
                  "删除快照"
                )}
              </button>
            </>
          }
        >
          <p className={workspaceStyles.bkDialogText}>
            “{snapshot.name}”会被永久删除，之后无法再从这份快照找回文件。{spaceLabel(space)}中现有的文件不受影响。
          </p>
        </Dialog>
      )}
    </section>
  );
}
