import {
  Check,
  CheckCheck,
  CircleCheckBig,
  Inbox,
  MessageCircle,
  MessageSquareText,
  Pencil,
  RotateCw,
  Trash2,
  X,
} from "lucide-react";
import { type SetStateAction, useEffect, useEffectEvent, useId, useRef, useState } from "react";

import { APIError } from "../api/client";
import { PersonAvatar } from "../people/PersonAvatar";
import { nameOfAccount, person, usePeople } from "../people/people";
import {
  createFeedback,
  deleteFeedback,
  describeFeedbackError,
  editFeedback,
  FeedbackItem,
  feedbackImageURL,
  resolveFeedback,
} from "./api";
import { FEEDBACK_UI } from "./capture";
import { Draft, emptyDraft, releaseDraft, type useFeedbackDraft } from "./draft";
import { FeedbackEditor } from "./FeedbackEditor";
import { FeedbackThread } from "./FeedbackThread";
import styles from "./feedback.module.css";
import { Lightbox } from "./Lightbox";
import { describeTime, fullTime } from "./time";

type Filter = "open" | "resolved" | "all";
type Preview = { urls: string[]; index: number };

const ui = { [FEEDBACK_UI]: "" };

export interface FeedbackPanelProps {
  id: string;
  open: boolean;
  // The list is queried only while open; the button has a separate summary.
  items?: FeedbackItem[];
  composer: ReturnType<typeof useFeedbackDraft>;
  loadError: string;
  onItems: (update: SetStateAction<FeedbackItem[] | undefined>, pendingMayChange?: boolean) => void;
  // An accepted full read, or undefined when no new list was verified.
  onRefresh: () => Promise<FeedbackItem[] | undefined>;
  onClose: () => void;
}

// FeedbackPanel is 问题反馈's checklist, with the viewer and the capture
// flash. Its code and styles load the first time the panel opens; it then
// stays mounted while the desktop does, showing the panel only while open, so
// the draft and the chosen view outlive closing it (FeedbackChannel.tsx).
export function FeedbackPanel({
  id,
  open,
  items,
  composer,
  loadError,
  onItems,
  onRefresh,
  onClose,
}: FeedbackPanelProps) {
  const [filter, setFilter] = useState<Filter>("open");
  // Items ticked off, reopened or being checked after an edit conflict stay
  // in the current view until it changes.
  const [lingering, setLingering] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const { draft } = composer;
  const [preview, setPreview] = useState<Preview>();
  const [flash, setFlash] = useState(0);

  const close = () => {
    onClose();
    setLingering([]);
  };
  const replace = (next: FeedbackItem) =>
    onItems(
      (list) => list?.map((item) => (item.id === next.id ? next : item)),
      items?.find((item) => item.id === next.id)?.resolved !== next.resolved,
    );
  // A deleted item may have been reopened elsewhere since the last list read.
  const remove = (id: string) => onItems((list) => list?.filter((item) => item.id !== id), true);
  const choose = (next: Filter) => {
    setFilter(next);
    setLingering([]);
  };

  const send = async () => {
    setSending(true);
    composer.setError("");
    try {
      const item = await createFeedback(
        draft.text,
        draft.added.map((image) => image.blob),
      );
      composer.sent(draft);
      onItems((list) => [item, ...(list ?? []).filter((existing) => existing.id !== item.id)], true);
      if (filter === "resolved") setFilter("open");
    } catch (error) {
      composer.setError(describeFeedbackError(error));
    } finally {
      setSending(false);
    }
  };

  const all = items ?? [];
  const openCount = all.filter((item) => !item.resolved).length;
  const resolvedCount = all.length - openCount;
  const shown = all
    .filter(
      (item) => filter === "all" || lingering.includes(item.id) || (filter === "open" ? !item.resolved : item.resolved),
    )
    .sort((a, b) => order(a, b, filter));

  return (
    <>
      {open && (
        <section
          id={id}
          className={styles.fbPanel}
          {...ui}
          role="dialog"
          aria-label="问题反馈"
          onKeyDown={(event) => {
            if (event.key === "Escape") close();
          }}
        >
          <header className={styles.fbHead}>
            <span className={styles.fbHeadIcon} aria-hidden="true">
              <MessageSquareText />
            </span>
            <div className={styles.fbHeadText}>
              <h2>问题反馈</h2>
              <p>全员可见 · 任何人都可以编辑、标记已处理</p>
            </div>
            <button className={styles.fbIconButton} aria-label="关闭问题反馈" onClick={close}>
              <X />
            </button>
          </header>

          <FeedbackEditor
            label="新反馈"
            draft={draft}
            onChange={composer.change}
            placeholder={"遇到了什么问题，或有什么建议？\n可以直接粘贴截图，或把图片拖进来"}
            submitLabel="提交"
            busy={sending}
            error={composer.error}
            autoFocus
            onSubmit={() => void send()}
            onPreview={(urls, index) => setPreview({ urls, index })}
            onCaptured={() => setFlash((value) => value + 1)}
          />

          <div className={styles.fbFilter} role="tablist" aria-label="筛选反馈">
            {(
              [
                ["open", "待处理", openCount],
                ["resolved", "已处理", resolvedCount],
                ["all", "全部", all.length],
              ] as const
            ).map(([value, label, count]) => (
              <button key={value} role="tab" aria-selected={filter === value} onClick={() => choose(value)}>
                {label}
                <span>{count}</span>
              </button>
            ))}
          </div>

          <div className={styles.fbScroll}>
            {items === undefined && !loadError && (
              <div className={styles.fbState}>
                <span className={styles.fbLoader} />
                <p>正在读取反馈…</p>
              </div>
            )}
            {loadError && items === undefined && (
              <div className={styles.fbState}>
                <Inbox />
                <h3>无法读取反馈</h3>
                <p>{loadError}</p>
                <button className={styles.fbGhost} onClick={() => void onRefresh()}>
                  <RotateCw />
                  重试
                </button>
              </div>
            )}
            {items !== undefined && shown.length === 0 && <EmptyState filter={filter} />}
            {shown.length > 0 && (
              <ul className={styles.fbList} aria-label="反馈清单">
                {shown.map((item) => (
                  <FeedbackCard
                    key={item.id}
                    item={item}
                    onChange={replace}
                    onRemove={remove}
                    onKeepVisible={(id) => setLingering((ids) => (ids.includes(id) ? ids : [...ids, id]))}
                    onRefresh={onRefresh}
                    onPreview={(urls, index) => setPreview({ urls, index })}
                    onCaptured={() => setFlash((value) => value + 1)}
                  />
                ))}
              </ul>
            )}
          </div>
        </section>
      )}
      {flash > 0 && <div key={flash} className={styles.fbFlash} {...ui} aria-hidden="true" />}
      {preview && (
        <Lightbox
          urls={preview.urls}
          index={preview.index}
          onIndex={(index) => setPreview({ ...preview, index })}
          onClose={() => setPreview(undefined)}
        />
      )}
    </>
  );
}

// Open items newest first; handled ones by when they were handled.
function order(a: FeedbackItem, b: FeedbackItem, filter: Filter) {
  if (filter === "all" && a.resolved !== b.resolved) return a.resolved ? 1 : -1;
  const at = (item: FeedbackItem) =>
    filter !== "open" && item.resolved && item.resolvedAt ? item.resolvedAt : item.createdAt;
  return at(b).localeCompare(at(a));
}

function EmptyState({ filter }: { filter: Filter }) {
  if (filter === "resolved")
    return (
      <div className={styles.fbState}>
        <CircleCheckBig />
        <h3>还没有已处理的反馈</h3>
        <p>处理完一条反馈后，勾选它就会划线归到这里。</p>
      </div>
    );
  return (
    <div className={styles.fbState}>
      <CircleCheckBig />
      <h3>{filter === "open" ? "没有待处理的反馈" : "还没有反馈"}</h3>
      <p>发现问题时，在上面写下来或贴一张截图。</p>
    </div>
  );
}

interface FeedbackCardProps {
  item: FeedbackItem;
  onChange: (item: FeedbackItem) => void;
  onRemove: (id: string) => void;
  onKeepVisible: (id: string) => void;
  onRefresh: () => Promise<FeedbackItem[] | undefined>;
  onPreview: (urls: string[], index: number) => void;
  onCaptured: () => void;
}

function FeedbackCard({
  item,
  onChange,
  onRemove,
  onKeepVisible,
  onRefresh,
  onPreview,
  onCaptured,
}: FeedbackCardProps) {
  const people = usePeople();
  const [mode, setMode] = useState<"view" | "edit" | "delete">("view");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [optimistic, setOptimistic] = useState<boolean>();
  const [expanded, setExpanded] = useState(false);
  // Edit state: the draft, the saved images to drop and the version it started from.
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [detached, setDetached] = useState<string[]>([]);
  const [baseVersion, setBaseVersion] = useState(item.version);
  const [conflict, setConflict] = useState<"checking" | "unverified" | FeedbackItem>();
  const editRun = useRef(0);
  const reviewed = typeof conflict === "object" ? conflict : undefined;
  // Comments stay folded until asked for; the draft survives folding them.
  const [threadOpen, setThreadOpen] = useState(false);
  const [focusComposer, setFocusComposer] = useState(false);
  const [commentDraft, setCommentDraft] = useState<Draft>(emptyDraft);
  const releaseOnLeave = useEffectEvent(() => {
    editRun.current += 1;
    releaseDraft(commentDraft);
  });
  useEffect(() => () => releaseOnLeave(), []);
  const threadID = useId();
  const commentCount = item.comments.length;

  const resolved = optimistic ?? item.resolved;
  const imageURLs = item.images.map((image) => feedbackImageURL(item.id, image.id));
  const long = item.text.length > 220 || item.text.split("\n").length > 6;

  const fail = (caught: unknown) => {
    if (caught instanceof APIError && caught.code === "not_found") {
      onRemove(item.id);
      return;
    }
    setError(describeFeedbackError(caught));
  };

  const toggle = async () => {
    const next = !resolved;
    setOptimistic(next);
    setError("");
    onKeepVisible(item.id);
    try {
      onChange(await resolveFeedback(item.id, next));
    } catch (caught) {
      fail(caught);
    } finally {
      setOptimistic(undefined);
    }
  };

  const startEdit = () => {
    editRun.current += 1;
    setDraft({ text: item.text, added: [] });
    setDetached([]);
    setBaseVersion(item.version);
    setConflict(undefined);
    setError("");
    setMode("edit");
  };
  const cancelEdit = () => {
    editRun.current += 1;
    setConflict(undefined);
    releaseDraft(draft);
    setDraft(emptyDraft);
    setMode("view");
    setError("");
  };

  const checkConflict = async (run: number, rejectedVersion: number) => {
    setConflict("checking");
    // A concurrent move between filters should not hide this editor during
    // the check. A successful full list with no item still removes it.
    onKeepVisible(item.id);
    const list = await onRefresh();
    if (editRun.current !== run) return;
    const latest = list?.find((candidate) => candidate.id === item.id);
    if (latest && latest.version > rejectedVersion) {
      setBaseVersion(latest.version);
      setConflict(latest);
    } else if (list && !latest) {
      onRemove(item.id);
    } else {
      // Failure or an unchanged/stale version is not proof of deletion.
      setConflict("unverified");
    }
  };

  const save = async () => {
    const run = editRun.current;
    setBusy(true);
    setError("");
    try {
      const keep = (reviewed ?? item).images.filter((image) => !detached.includes(image.id)).map((image) => image.id);
      const next = await editFeedback(
        item.id,
        baseVersion,
        draft.text,
        keep,
        draft.added.map((image) => image.blob),
      );
      onChange(next);
      if (editRun.current !== run) return;
      releaseDraft(draft);
      setDraft(emptyDraft);
      setMode("view");
    } catch (caught) {
      if (editRun.current !== run) return;
      if (caught instanceof APIError && caught.code === "feedback_changed") {
        void checkConflict(run, baseVersion);
      } else fail(caught);
    } finally {
      setBusy(false);
    }
  };

  const confirmDelete = async () => {
    setBusy(true);
    try {
      await deleteFeedback(item.id);
      onRemove(item.id);
    } catch (caught) {
      fail(caught);
      setBusy(false);
    }
  };

  if (mode === "edit") {
    const attached = (reviewed ?? item).images
      .filter((image) => !detached.includes(image.id))
      .map((image) => ({ id: image.id, url: feedbackImageURL(item.id, image.id) }));
    return (
      <li className={`${styles.fbItem} ${styles.editing}`}>
        <FeedbackEditor
          label="编辑反馈"
          draft={draft}
          onChange={setDraft}
          attached={attached}
          onDetach={(id) => setDetached((ids) => [...ids, id])}
          placeholder="反馈内容"
          submitLabel="保存"
          busy={busy}
          submitDisabled={conflict === "checking" || conflict === "unverified"}
          error={error}
          autoFocus
          notice={
            conflict && (
              <div className={styles.fbConflict} role="status">
                {reviewed ? (
                  <>
                    <strong>
                      {reviewed.updatedBy
                        ? nameOfAccount(people, reviewed.updatedById, reviewed.updatedBy)
                        : nameOfAccount(people, reviewed.createdById, reviewed.createdBy)}{" "}
                      刚刚修改了这条反馈
                    </strong>
                    {reviewed.text && <blockquote>{reviewed.text}</blockquote>}
                    <span>你的内容还在下面。核对后可再次保存。</span>
                  </>
                ) : conflict === "checking" ? (
                  <span>正在核对这条反馈的最新版本…</span>
                ) : (
                  <>
                    <span>没能核对最新版本。你的内容仍在，请先核对再保存。</span>
                    <button
                      type="button"
                      className={styles.fbGhost}
                      onClick={() => void checkConflict(editRun.current, baseVersion)}
                    >
                      核对最新版本
                    </button>
                  </>
                )}
              </div>
            )
          }
          onSubmit={() => void save()}
          onCancel={cancelEdit}
          onPreview={onPreview}
          onCaptured={onCaptured}
        />
      </li>
    );
  }

  return (
    <li className={`${styles.fbItem} ${resolved ? styles.resolved : ""}`}>
      <button
        className={styles.fbCheck}
        role="checkbox"
        aria-checked={resolved}
        aria-label={resolved ? "标记为待处理" : "标记为已处理"}
        title={resolved ? "标记为待处理" : "标记为已处理"}
        onClick={() => void toggle()}
      >
        <Check />
      </button>
      <div className={styles.fbItemBody}>
        {item.text && (
          <p className={`${styles.fbItemText} ${long && !expanded ? styles.clamped : ""}`}>
            <span className={styles.fbStrike}>{item.text}</span>
            {resolved && <span className="sr-only">（已处理）</span>}
          </p>
        )}
        {long && (
          <button className={styles.fbMore} onClick={() => setExpanded((value) => !value)}>
            {expanded ? "收起" : "展开全文"}
          </button>
        )}
        {item.images.length > 0 && (
          <ul className={`${styles.fbThumbs} ${item.images.length === 1 ? styles.single : ""}`} aria-label="附图">
            {item.images.map((image, index) => (
              <li key={image.id}>
                <button
                  className={styles.fbThumb}
                  aria-label={`查看附图 ${index + 1}`}
                  onClick={() => onPreview(imageURLs, index)}
                >
                  <img src={imageURLs[index]} alt="" loading="lazy" />
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className={styles.fbMeta}>
          <PersonAvatar
            who={person(people, { id: item.createdById, username: item.createdBy })}
            className={styles.fbAvatar}
          />
          <span className={styles.fbAuthor}>{nameOfAccount(people, item.createdById, item.createdBy)}</span>
          <time dateTime={item.createdAt} title={fullTime(item.createdAt)}>
            {describeTime(item.createdAt)}
          </time>
          {item.updatedBy && item.updatedAt && (
            <span
              className={styles.fbEdited}
              title={`${nameOfAccount(people, item.updatedById, item.updatedBy)} 于 ${fullTime(item.updatedAt)} 编辑`}
            >
              已编辑
            </span>
          )}
          <span className={styles.fbMetaEnd}>
            {resolved && item.resolvedBy && item.resolvedAt && (
              <span className={styles.fbResolved} title={fullTime(item.resolvedAt)}>
                <CheckCheck />
                {nameOfAccount(people, item.resolvedById, item.resolvedBy)} 已处理
              </span>
            )}
            <button
              className={`${styles.fbCommentToggle} ${commentCount ? styles.has : ""}`}
              aria-expanded={threadOpen}
              aria-controls={threadOpen ? threadID : undefined}
              aria-label={commentCount ? `${commentCount} 条评论` : "写评论"}
              title={threadOpen ? "收起评论" : commentCount ? "查看评论" : "写评论"}
              onClick={() => {
                setFocusComposer(!threadOpen && commentCount === 0);
                setThreadOpen((open) => !open);
              }}
            >
              <MessageCircle />
              {commentCount > 0 && commentCount}
              {commentDraft.text.trim() || commentDraft.added.length ? (
                <span className={styles.fbDraftDot} aria-hidden="true" />
              ) : null}
            </button>
            {mode === "view" && (
              <span className={styles.fbItemActions}>
                <button aria-label="编辑反馈" title="编辑" onClick={startEdit}>
                  <Pencil />
                </button>
                <button
                  aria-label="删除反馈"
                  title="删除"
                  onClick={() => {
                    setError("");
                    setMode("delete");
                  }}
                >
                  <Trash2 />
                </button>
              </span>
            )}
          </span>
        </div>
        {error && (
          <p className={styles.fbItemError} role="alert">
            {error}
          </p>
        )}
        {mode === "delete" && (
          <div className={styles.fbConfirm} role="group" aria-label="确认删除">
            <span>删除后所有人都看不到这条反馈。</span>
            <button className={styles.fbGhost} disabled={busy} onClick={() => setMode("view")}>
              取消
            </button>
            <button className={styles.fbDanger} disabled={busy} onClick={() => void confirmDelete()}>
              删除
            </button>
          </div>
        )}
        {threadOpen && (
          <FeedbackThread
            id={threadID}
            item={item}
            focusComposer={focusComposer}
            draft={commentDraft}
            onDraft={setCommentDraft}
            onChange={onChange}
            onRemove={onRemove}
            onKeepVisible={() => onKeepVisible(item.id)}
            onRefresh={onRefresh}
            onPreview={onPreview}
            onCaptured={onCaptured}
          />
        )}
      </div>
    </li>
  );
}
