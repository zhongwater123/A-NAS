import { useQuery, useQueryClient } from "@tanstack/react-query";
import { PlugZap, Plus, Search, Trash2, Upload, Users } from "lucide-react";
import { type DragEvent, useMemo, useRef, useState } from "react";

import { APIError } from "../api/client";
import { errorText } from "../api/errorMessages";
import { carriesFiles } from "../lib/pickedFiles";
import { relativeTime } from "../lib/time";
import { PersonAvatar } from "../people/PersonAvatar";
import { person, usePeople } from "../people/people";
import { useDialogs, useToasts } from "../ui/feedback";
import { RowMenu } from "../ui/RowMenu";
import { useWindowShown } from "../ui/useWindowShown";
import {
  createPage,
  deletePage,
  fileURL,
  getPage,
  listPages,
  renamePage,
  restorePage,
  saveVersion,
  tabName,
  tabURL,
  type WorkspacePageSummary,
} from "./api";
import { ConnectAgent } from "./ConnectAgent";
import type { Kit } from "./kit";
import { Members } from "./Members";
import { Presence } from "./Presence";
import { acceptHTML, Failed, HTMLPicker, refusal } from "./parts";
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
    <WorkspaceQueries className={styles.wsApp}>
      <Workspace userId={userId} admin={admin} />
    </WorkspaceQueries>
  );
}

// openPage opens a page's tab, or returns to it when it is open. Not
// noopener: a browser then makes a new tab for every click, whatever its
// name. The tab itself lets go of the desktop as it loads (tab.tsx).
const openPage = (pageId: string) => window.open(tabURL(pageId), tabName(pageId));

function Workspace({ userId, admin }: { userId: string; admin: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  const shown = useWindowShown(root);
  const { toast, element: toasts } = useToasts();
  const { confirm, prompt, dialog } = useDialogs();
  const kit = useMemo<Kit>(() => ({ toast, confirm, prompt }), [toast, confirm, prompt]);
  const queries = useQueryClient();
  const list = useQuery({
    queryKey: pagesKey,
    queryFn: ({ signal }) => listPages(signal),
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
  // inside counts the window's parts a dragged file is over: the drag leaves
  // the window, or is given up, when the last one says it left.
  const inside = useRef(0);
  const picker = useRef<HTMLInputElement>(null);
  const refresh = () => void queries.invalidateQueries({ queryKey: pagesKey });

  // Each file is a page of its own, uploaded in turn. A tab opens only from
  // the member's click, so each new page offers one.
  const upload = async (files: File[]) => {
    setUploading(true);
    try {
      for (const file of files) {
        const refused = await refusal(file);
        if (refused) {
          toast({ text: refused, tone: "error" });
          continue;
        }
        try {
          const page = await createPage(file);
          refresh();
          toast({ text: `已上传“${page.title}”`, action: { label: "打开", run: () => openPage(page.id) } });
        } catch (error) {
          toast({ text: `${file.name}：${errorText(error, "workspace")}`, tone: "error" });
        }
      }
    } finally {
      setUploading(false);
    }
  };
  const drop = (event: DragEvent) => {
    event.preventDefault();
    inside.current = 0;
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
        inside.current += 1;
        setDropping(true);
      }}
      onDragOver={(event) => {
        if (carriesFiles(event.dataTransfer)) event.preventDefault();
      }}
      onDragLeave={(event) => {
        if (!carriesFiles(event.dataTransfer)) return;
        inside.current = Math.max(0, inside.current - 1);
        if (!inside.current) setDropping(false);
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
      {list.isError && !list.data ? (
        <Failed error={list.error} onRetry={() => void list.refetch()} />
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
  onChanged,
}: {
  page: WorkspacePageSummary;
  at: number;
  userId: string;
  canDelete: boolean;
  kit: Kit;
  onChanged: () => void;
}) {
  const people = usePeople();
  const upload = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const failed = (error: unknown) => kit.toast({ text: errorText(error, "workspace"), tone: "error" });

  // A new version goes on the one the wall showed; one saved since is the
  // member's to keep or to save over.
  const uploadVersion = async (file: File, base: number) => {
    setBusy(true);
    try {
      const saved = await saveVersion(page.id, base, file);
      onChanged();
      kit.toast({ text: `“${page.title}”已保存为 v${saved.version}` });
    } catch (error) {
      if (error instanceof APIError && error.code === "page_changed") {
        const latest = await getPage(page.id).then(
          (current) => current.latest,
          () => undefined,
        );
        if (latest) {
          setBusy(false);
          const again = await kit.confirm({
            title: "页面已有新版本",
            message: `${latest.savedBy.name} 刚保存了 v${latest.version}。仍然上传，你的文件会成为 v${latest.version + 1}，v${latest.version} 的修改不在里面。`,
            confirm: `上传为 v${latest.version + 1}`,
          });
          if (again) await uploadVersion(file, latest.version);
          return;
        }
      }
      failed(error);
    } finally {
      setBusy(false);
    }
  };
  const rename = async () => {
    const title = await kit.prompt({
      title: "改名",
      label: "标题",
      value: page.title,
      confirm: "保存",
      maxLength: 200,
    });
    if (title === undefined || title.trim() === page.title) return;
    try {
      await renamePage(page.id, title.trim());
      onChanged();
    } catch (error) {
      failed(error);
    }
  };
  const exportLatest = () => {
    const link = document.createElement("a");
    link.href = fileURL(page.id, page.latest.version);
    link.download = "";
    link.click();
  };
  // A deleted page waits in the trash; the toast takes it back at once.
  const remove = async () => {
    const ok = await kit.confirm({
      title: `删除“${page.title}”？`,
      message: `全部 ${page.latest.version} 个版本一起移到回收站，所有人都看不到。30 天内可以从回收站恢复。`,
      confirm: "删除",
      danger: true,
    });
    if (!ok) return;
    try {
      await deletePage(page.id);
      onChanged();
      kit.toast({
        text: `已删除“${page.title}”`,
        action: { label: "撤销", run: () => void restorePage(page.id).then(onChanged, failed) },
      });
    } catch (error) {
      failed(error);
    }
  };

  return (
    <li className={styles.wsCard} style={{ animationDelay: `${Math.min(at, 12) * 30}ms` }}>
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
          { label: "上传新版本…", run: () => upload.current?.click() },
          { label: "改名…", run: () => void rename() },
          { label: `导出 v${page.latest.version}`, run: exportLatest },
          ...(canDelete ? [{ label: "删除…", run: () => void remove() }] : []),
        ]}
      />
      <HTMLPicker
        ref={upload}
        disabled={busy}
        toast={kit.toast}
        onFiles={([file]) =>
          void refusal(file).then((refused) =>
            refused ? kit.toast({ text: refused, tone: "error" }) : uploadVersion(file, page.latest.version),
          )
        }
      />
    </li>
  );
}
