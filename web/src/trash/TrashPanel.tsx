import { QueryClient, useQuery } from "@tanstack/react-query";
import { ArrowDownWideNarrow, Check, ChevronDown, RefreshCw, RotateCcw, Search, Trash2, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { ContextMenu, DropdownMenu, Tooltip } from "radix-ui";
import {
  type KeyboardEvent,
  type MouseEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { APIError, watchSession } from "../api/client";
import { errorText } from "../api/errorMessages";
import type { RestoredEntry, Space, TrashItem } from "../api.generated";
import { formatShortDay } from "../backup/format";
import { listEntries, listSpaces } from "../files/api";
import { announceRestored, onTrashed } from "../files/changes";
import { formatBytes } from "../lib/bytes";
import { spaceLabel } from "../lib/spaces";
import type { TransferLocation } from "../transfers/api";
import { validateRestoredEntry } from "../trash-restore.validators.generated";
import { useWindowShown } from "../ui/useWindowShown";
import { useToasts } from "../ui/workspace";
import workspaceStyles from "../ui/workspace.module.css";
import { listTrash as listPageTrash, purgePage, restorePage } from "../workspace/api";
import {
  listTrash,
  purgeTrash,
  type RestoreConflict,
  type RestoreReceipt,
  restoreTrash,
  restoreTrashReceipt,
} from "./api";
import { ConflictDialog, PurgeDialog, TakenDialog } from "./dialogs";
import {
  type BatchOutcome,
  type BinItem,
  binPages,
  emptyOutcome,
  expiryOf,
  groupItems,
  locationOf,
  matches,
  messageOf,
  purgeSchedule,
  restoredText,
  restoreSummary,
  sortItems,
  sortLabels,
  type TrashSort,
  workspaceBin,
  workspaceName,
} from "./model";
import { PurgeStrip } from "./PurgeStrip";
import { restoredFolders, useLocationReads } from "./restoreLocation";
import { Checkbox, TrashRow } from "./TrashRow";
import styles from "./trash.module.css";

const isCode = (caught: unknown, code: string) => caught instanceof APIError && caught.code === code;
const typing = (target: EventTarget) => target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;

const purgeRefusals: Readonly<Record<string, number>> = {
  authentication_required: 401,
  csrf_failed: 403,
  forbidden: 403,
  not_allowed_for_vnas: 403,
  workspace_forbidden: 403,
  name_conflict: 409,
  volume_unavailable: 423,
};

// readPages reads the trashed shared workspace pages the account uploaded or
// deleted. The files are listed without them when the workspace cannot be
// read.
async function readPages(workspace: boolean, userId: string, signal: AbortSignal) {
  if (!workspace) return { items: [], error: "" };
  try {
    return { items: binPages(await listPageTrash(signal), userId), error: "" };
  } catch (caught) {
    return { items: [], error: errorText(caught, "workspace") };
  }
}

interface Bin {
  items: BinItem[];
  spaces: Space[];
  pageError: string;
}

async function readBin(workspace: boolean, userId: string, signal: AbortSignal): Promise<Bin> {
  const [files, spaces, pages] = await Promise.all([
    listTrash(signal),
    listSpaces(signal),
    readPages(workspace, userId, signal),
  ]);
  return { items: [...files, ...pages.items], spaces, pageError: pages.error };
}

// TrashPanel lists what the signed-in account deleted, and the shared
// workspace pages it uploaded or deleted: how much the recycle bin holds and
// when it lets go of it, then the items, each with where it goes back to,
// its size, when it was deleted and how long it stays
// (docs/specs/basic-storage-and-sharing.md). One click restores an item to
// where it came from; a selection is restored or deleted from the bar that
// rises at the bottom.
interface TrashPanelProps {
  // workspace is whether the account uses 共享工作区.
  workspace: boolean;
  userId: string;
  onShowInFiles: (location: TransferLocation) => void;
  onOpenWorkspace: () => void;
}

export function TrashPanel(props: TrashPanelProps) {
  const visit = useMemo(() => ({ userId: props.userId }), [props.userId]);
  const latest = useRef(visit);
  useLayoutEffect(() => {
    latest.current = visit;
  }, [visit]);
  return <AccountTrashPanel key={visit.userId} {...props} sameAccount={() => latest.current === visit} />;
}

function AccountTrashPanel({
  workspace,
  userId,
  onShowInFiles,
  onOpenWorkspace,
  sameAccount,
}: TrashPanelProps & { sameAccount: () => boolean }) {
  // The list is a query (TanStack Query, #271) that lasts as long as this
  // window. The NAS's own screen reads it with the network cable out too.
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false, networkMode: "always" } },
      }),
  );
  const root = useRef<HTMLDivElement>(null);
  const shown = useWindowShown(root);
  const bin = useQuery(
    {
      // A minimized window reads nothing. Shown again, it reads once, which
      // also finds what was deleted over SMB meanwhile.
      enabled: shown,
      queryKey: ["trash", userId, workspace],
      queryFn: ({ signal }) => readBin(workspace, userId, signal),
      // Once the desktop knows that the account uses 共享工作区, the pages are
      // read too. That read starts from the files listed so far, so they stay
      // when it fails; placeholderData would drop them.
      initialData: () => {
        const previous = client.getQueryData<Bin>(["trash", userId, !workspace]);
        if (!previous || workspace) return previous;
        return { ...previous, items: previous.items.filter((item) => item.kind !== "page"), pageError: "" };
      },
    },
    client,
  );
  // What 文件管理 and 备份中心 put in the bin appears while this window is
  // open. A batch reports every item, and each read goes through all the
  // deleted files, so one read follows the last of them.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = onTrashed(() => {
      clearTimeout(timer);
      timer = setTimeout(() => void client.invalidateQueries(), 400);
    });
    return () => {
      stop();
      clearTimeout(timer);
    };
  }, [client]);
  const items = bin.data?.items;
  const spaces = useMemo(() => bin.data?.spaces ?? [], [bin.data]);
  // A denied refresh can leave the list on screen, but it is no longer
  // enough to authorize a new Show in Files. A transient error doesn't say that.
  const denied = bin.error instanceof APIError && (bin.error.status === 401 || bin.error.status === 403);
  const navigableSpaces = useMemo(() => (denied ? [] : spaces.filter((space) => !space.viewing)), [denied, spaces]);
  const spaceScope = JSON.stringify(navigableSpaces.map(({ id, kind }) => [id, kind]).sort());
  const locationReads = useLocationReads(root, shown, spaceScope);
  const currentSpaces = useRef(navigableSpaces);
  useLayoutEffect(() => {
    currentSpaces.current = navigableSpaces;
  }, [navigableSpaces]);
  const error = bin.error ? messageOf(bin.error) : "";
  const pageError = bin.data?.pageError ?? "";
  const loading = bin.isFetching;
  const refresh = () => void bin.refetch();
  const [sort, setSort] = useState<TrashSort>("deleted");
  const [query, setQuery] = useState("");
  const [spaceFilter, setSpaceFilter] = useState("");
  const [purgeDay, setPurgeDay] = useState<number>();
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  // restoring are the items a single click is putting back right now.
  const [restoring, setRestoring] = useState<ReadonlySet<string>>(new Set());
  // taken is the item whose name was found taken where it goes back.
  const [taken, setTaken] = useState<TrashItem>();
  const [purging, setPurging] = useState<{ items: BinItem[]; everything: boolean }>();
  // conflicts are the items of a selection whose name was taken where they
  // go back, waiting for the user to say what to do with them.
  const [conflicts, setConflicts] = useState<{ items: TrashItem[]; outcome: BatchOutcome }>();
  const [progress, setProgress] = useState<{ label: string; done: number; total: number }>();
  // menuItem is the item the right-click menu was opened on.
  const [menuItem, setMenuItem] = useState<BinItem>();
  const { toast, element: toasts } = useToasts(styles.trToasts);
  // anchor is the item last picked, where a Shift-click's range starts.
  const anchor = useRef("");
  // Buttons are disabled while a batch runs, which drops focus to the page;
  // the panel takes it back so Escape and Tab keep working.
  const refocus = () => {
    if (!root.current?.contains(document.activeElement)) root.current?.focus({ preventScroll: true });
  };
  // The same after the dialog for taken names closes with the focus in it.
  const refocusAfterConflicts = useRef(false);

  useEffect(() => {
    if (conflicts || !refocusAfterConflicts.current) return;
    refocusAfterConflicts.current = false;
    if (!root.current?.contains(document.activeElement)) root.current?.focus({ preventScroll: true });
  }, [conflicts]);

  const all = useMemo(() => items ?? [], [items]);
  // What left the list is no longer picked, should it come back.
  const [listed, setListed] = useState(all);
  if (listed !== all) {
    setListed(all);
    const ids = new Set(all.map((item) => item.id));
    const kept = [...selected].filter((id) => ids.has(id));
    if (kept.length < selected.size) setSelected(new Set(kept));
  }
  if (!workspace) {
    if (spaceFilter === workspaceBin) setSpaceFilter("");
    if (menuItem?.kind === "page") setMenuItem(undefined);
    if (purging?.items.some((item) => item.kind === "page")) setPurging(undefined);
  }
  const spaceOf = useCallback((item: BinItem) => spaces.find((space) => space.id === item.spaceId), [spaces]);
  const schedule = useMemo(() => purgeSchedule(all), [all]);
  // A day whose items are all gone no longer filters.
  const day = purgeDay !== undefined && schedule[purgeDay]?.count ? purgeDay : undefined;
  const visible = useMemo(
    () =>
      sortItems(
        all.filter((item) => matches(item, spaceFilter, query, day)),
        sort,
      ),
    [all, spaceFilter, query, day, sort],
  );
  const groups = useMemo(() => groupItems(visible, sort), [visible, sort]);
  const [total, unit] = formatBytes(all.reduce((sum, item) => sum + item.sizeBytes, 0)).split(" ");
  const soon = all.filter((item) => expiryOf(item).tone !== "calm").length;
  // bins are the spaces, and 共享工作区, that the items came from.
  const bins = [
    ...spaces
      .filter((space) => all.some((item) => item.spaceId === space.id))
      .map((space) => ({ id: space.id, label: spaceLabel(space) })),
    ...(all.some((item) => item.kind === "page") ? [{ id: workspaceBin, label: workspaceName }] : []),
  ];
  const chosen = visible.filter((item) => selected.has(item.id));
  const allChosen = visible.length > 0 && chosen.length === visible.length;
  const busy = Boolean(progress);
  const filtered = Boolean(query.trim() || spaceFilter || day !== undefined);

  // Forget known departures. Re-read only when that does not settle the
  // list: a restore replaced a file, a purge receipt was lost, a read is
  // pending or failed, or the same item was moved to the bin again.
  const forget = async (gone: BinItem[], reread = false) => {
    const removed = new Map(gone.map((item) => [item.id, item.deletedAt]));
    const unsettled = client
      .getQueryCache()
      .findAll()
      .some(
        ({ state }) =>
          state.fetchStatus !== "idle" ||
          state.status === "error" ||
          (state.data as Bin | undefined)?.items.some(
            (item) => removed.has(item.id) && removed.get(item.id) !== item.deletedAt,
          ),
      );
    await client.cancelQueries();
    client.setQueriesData<Bin>(
      {},
      (current) =>
        current && { ...current, items: current.items.filter((item) => removed.get(item.id) !== item.deletedAt) },
    );
    if (reread || unsettled) await client.invalidateQueries();
  };
  // toggle picks or drops an item; with Shift, it picks every item from the
  // one picked last to this one.
  const toggle = (item: BinItem, range = false) => {
    const from = visible.findIndex((candidate) => candidate.id === anchor.current);
    const to = visible.indexOf(item);
    anchor.current = item.id;
    setSelected((current) => {
      const next = new Set(current);
      if (range && from >= 0)
        for (const between of visible.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(between.id);
      else if (!next.delete(item.id)) next.add(item.id);
      return next;
    });
  };
  const chooseAll = () => setSelected(new Set(visible.map((item) => item.id)));
  const clearFilters = () => {
    setQuery("");
    setSpaceFilter("");
    setPurgeDay(undefined);
  };

  // Before restoring, the original path is only a name trail. Preserve the
  // original-location link's usual nearest-existing-folder behavior.
  const showOrigin = async (space: Space | undefined, folders: string[]) => {
    if (!space) return;
    const read = locationReads.begin();
    if (!read) return;
    const trail: TransferLocation["folders"] = [];
    try {
      for (const name of folders) {
        const match = (await listEntries(space.id, trail.at(-1)?.id ?? "", read.signal)).find(
          (entry) => entry.kind === "directory" && entry.name === name,
        );
        if (!read.current()) return;
        if (!match) break;
        trail.push({ id: match.id, name: match.name });
      }
    } catch {
      // Open what was found; the file manager reports what it cannot list.
    }
    if (read.current()) onShowInFiles({ spaceId: space.id, spaceKind: space.kind, folders: trail });
  };
  const openOrigin = (item: BinItem) =>
    item.kind === "page" ? onOpenWorkspace() : void showOrigin(spaceOf(item), locationOf(item, spaceOf(item)).folders);

  const restoreSpace = (spaceId: string) => currentSpaces.current.find((space) => space.id === spaceId);
  const showRestored = async (restored: RestoredEntry, originalPath: string, tryAgain = true) => {
    const read = locationReads.begin();
    if (!read) return;
    const space = restoreSpace(restored.spaceId);
    const unavailable = (retry = false) =>
      toast(
        "无法确认恢复位置，未打开文件管理",
        "error",
        retry && tryAgain
          ? { label: "重新查找位置", run: () => void showRestored(restored, originalPath, false) }
          : undefined,
      );
    if (!space) {
      unavailable();
      return;
    }
    // The service omits parentId for the root. It has no breadcrumb to look up.
    const parentId = restored.parentId ?? "";
    const scoped = { ...read, current: () => read.current() && restoreSpace(space.id)?.kind === space.kind };
    let folders: TransferLocation["folders"] | undefined;
    let interrupted = false;
    try {
      folders = parentId ? await restoredFolders(restored, parentId, originalPath, scoped) : [];
    } catch (caught) {
      // An interrupted read can be retried, but does not show where to open.
      interrupted = caught instanceof APIError && (caught.code === "network_error" || caught.status >= 500);
    }
    if (!read.current()) return;
    if (!folders || !scoped.current()) {
      unavailable(interrupted && scoped.current());
      return;
    }
    onShowInFiles({ spaceId: space.id, spaceKind: space.kind, folders });
  };

  const restoredOne = (
    item: TrashItem,
    { entry: restored, status }: RestoreReceipt,
    asked: string,
    choice: RestoreConflict,
  ) => {
    if (!sameAccount() || !locationReads.sameSession()) return;
    const confirmed =
      status === 200 &&
      restored &&
      validateRestoredEntry(restored) &&
      restored.name &&
      restored.id &&
      restored.id === item.entryId &&
      restored.spaceId === item.spaceId &&
      restored.kind === item.kind
        ? restored
        : undefined;

    // The matching Files window must refresh even if Trash closed while
    // the restore was in progress, but only in the same account/session.
    if (confirmed) announceRestored(confirmed.spaceId);
    if (!locationReads.current()) return;
    if (!confirmed) {
      // A damaged or unrelated receipt doesn't establish the destination.
      // Re-read the bin without repeating the write.
      void forget([item], true);
      toast("恢复结果未确认，请核对回收站", "error");
      return;
    }
    void forget([item], confirmed.replaced);
    const space = restoreSpace(confirmed.spaceId);
    if (!space) {
      toast(restoredText(confirmed, asked, "", choice) + "，无法确认恢复位置", "success");
      return;
    }
    const location = spaceLabel(space) + (confirmed.parentId ? "" : "根目录");
    toast(restoredText(confirmed, asked, location, choice), "success", {
      label: "打开恢复目录",
      run: () => void showRestored(confirmed, item.originalPath),
    });
  };

  // restoreOne puts an item back where it came from at once; only a name
  // taken there asks what to do. A page goes back to 共享工作区, where no
  // name is taken.
  const restoreOne = async (item: BinItem) => {
    setRestoring((current) => new Set(current).add(item.id));
    try {
      if (item.kind === "page") {
        await restorePage(item.page.id);
        void forget([item]);
        toast(`已恢复“${item.name}”到 ${workspaceName}`, "success", { label: "打开共享工作区", run: onOpenWorkspace });
      } else restoredOne(item, await restoreTrashReceipt(item.id, item.name, "ask"), item.name, "ask");
    } catch (caught) {
      if (item.kind !== "page" && isCode(caught, "name_conflict")) setTaken(item);
      else {
        if (isCode(caught, "not_found")) void forget([item]);
        toast(messageOf(caught, item), "error");
      }
    } finally {
      setRestoring((current) => new Set([...current].filter((id) => id !== item.id)));
    }
  };

  // restoreBatch puts each item back where it came from, under its own name.
  // With "ask", the items whose name is taken there are returned for the
  // user to decide; a folder is never replaced and keeps both instead.
  const restoreBatch = async (batch: BinItem[], choice: RestoreConflict, outcome: BatchOutcome) => {
    const conflicting: TrashItem[] = [];
    for (const [index, item] of batch.entries()) {
      setProgress({ label: "正在恢复", done: index, total: batch.length });
      try {
        if (item.kind === "page") {
          await restorePage(item.page.id);
          outcome.done.push(item);
          continue;
        }
        const restored = await restoreTrash(
          item.id,
          item.name,
          choice === "replace" && item.kind === "directory" ? "rename" : choice,
        );
        outcome.done.push(item);
        if (restored.replaced) outcome.replaced += 1;
        else if (restored.name !== item.name) outcome.renamed += 1;
      } catch (caught) {
        if (item.kind !== "page" && choice === "ask" && isCode(caught, "name_conflict")) conflicting.push(item);
        else if (isCode(caught, "not_found")) outcome.gone.push(item);
        else outcome.failed.push(messageOf(caught, item));
      }
    }
    setProgress(undefined);
    refocus();
    void forget([...outcome.done, ...outcome.gone], outcome.replaced > 0);
    return conflicting;
  };

  const finishBatch = (outcome: BatchOutcome) => {
    setSelected(new Set(outcome.skipped.map((item) => item.id)));
    const summary = restoreSummary(outcome);
    toast(summary.text, summary.tone);
  };

  const restoreItems = async (batch: BinItem[]) => {
    const outcome = emptyOutcome();
    const conflicting = await restoreBatch(batch, "ask", outcome);
    if (conflicting.length) setConflicts({ items: conflicting, outcome });
    else finishBatch(outcome);
  };

  const resolveConflicts = async (choice: RestoreConflict | "skip") => {
    if (!conflicts) return;
    const { items: conflicting, outcome } = conflicts;
    refocusAfterConflicts.current = true;
    setConflicts(undefined);
    if (choice === "skip") outcome.skipped.push(...conflicting);
    else await restoreBatch(conflicting, choice, outcome);
    finishBatch(outcome);
  };

  const purgeItems = async (batch: BinItem[]) => {
    const stillSignedIn = watchSession();
    const confirmed: BinItem[] = [];
    const gone: BinItem[] = [];
    let stopped: { text: string; unconfirmed: boolean; remaining: number } | undefined;
    for (const [index, item] of batch.entries()) {
      if (!stillSignedIn()) break;
      if (root.current) setProgress({ label: "正在永久删除", done: index, total: batch.length });
      try {
        await (item.kind === "page" ? purgePage(item.page.id) : purgeTrash(item.id));
        confirmed.push(item);
      } catch (caught) {
        if (caught instanceof APIError && caught.status === 404 && caught.code === "not_found") {
          gone.push(item);
          continue;
        }
        const refused = caught instanceof APIError && purgeRefusals[caught.code] === caught.status;
        stopped = {
          text: refused
            ? `无法永久删除“${item.name}”：${messageOf(caught, item)}`
            : `“${item.name}”的永久删除结果未确认，请核对回收站`,
          unconfirmed: !refused,
          remaining: batch.length - index - 1,
        };
        break;
      }
    }
    if (!root.current) return;
    setProgress(undefined);
    setPurging(undefined);
    if (!stillSignedIn()) return;
    refocus();
    // The fresh list can show where things stand, but cannot prove which
    // request made an item leave. Never repeat the unconfirmed DELETE.
    void forget([...confirmed, ...gone], stopped?.unconfirmed);
    const parts: string[] = [];
    if (confirmed.length)
      parts.push(batch.length === 1 ? `已永久删除“${confirmed[0].name}”` : `已永久删除 ${confirmed.length} 项`);
    if (gone.length) parts.push(batch.length === 1 ? `“${gone[0].name}”已不在回收站` : `${gone.length} 项已不在回收站`);
    if (stopped) {
      parts.push(stopped.text);
      if (stopped.remaining) parts.push(`另有 ${stopped.remaining} 项未尝试`);
    }
    toast(parts.join("；"), stopped || gone.length ? "error" : "success");
  };

  const keyDown = (event: KeyboardEvent) => {
    if (taken || purging || conflicts || busy || typing(event.target)) return;
    if (event.key === "Escape" && selected.size) setSelected(new Set());
    else if (event.key === "a" && (event.ctrlKey || event.metaKey) && visible.length) {
      event.preventDefault();
      chooseAll();
    } else if (event.key === "Delete" && chosen.length) setPurging({ items: chosen, everything: false });
  };

  // The menu acts on the whole selection when it opens on one of its items.
  const openMenu = (event: MouseEvent) => {
    const id = (event.target as HTMLElement).closest<HTMLElement>("[data-item]")?.dataset.item;
    setMenuItem(visible.find((item) => item.id === id));
  };
  const menuItems = menuItem && selected.has(menuItem.id) && chosen.length > 1 ? chosen : menuItem ? [menuItem] : [];
  const menuOrigin = menuItem && (menuItem.kind === "page" || !menuItem.originalGone) ? menuItem : undefined;

  const selecting = chosen.length > 0 || busy;
  return (
    <Tooltip.Provider delayDuration={120} skipDelayDuration={300}>
      <div
        ref={root}
        className={`${workspaceStyles.bkApp} ${styles.trApp}`}
        data-selecting={selecting || undefined}
        tabIndex={-1}
        onKeyDown={keyDown}
      >
        <div className={styles.trScroll}>
          {all.length > 0 && (
            <header className={styles.trSummary}>
              <div className={styles.trTotal} aria-label="回收站概况">
                <strong>
                  {total}
                  {unit && <small> {unit}</small>}
                </strong>
                <p>
                  <span>{all.length} 项</span>
                  {soon > 0 && (
                    <button type="button" onClick={() => setSort("expiry")}>
                      {soon} 项将在 7 天内清理
                    </button>
                  )}
                </p>
              </div>
              <PurgeStrip days={schedule} selected={day} onSelect={setPurgeDay} />
            </header>
          )}

          <section className={styles.trSheet} aria-label={items ? "回收站项目" : undefined}>
            {items === undefined ? (
              error ? (
                <div className={styles.trEmpty} role="alert">
                  <strong>无法读取回收站</strong>
                  <p>{error}</p>
                  <button
                    type="button"
                    className={`${styles.trBtn} ${styles.outline}`}
                    disabled={loading}
                    onClick={refresh}
                  >
                    重试
                  </button>
                </div>
              ) : (
                <Skeleton />
              )
            ) : (
              <>
                <div className={styles.trBar}>
                  {visible.length > 0 && (
                    <Checkbox
                      checked={allChosen}
                      mixed={chosen.length > 0 && !allChosen}
                      disabled={busy}
                      label={allChosen ? "取消全选" : "全选"}
                      onChange={() => (allChosen ? setSelected(new Set()) : chooseAll())}
                    />
                  )}
                  {bins.length > 1 && (
                    <div className={styles.trTabs} role="radiogroup" aria-label="位置">
                      <button type="button" role="radio" aria-checked={!spaceFilter} onClick={() => setSpaceFilter("")}>
                        全部
                        <span aria-hidden="true">{all.length}</span>
                      </button>
                      {bins.map((bin) => (
                        <button
                          key={bin.id}
                          type="button"
                          role="radio"
                          aria-checked={spaceFilter === bin.id}
                          onClick={() => setSpaceFilter(bin.id)}
                        >
                          {bin.label}
                          <span aria-hidden="true">{all.filter((item) => item.spaceId === bin.id).length}</span>
                        </button>
                      ))}
                    </div>
                  )}
                  {day !== undefined && (
                    <button
                      type="button"
                      className={styles.trChip}
                      title="取消筛选"
                      onClick={() => setPurgeDay(undefined)}
                    >
                      {formatShortDay(schedule[day].date)}清理
                      <X />
                    </button>
                  )}
                  <span className={styles.trGap} />
                  {all.length > 0 && (
                    <>
                      <label className={styles.trSearch}>
                        <Search />
                        <input
                          type="search"
                          placeholder="搜索"
                          aria-label="搜索回收站"
                          value={query}
                          onChange={(event) => setQuery(event.target.value)}
                        />
                      </label>
                      <DropdownMenu.Root modal={false}>
                        <DropdownMenu.Trigger className={`${styles.trBtn} ${styles.quiet}`} aria-label="排序">
                          <ArrowDownWideNarrow />
                          <span>{sortLabels[sort]}</span>
                          <ChevronDown className={styles.trCaret} />
                        </DropdownMenu.Trigger>
                        <DropdownMenu.Portal>
                          <DropdownMenu.Content
                            className={`${styles.trFloat} ${styles.trMenu}`}
                            align="end"
                            sideOffset={6}
                          >
                            <DropdownMenu.RadioGroup
                              value={sort}
                              onValueChange={(value) => setSort(value as TrashSort)}
                            >
                              {(Object.keys(sortLabels) as TrashSort[]).map((key) => (
                                <DropdownMenu.RadioItem key={key} value={key} className={styles.trMenuItem}>
                                  {sortLabels[key]}
                                  <DropdownMenu.ItemIndicator>
                                    <Check />
                                  </DropdownMenu.ItemIndicator>
                                </DropdownMenu.RadioItem>
                              ))}
                            </DropdownMenu.RadioGroup>
                          </DropdownMenu.Content>
                        </DropdownMenu.Portal>
                      </DropdownMenu.Root>
                    </>
                  )}
                  <button
                    type="button"
                    className={`${styles.trBtn} ${styles.quiet} ${styles.icon}`}
                    aria-label="刷新"
                    title="刷新"
                    disabled={loading || busy}
                    onClick={refresh}
                  >
                    <RefreshCw className={loading ? styles.trSpin : ""} />
                  </button>
                  <button
                    type="button"
                    className={`${styles.trBtn} ${styles.quiet} ${styles.risky}`}
                    disabled={!all.length || busy}
                    onClick={() => setPurging({ items: all, everything: true })}
                  >
                    清空回收站
                  </button>
                </div>

                {error && (
                  <p className={styles.trError} role="alert">
                    {error}
                  </p>
                )}
                {pageError && (
                  <p className={styles.trError} role="alert">
                    无法读取共享工作区的页面：{pageError}
                  </p>
                )}

                {all.length === 0 ? (
                  // A pending or failed read is not an empty bin, including the page portion.
                  !loading &&
                  !error &&
                  !pageError && (
                    <div className={styles.trEmpty}>
                      <EmptyBin />
                      <strong>回收站是空的</strong>
                      <p>
                        {workspace
                          ? "删除的文件、文件夹和共享工作区的页面会先放在这里，到期前可以恢复。"
                          : "删除的文件和文件夹会先放在这里，到期前可以恢复。"}
                      </p>
                    </div>
                  )
                ) : visible.length === 0 ? (
                  <div className={styles.trEmpty}>
                    <strong>没有匹配的项目</strong>
                    <button type="button" className={`${styles.trBtn} ${styles.outline}`} onClick={clearFilters}>
                      清除筛选
                    </button>
                  </div>
                ) : (
                  <ContextMenu.Root key={String(workspace)} modal={false}>
                    <ContextMenu.Trigger asChild disabled={busy}>
                      <div className={styles.trList} onContextMenuCapture={openMenu}>
                        {groups.map((group) => (
                          <section key={group.key} className={styles.trGroup} aria-label={group.label || undefined}>
                            {group.label && (
                              <h3>
                                {group.label}
                                <span>{group.items.length} 项</span>
                              </h3>
                            )}
                            <ul>
                              <AnimatePresence initial={false}>
                                {group.items.map((item) => (
                                  <TrashRow
                                    key={item.id}
                                    item={item}
                                    space={spaceOf(item)}
                                    timeOnly={sort === "deleted"}
                                    selected={selected.has(item.id)}
                                    restoring={restoring.has(item.id)}
                                    disabled={busy}
                                    onToggle={(range) => toggle(item, range)}
                                    onRestore={() => void restoreOne(item)}
                                    onPurge={() => setPurging({ items: [item], everything: false })}
                                    onOpenOrigin={() => openOrigin(item)}
                                  />
                                ))}
                              </AnimatePresence>
                            </ul>
                          </section>
                        ))}
                        {filtered && (
                          <p className={styles.trListEnd}>
                            显示 {visible.length} / {all.length} 项
                            <button type="button" onClick={clearFilters}>
                              清除筛选
                            </button>
                          </p>
                        )}
                      </div>
                    </ContextMenu.Trigger>
                    <ContextMenu.Portal>
                      <ContextMenu.Content className={`${styles.trFloat} ${styles.trMenu}`}>
                        {menuItem ? (
                          <>
                            <ContextMenu.Item
                              className={styles.trMenuItem}
                              onSelect={() =>
                                menuItems.length > 1 ? void restoreItems(menuItems) : void restoreOne(menuItem)
                              }
                            >
                              {menuItems.length > 1 ? `恢复 ${menuItems.length} 项` : "恢复"}
                            </ContextMenu.Item>
                            {menuItems.length === 1 && (
                              <>
                                <ContextMenu.Item
                                  className={styles.trMenuItem}
                                  disabled={!menuOrigin}
                                  onSelect={() => menuOrigin && openOrigin(menuOrigin)}
                                >
                                  打开原位置
                                </ContextMenu.Item>
                                <ContextMenu.Item className={styles.trMenuItem} onSelect={() => toggle(menuItem)}>
                                  {selected.has(menuItem.id) ? "取消选择" : "选择"}
                                </ContextMenu.Item>
                              </>
                            )}
                            <ContextMenu.Separator className={styles.trMenuLine} />
                            <ContextMenu.Item
                              className={`${styles.trMenuItem} ${styles.risky}`}
                              onSelect={() => setPurging({ items: menuItems, everything: false })}
                            >
                              {menuItems.length > 1 ? `永久删除 ${menuItems.length} 项` : "永久删除"}
                            </ContextMenu.Item>
                          </>
                        ) : (
                          <>
                            <ContextMenu.Item className={styles.trMenuItem} onSelect={chooseAll}>
                              全选
                            </ContextMenu.Item>
                            <ContextMenu.Item className={styles.trMenuItem} onSelect={refresh}>
                              刷新
                            </ContextMenu.Item>
                          </>
                        )}
                      </ContextMenu.Content>
                    </ContextMenu.Portal>
                  </ContextMenu.Root>
                )}
              </>
            )}
          </section>
        </div>

        <AnimatePresence>
          {selecting && (
            <motion.div
              className={styles.trIsland}
              role="toolbar"
              aria-label="所选项目的操作"
              style={{ x: "-50%" }}
              initial={{ y: 28, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: 28, opacity: 0 }}
              transition={{ type: "spring", stiffness: 520, damping: 38 }}
            >
              {progress ? (
                <>
                  <span className={styles.trProgress} role="status">
                    <span className={styles.trSpinner} aria-hidden="true" />
                    {progress.label} {progress.done + 1}/{progress.total}…
                  </span>
                  <i style={{ width: `${((progress.done + 1) / progress.total) * 100}%` }} />
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className={styles.icon}
                    aria-label="取消选择"
                    title="取消选择 (Esc)"
                    onClick={() => setSelected(new Set())}
                  >
                    <X />
                  </button>
                  <strong>已选 {chosen.length} 项</strong>
                  <span>{formatBytes(chosen.reduce((sum, item) => sum + item.sizeBytes, 0))}</span>
                  <hr />
                  <button type="button" className={styles.solid} onClick={() => void restoreItems(chosen)}>
                    <RotateCcw />
                    恢复
                  </button>
                  <button
                    type="button"
                    className={styles.risky}
                    onClick={() => setPurging({ items: chosen, everything: false })}
                  >
                    <Trash2 />
                    永久删除
                  </button>
                </>
              )}
            </motion.div>
          )}
        </AnimatePresence>

        {taken && (
          <TakenDialog
            item={taken}
            location={locationOf(taken, spaceOf(taken)).text}
            onClose={() => setTaken(undefined)}
            onGone={(message) => {
              setTaken(undefined);
              void forget([taken]);
              toast(message, "error");
            }}
            onRestored={(receipt, asked, choice) => {
              setTaken(undefined);
              restoredOne(taken, receipt, asked, choice);
            }}
          />
        )}
        {conflicts && (
          <ConflictDialog
            items={conflicts.items}
            locate={(item) => locationOf(item, spaceOf(item)).text}
            onChoose={(choice) => void resolveConflicts(choice)}
          />
        )}
        {purging && (
          <PurgeDialog
            items={purging.items}
            everything={purging.everything}
            busy={busy}
            onClose={() => setPurging(undefined)}
            onConfirm={() => void purgeItems(purging.items)}
          />
        )}
        {toasts}
      </div>
    </Tooltip.Provider>
  );
}

// Skeleton stands in for the list while the recycle bin is read.
function Skeleton() {
  return (
    <div className={styles.trSkeleton} role="status" aria-label="正在读取回收站">
      {["a", "b", "c", "d", "e", "f"].map((row) => (
        <div key={row}>
          <i />
          <span>
            <i />
            <i />
          </span>
          <i />
        </div>
      ))}
    </div>
  );
}

function EmptyBin() {
  return (
    <svg className={styles.trEmptyArt} viewBox="0 0 96 96" aria-hidden="true">
      <path d="M30 34h36l-2.6 38.2a6 6 0 0 1-6 5.8H38.6a6 6 0 0 1-6-5.8z" />
      <path d="M24 34h48M40 34v-5a4 4 0 0 1 4-4h8a4 4 0 0 1 4 4v5M42 46v20M54 46v20" />
      <path d="M74 14v8M70 18h8M18 52v6M15 55h6" />
    </svg>
  );
}
