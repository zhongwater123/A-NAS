import { useQuery, useQueryClient } from "@tanstack/react-query";
import { PlugZap, Plus, Search, Trash2, Upload, Users } from "lucide-react";
import { type DragEvent, useCallback, useMemo, useRef, useState } from "react";

import { APIError, watchSession } from "../api/client";
import { errorText } from "../api/errorMessages";
import { carriesFiles } from "../lib/pickedFiles";
import { relativeTime } from "../lib/time";
import { PersonAvatar } from "../people/PersonAvatar";
import { person, usePeople } from "../people/people";
import { useToasts } from "../ui/feedback";
import { RowMenu } from "../ui/RowMenu";
import { useWindowShown } from "../ui/useWindowShown";
import { validateWorkspacePage, validateWorkspacePageList } from "../workspace.validators.generated";
import {
  createPage,
  deletePage,
  fileURL,
  getPageForVersionConflict,
  readPageList,
  renamePage,
  restorePage,
  saveVersion,
  tabName,
  tabURL,
  type WorkspacePageSummary,
} from "./api";
import { ConnectAgent } from "./ConnectAgent";
import { type Kit, useWorkspaceDialogs } from "./kit";
import { Members } from "./Members";
import { Presence } from "./Presence";
import { acceptHTML, Failed, HTMLPicker, readPage } from "./parts";
import { WorkspaceQueries } from "./queries";
import { Thumb } from "./Thumb";
import { Trash } from "./Trash";
import { savedText } from "./words";
import styles from "./workspace.module.css";

export const pagesKey = ["workspace", "pages"] as const;

// WorkspacePanel is the 共享工作区 window (docs/specs/shared-workspace.md):
// the shared pages as a wall of sheets, each showing its page as it looks
// and opening it in a browser tab of its own (PageTab). A member uploads a
// page by choosing or dropping an HTML file, manages pages from their sheets
// and connects their own agent here; administrators choose who may use it.
export function WorkspacePanel({ userId, admin }: { userId: string; admin: boolean }) {
  return (
    <WorkspaceQueries key={userId} className={styles.wsApp}>
      <Workspace userId={userId} admin={admin} />
    </WorkspaceQueries>
  );
}

// openPage opens a page's tab, or returns to it when it is open. Not
// noopener: a browser then makes a new tab for every click, whatever its
// name. The tab itself lets go of the desktop as it loads (tab.tsx).
const openPage = (pageId: string) => window.open(tabURL(pageId), tabName(pageId));

// fileAtFault tells whether the service refused an upload for the file
// itself (unreadable, too large, not a page it takes), so that the next file
// may still go.
const fileAtFault = (error: unknown) =>
  error instanceof APIError && (error.status === 400 || error.status === 413 || error.status === 422);

function creationUnconfirmed(error: unknown) {
  if (!(error instanceof APIError)) return true;
  if (error.status === 507 && error.code === "insufficient_storage") return false;
  return error.status < 400 || error.status === 408 || error.status >= 500;
}

function Workspace({ userId, admin }: { userId: string; admin: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  const shown = useWindowShown(root);
  const { toast, element: toasts } = useToasts();
  const current = useCallback(() => root.current !== null, []);
  const { confirm, prompt, dialog } = useWorkspaceDialogs(current);
  const kit = useMemo<Kit>(() => ({ toast, confirm, prompt, current }), [toast, confirm, prompt, current]);
  // A page's operation belongs to the window, even if a filter temporarily
  // removes its card. Claim synchronously before reading a file or asking.
  const pageOwners = useRef(new Set<string>());
  const [busyPages, setBusyPages] = useState<ReadonlySet<string>>(new Set());
  const claimPage = (id: string) => {
    if (!current() || pageOwners.current.has(id)) return undefined;
    pageOwners.current.add(id);
    setBusyPages(new Set(pageOwners.current));
    return () => {
      pageOwners.current.delete(id);
      if (current()) setBusyPages(new Set(pageOwners.current));
    };
  };
  const queries = useQueryClient();
  const list = useQuery({
    queryKey: pagesKey,
    queryFn: async ({ signal }) => {
      const result = await readPageList(signal);
      if (!validateWorkspacePageList(result)) throw new APIError(200, "malformed_response");
      return result.items;
    },
    refetchInterval: shown ? 10_000 : false,
    refetchIntervalInBackground: false,
  });
  const pages = list.data ?? [];
  // The search narrows the wall to the pages whose title has the words.
  const [query, setQuery] = useState("");
  const wanted = query.trim().toLowerCase();
  const found = wanted ? pages.filter((page) => page.title.toLowerCase().includes(wanted)) : pages;
  const [dialogOpen, setDialogOpen] = useState<"connect" | "members" | "trash">();
  const [uploading, setUploading] = useState(false);
  const [dropping, setDropping] = useState(false);
  // entered lists the window's parts a dragged file entered and has not left:
  // the drag leaves the window, or is given up, when none is left. A part
  // taken off the page under the file (a sheet's placeholder as its picture
  // loads, a toast going) never says it left, so only parts still on the
  // page count, as in react-dropzone; a count would stay at one.
  const entered = useRef<EventTarget[]>([]);
  const picker = useRef<HTMLInputElement>(null);
  const refresh = () => void queries.invalidateQueries({ queryKey: pagesKey });
  const retryList = () => void list.refetch({ cancelRefetch: false });

  // queue holds the files waiting to become pages; sending is whether a
  // batch is on its way.
  const queue = useRef<File[]>([]);
  const sending = useRef(false);

  // Each file is a page of its own, uploaded in turn. A batch ends in one
  // toast for the confirmed pages, one for the rejected/unsent files, and
  // a notice if a receipt was inconclusive: a toast apiece would push the first ones out of the
  // window's three before they could be read. Files chosen or dropped while a
  // batch is on its way join it, so that two batches do not crowd each
  // other's toasts out and the button says 正在上传… until the last page. A
  // tab opens only from the member's click, so a single new page offers one.
  const upload = async (files: File[]) => {
    queue.current.push(...files);
    if (sending.current) return;
    sending.current = true;
    setUploading(true);
    const sameSession = watchSession();
    const current = () => root.current !== null && sameSession();
    const uploaded = new Map<string, string>();
    const refused: string[] = [];
    let unconfirmed: string | undefined;
    try {
      while (queue.current.length && current()) {
        const file = queue.current.shift() as File;
        const read = await readPage(file);
        if (!current()) break;
        if ("refused" in read) {
          refused.push(`${file.name}：${read.refused}`);
          continue;
        }
        try {
          const page = await createPage(read.page);
          if (
            !validateWorkspacePage(page) ||
            !page.id.trim() ||
            !page.title.trim() ||
            page.createdBy.id !== userId ||
            page.latest.version !== 1 ||
            page.versions.length !== 1 ||
            page.versions[0].version !== 1 ||
            uploaded.has(page.id)
          ) {
            throw new APIError(201, "malformed_response");
          }
          uploaded.set(page.id, page.title);
        } catch (error) {
          let reason: string;
          if (creationUnconfirmed(error)) {
            unconfirmed = file.name;
            reason = "上一项的上传结果未确认，未发送";
          } else {
            reason = errorText(error, "workspace");
            refused.push(`${file.name}：${reason}`);
          }
          // A rejected file need not stop the batch. An uncertain write or
          // service-wide failure does; do not send or retry the remaining files.
          if (!fileAtFault(error)) for (const rest of queue.current.splice(0)) refused.push(`${rest.name}：${reason}`);
        }
      }
    } finally {
      sending.current = false;
      if (current()) setUploading(false);
      else queue.current = [];
    }
    if (!current()) return;

    if (uploaded.size || unconfirmed !== undefined) {
      // Even before the first list response there can have been an older
      // read in progress. It cannot stand in for a post-batch snapshot.
      void queries.cancelQueries({ queryKey: pagesKey, exact: true }).then(() => {
        if (current()) void queries.invalidateQueries({ queryKey: pagesKey, exact: true });
      });
    }
    const [first] = uploaded;
    if (uploaded.size === 1 && first) {
      const [id, title] = first;
      toast({ text: `已上传“${title}”`, action: { label: "打开", run: () => openPage(id) } });
    } else if (uploaded.size) toast({ text: `已上传 ${uploaded.size} 个页面` });
    if (refused.length === 1) toast({ text: refused[0], tone: "error" });
    else if (refused.length) toast({ text: `${refused.length} 个文件没有上传`, tone: "error", details: refused });
    if (unconfirmed !== undefined)
      toast({ text: `“${unconfirmed}”上传结果未确认。请先核对页面列表，再决定是否重新上传。`, tone: "error" });
  };
  const drop = (event: DragEvent) => {
    event.preventDefault();
    entered.current = [];
    setDropping(false);
    const files = acceptHTML(Array.from(event.dataTransfer.files), toast);
    if (files.length) void upload(files);
  };

  return (
    <div
      className={styles.wsApp}
      ref={root}
      onDragEnter={(event) => {
        if (!carriesFiles(event.dataTransfer)) return;
        entered.current = [...entered.current, event.target];
        setDropping(true);
      }}
      onDragOver={(event) => {
        if (carriesFiles(event.dataTransfer)) event.preventDefault();
      }}
      onDragLeave={(event) => {
        if (!carriesFiles(event.dataTransfer)) return;
        const still = entered.current.filter((part) => part instanceof Node && part.isConnected);
        // A part a browser says it entered twice is left twice.
        const at = still.indexOf(event.target);
        if (at !== -1) still.splice(at, 1);
        entered.current = still;
        if (!still.length) setDropping(false);
      }}
      onDrop={drop}
    >
      {/* The tools keep their names when the window is too narrow for the words. */}
      <header className={styles.wsTop}>
        <label className={styles.wsSearch}>
          <Search size={15} aria-hidden="true" />
          <input
            type="search"
            value={query}
            placeholder="搜索页面"
            aria-label="搜索页面"
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <button
          type="button"
          className={styles.wsTool}
          aria-label="连接 agent"
          title="连接 agent"
          onClick={() => setDialogOpen("connect")}
        >
          <PlugZap size={16} aria-hidden="true" />
          <span>连接 agent</span>
        </button>
        {admin && (
          <button
            type="button"
            className={styles.wsTool}
            aria-label="成员"
            title="成员"
            onClick={() => setDialogOpen("members")}
          >
            <Users size={16} aria-hidden="true" />
            <span>成员</span>
          </button>
        )}
        <button
          type="button"
          className={styles.wsTool}
          aria-label="回收站"
          title="回收站"
          onClick={() => setDialogOpen("trash")}
        >
          <Trash2 size={16} aria-hidden="true" />
          <span>回收站</span>
        </button>
        <button
          type="button"
          className={`${styles.wsButton} ${styles.primary}`}
          aria-label={uploading ? "正在上传…" : "上传页面"}
          disabled={uploading}
          onClick={() => picker.current?.click()}
        >
          <Plus size={16} aria-hidden="true" />
          <span>{uploading ? "正在上传…" : "上传页面"}</span>
        </button>
        <HTMLPicker ref={picker} multiple toast={toast} onFiles={(files) => void upload(files)} />
      </header>
      {list.isError && list.data && (
        <div className={styles.wsListNotice}>
          <span role="status">未能更新列表，正在显示上次读取的页面。</span>
          <button type="button" className={styles.wsButton} disabled={list.isFetching} onClick={retryList}>
            重新读取列表
          </button>
        </div>
      )}
      {list.isError && !list.data ? (
        <Failed error={list.error} onRetry={retryList} retrying={list.isFetching} retryLabel="重新读取列表" />
      ) : !list.data ? (
        <div className={styles.wsCentered}>
          <span className="loader" role="status" aria-label="正在读取页面" />
        </div>
      ) : pages.length ? (
        <ul className={styles.wsGrid} aria-label="页面">
          {found.map((page, at) => (
            <PageCard
              key={page.id}
              page={page}
              at={at}
              userId={userId}
              canDelete={admin || page.createdBy.id === userId}
              kit={kit}
              busy={busyPages.has(page.id)}
              claim={() => claimPage(page.id)}
              onChanged={refresh}
            />
          ))}
          {!found.length && <li className={styles.wsNone}>没有标题含“{query.trim()}”的页面</li>}
        </ul>
      ) : (
        <div className={styles.wsCentered}>
          <span className={styles.wsBlank} aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <p>还没有页面</p>
          <button
            type="button"
            className={`${styles.wsButton} ${styles.primary}`}
            onClick={() => picker.current?.click()}
          >
            上传 HTML 文件
          </button>
        </div>
      )}
      {dropping && (
        <div className={styles.wsDrop} aria-hidden="true">
          <Upload size={24} />
          松开以上传为新页面
        </div>
      )}
      {dialogOpen === "connect" && (
        <ConnectAgent account={userId} container={root} onClose={() => setDialogOpen(undefined)} />
      )}
      {dialogOpen === "members" && (
        <Members container={root} userId={userId} kit={kit} onClose={() => setDialogOpen(undefined)} />
      )}
      {dialogOpen === "trash" && (
        <Trash container={root} userId={userId} admin={admin} kit={kit} onClose={() => setDialogOpen(undefined)} />
      )}
      {dialog}
      {toasts}
    </div>
  );
}

// PageCard is one page: its sheet opens it in its own tab, its menu manages
// it. at staggers the sheets as the wall first appears.
function PageCard({
  page,
  at,
  userId,
  canDelete,
  kit,
  busy,
  claim,
  onChanged,
}: {
  page: WorkspacePageSummary;
  at: number;
  userId: string;
  canDelete: boolean;
  kit: Kit;
  busy: boolean;
  claim: () => (() => void) | undefined;
  onChanged: () => void;
}) {
  const people = usePeople();
  const upload = useRef<HTMLInputElement>(null);
  const failed = (error: unknown) => kit.toast({ text: errorText(error, "workspace"), tone: "error" });
  const owned = async (run: (current: () => boolean, windowCurrent: () => boolean) => Promise<void>) => {
    const release = claim();
    if (!release) return;
    const sameSession = watchSession();
    const windowCurrent = () => kit.current() && sameSession();
    const current = () => upload.current !== null && windowCurrent();
    try {
      await run(current, windowCurrent);
    } finally {
      release();
    }
  };
  // A new version goes on the one the wall showed; a later version is
  // the member's to keep or save over. Each new conflict needs a new answer.
  const uploadVersion = async (file: File, base: number, current: () => boolean, windowCurrent: () => boolean) => {
    while (current()) {
      try {
        const saved = await saveVersion(page.id, base, file);
        if (windowCurrent()) {
          onChanged();
          kit.toast({ text: `“${page.title}”已保存为 v${saved.version}` });
        }
        return;
      } catch (error) {
        if (!current()) {
          // Filtering can retire the card after its version was sent, not
          // the window that owns the outcome. A lost reply says nothing
          // about whether the version was saved; only reread the page list.
          if (windowCurrent() && error instanceof APIError && error.status === 0 && error.code === "network_error") {
            onChanged();
            kit.toast({ text: `“${page.title}”上传结果未确认，请核对页面当前版本。`, tone: "error" });
          }
          return;
        }
        if (!(error instanceof APIError) || error.status !== 409 || error.code !== "page_changed") {
          failed(error);
          return;
        }
        const latest = await getPageForVersionConflict(page.id).then(
          (full) =>
            validateWorkspacePage(full) &&
            full.id === page.id &&
            Number.isSafeInteger(full.latest.version) &&
            full.latest.version > base
              ? full.latest
              : undefined,
          () => undefined,
        );
        if (!current()) return;
        if (!latest) {
          kit.toast({ text: `“${page.title}”读不到最新版本，这个文件未重新上传，请重新选择文件。`, tone: "error" });
          return;
        }
        const again = await kit.confirm(
          {
            title: "页面已有新版本",
            message: `“${page.title}”：${latest.savedBy.name} 刚保存了 v${latest.version}。仍然上传，你的文件会成为 v${latest.version + 1}，v${latest.version} 的修改不在里面。`,
            confirm: `上传为 v${latest.version + 1}`,
          },
          current,
        );
        if (!again || !current()) return;
        base = latest.version;
      }
    }
  };
  const newVersion = (file: File) =>
    owned(async (current, windowCurrent) => {
      const read = await readPage(file);
      if (!current()) return;
      if ("refused" in read) {
        kit.toast({ text: `${file.name}：${read.refused}`, tone: "error" });
        return;
      }
      await uploadVersion(read.page, page.latest.version, current, windowCurrent);
    });
  const rename = () =>
    owned(async (current, windowCurrent) => {
      const title = await kit.prompt(
        {
          title: "改名",
          label: "标题",
          value: page.title,
          confirm: "保存",
          maxLength: 200,
        },
        current,
      );
      if (!current() || title === undefined || title.trim() === page.title) return;
      try {
        await renamePage(page.id, title.trim());
        if (windowCurrent()) onChanged();
      } catch (error) {
        if (current()) failed(error);
      }
    });
  const exportLatest = () => {
    const link = document.createElement("a");
    link.href = fileURL(page.id, page.latest.version);
    link.download = "";
    link.click();
  };
  // A deleted page waits in the trash; the toast takes it back at once.
  const remove = () =>
    owned(async (current, windowCurrent) => {
      const ok = await kit.confirm(
        {
          title: `删除“${page.title}”？`,
          message: `全部 ${page.latest.version} 个版本一起移到回收站，所有人都看不到。30 天内可以从回收站恢复。`,
          confirm: "删除",
          danger: true,
        },
        current,
      );
      if (!ok || !current()) return;
      try {
        await deletePage(page.id);
        if (!windowCurrent()) return;
        onChanged();
        kit.toast({
          text: `已删除“${page.title}”`,
          action: { label: "撤销", run: () => void restorePage(page.id).then(onChanged, failed) },
        });
      } catch (error) {
        if (current()) failed(error);
      }
    });

  return (
    <li
      aria-busy={busy || undefined}
      className={styles.wsCard}
      style={{ animationDelay: `${Math.min(at, 12) * 30}ms` }}
    >
      <a
        className={styles.wsCardOpen}
        href={tabURL(page.id)}
        target={tabName(page.id)}
        title={`在新标签页打开“${page.title}”`}
      >
        {/* A light travels round the sheet of a page an agent is at work on. */}
        <span className={`${styles.wsSheet} ${page.presence.agents.length ? styles.busy : ""}`}>
          <span className={styles.wsThumb}>
            <Thumb page={page} />
            <Presence presence={page.presence} userId={userId} latest={page.latest.version} compact />
          </span>
        </span>
        <span className={styles.wsCardTitle}>{page.title}</span>
        <span className={styles.wsCardMeta}>
          <PersonAvatar
            who={person(people, { id: page.latest.savedBy.id, username: page.latest.savedBy.name })}
            className={styles.wsSaver}
          />
          <span className={styles.wsCardWho}>{savedText(page.latest)}</span>
          <span className={styles.wsCardWhen}>{relativeTime(page.latest.savedAt)}</span>
          <span className={styles.wsVer}>v{page.latest.version}</span>
        </span>
      </a>
      <RowMenu
        label={`更多操作：${page.title}`}
        triggerClassName={`${styles.wsIconButton} ${styles.wsCardMenu}`}
        items={[
          ...(!busy
            ? [
                {
                  label: "上传新版本…",
                  run: () => {
                    if (!busy) upload.current?.click();
                  },
                },
                { label: "改名…", run: () => void rename() },
              ]
            : []),
          { label: `导出 v${page.latest.version}`, run: exportLatest },
          ...(!busy && canDelete ? [{ label: "删除…", run: () => void remove() }] : []),
        ]}
      />
      <HTMLPicker ref={upload} disabled={busy} toast={kit.toast} onFiles={([file]) => void newVersion(file)} />
    </li>
  );
}
