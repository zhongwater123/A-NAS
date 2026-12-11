import { Pencil, Trash2 } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { APIError } from "../api/client";
import { PersonAvatar } from "../people/PersonAvatar";
import { nameOfAccount, person, usePeople } from "../people/people";
import {
  addComment,
  deleteComment,
  describeFeedbackError,
  editComment,
  FeedbackComment,
  FeedbackItem,
  feedbackImageURL,
  MAX_COMMENT_IMAGES,
  MAX_COMMENT_TEXT,
} from "./api";
import { Draft, emptyDraft, releaseDraft } from "./draft";
import { FeedbackEditor } from "./FeedbackEditor";
import styles from "./feedback.module.css";
import { describeTime, fullTime } from "./time";

interface ThreadProps {
  id: string;
  item: FeedbackItem;
  // Opening an empty thread is asking to write in it.
  focusComposer: boolean;
  // The card keeps the draft, so closing the thread does not lose it.
  draft: Draft;
  onDraft: (draft: Draft) => void;
  onChange: (item: FeedbackItem) => void;
  onRemove: (id: string) => void;
  onKeepVisible: () => void;
  onRefresh: () => Promise<FeedbackItem[] | undefined>;
  onPreview: (urls: string[], index: number) => void;
  onCaptured: () => void;
}

// FeedbackThread is the discussion under one item: its comments, oldest
// first, and a box to add one.
export function FeedbackThread({
  id,
  item,
  focusComposer,
  draft,
  onDraft,
  onChange,
  onRemove,
  onKeepVisible,
  onRefresh,
  onPreview,
  onCaptured,
}: ThreadProps) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");

  const send = async () => {
    setSending(true);
    setError("");
    try {
      const next = await addComment(
        item.id,
        draft.text,
        draft.added.map((image) => image.blob),
      );
      releaseDraft(draft);
      onDraft(emptyDraft);
      onChange(next);
    } catch (caught) {
      if (caught instanceof APIError && caught.code === "not_found") onRemove(item.id);
      else setError(describeFeedbackError(caught, "comment"));
    } finally {
      setSending(false);
    }
  };

  return (
    <section id={id} className={styles.fbThread} aria-label="评论">
      {item.comments.length > 0 && (
        <ol className={styles.fbComments}>
          {item.comments.map((comment) => (
            <CommentRow
              key={comment.id}
              item={item}
              comment={comment}
              onChange={onChange}
              onRemove={onRemove}
              onKeepVisible={onKeepVisible}
              onRefresh={onRefresh}
              onPreview={onPreview}
              onCaptured={onCaptured}
            />
          ))}
        </ol>
      )}
      <FeedbackEditor
        compact
        label="写评论"
        draft={draft}
        onChange={(next) => {
          onDraft(next);
          setError("");
        }}
        placeholder="写评论，可以粘贴截图…"
        submitLabel="评论"
        busy={sending}
        error={error}
        autoFocus={focusComposer}
        maxImages={MAX_COMMENT_IMAGES}
        maxText={MAX_COMMENT_TEXT}
        onSubmit={() => void send()}
        onPreview={onPreview}
        onCaptured={onCaptured}
      />
    </section>
  );
}

interface CommentRowProps {
  item: FeedbackItem;
  comment: FeedbackComment;
  onChange: (item: FeedbackItem) => void;
  onRemove: (id: string) => void;
  onKeepVisible: () => void;
  onRefresh: () => Promise<FeedbackItem[] | undefined>;
  onPreview: (urls: string[], index: number) => void;
  onCaptured: () => void;
}

// Like items, any account may edit or delete any comment.
function CommentRow({
  item,
  comment,
  onChange,
  onRemove,
  onKeepVisible,
  onRefresh,
  onPreview,
  onCaptured,
}: CommentRowProps) {
  const people = usePeople();
  const [mode, setMode] = useState<"view" | "edit" | "delete">("view");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [detached, setDetached] = useState<string[]>([]);
  // The revision, quoted text and attachment choices must describe the
  // same comment, not a newer background read we have not reviewed.
  const [editBase, setEditBase] = useState(comment);
  const [conflict, setConflict] = useState<"checking" | "unverified" | "reviewed">();
  const editRun = useRef(0);
  const currentDraft = useRef(draft);
  useLayoutEffect(
    () => () => {
      editRun.current += 1;
      releaseDraft(currentDraft.current);
      currentDraft.current = emptyDraft;
    },
    [],
  );
  const imageURLs = comment.images.map((image) => feedbackImageURL(item.id, image.id));

  const fail = (caught: unknown) => {
    if (caught instanceof APIError && caught.code === "not_found") {
      onRemove(item.id);
      return;
    }
    // Someone deleted the comment: the refreshed list no longer shows it.
    if (caught instanceof APIError && caught.code === "comment_not_found") {
      void onRefresh();
      return;
    }
    setError(describeFeedbackError(caught, "comment"));
  };

  const changeDraft = (next: Draft) => {
    currentDraft.current = next;
    setDraft(next);
  };
  const discardDraft = () => {
    releaseDraft(currentDraft.current);
    changeDraft(emptyDraft);
  };
  const startEdit = () => {
    editRun.current += 1;
    changeDraft({ text: comment.text, added: [] });
    setDetached([]);
    setEditBase(comment);
    setConflict(undefined);
    setError("");
    setMode("edit");
  };
  const cancelEdit = () => {
    editRun.current += 1;
    discardDraft();
    setMode("view");
    setConflict(undefined);
    setError("");
  };

  const checkConflict = async (run: number, rejectedVersion: number) => {
    setConflict("checking");
    // A concurrent resolved/unresolved change must not hide the comment
    // editor; a genuinely missing item or comment still leaves the list.
    onKeepVisible();
    const latest = (await onRefresh())
      ?.find((candidate) => candidate.id === item.id)
      ?.comments.find((candidate) => candidate.id === comment.id);
    if (editRun.current !== run) return;
    if (latest && latest.version > rejectedVersion) {
      setEditBase(latest);
      setConflict("reviewed");
    } else {
      setConflict("unverified");
    }
  };

  const save = async () => {
    if (busy || conflict === "checking" || conflict === "unverified") return;
    const run = editRun.current;
    setBusy(true);
    setError("");
    try {
      const keep = editBase.images.filter((image) => !detached.includes(image.id)).map((image) => image.id);
      const next = await editComment(
        item.id,
        comment.id,
        editBase.version,
        draft.text,
        keep,
        draft.added.map((image) => image.blob),
      );
      onChange(next);
      if (editRun.current !== run) return;
      discardDraft();
      setMode("view");
    } catch (caught) {
      if (editRun.current !== run) return;
      if (caught instanceof APIError && caught.code === "comment_changed") {
        void checkConflict(run, editBase.version);
      } else fail(caught);
    } finally {
      // Closing the editor cancels only its review, never the in-flight PUT.
      setBusy(false);
    }
  };

  const confirmDelete = async () => {
    setBusy(true);
    try {
      onChange(await deleteComment(item.id, comment.id));
    } catch (caught) {
      fail(caught);
      setBusy(false);
    }
  };

  if (mode === "edit") {
    const attached = editBase.images
      .filter((image) => !detached.includes(image.id))
      .map((image) => ({ id: image.id, url: feedbackImageURL(item.id, image.id) }));
    return (
      <li className={`${styles.fbComment} ${styles.editing}`}>
        <FeedbackEditor
          compact
          label="编辑评论"
          draft={draft}
          onChange={changeDraft}
          attached={attached}
          onDetach={(id) => setDetached((ids) => [...ids, id])}
          placeholder="评论内容"
          submitLabel="保存"
          busy={busy}
          submitDisabled={conflict === "checking" || conflict === "unverified"}
          error={error}
          autoFocus
          maxImages={MAX_COMMENT_IMAGES}
          maxText={MAX_COMMENT_TEXT}
          notice={
            conflict && (
              <div className={styles.fbConflict} role="status">
                {conflict === "reviewed" ? (
                  <>
                    <strong>
                      {editBase.updatedBy
                        ? nameOfAccount(people, editBase.updatedById, editBase.updatedBy)
                        : nameOfAccount(people, editBase.createdById, editBase.createdBy)}{" "}
                      刚刚修改了这条评论
                    </strong>
                    {editBase.text && <blockquote>{editBase.text}</blockquote>}
                    <span>你的内容还在下面。核对后可再次保存。</span>
                  </>
                ) : conflict === "checking" ? (
                  <span>正在核对这条评论的最新版本…</span>
                ) : (
                  <>
                    <span>没能核对最新版本。你的内容仍在，请先核对再保存。</span>
                    <button
                      type="button"
                      className={styles.fbGhost}
                      onClick={() => void checkConflict(editRun.current, editBase.version)}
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
    <li className={styles.fbComment}>
      <PersonAvatar
        who={person(people, { id: comment.createdById, username: comment.createdBy })}
        className={styles.fbAvatar}
      />
      <div className={styles.fbCommentBody}>
        <div className={styles.fbCommentHead}>
          <span className={styles.fbAuthor}>{nameOfAccount(people, comment.createdById, comment.createdBy)}</span>
          <time dateTime={comment.createdAt} title={fullTime(comment.createdAt)}>
            {describeTime(comment.createdAt)}
          </time>
          {comment.updatedBy && comment.updatedAt && (
            <span
              className={styles.fbEdited}
              title={`${nameOfAccount(people, comment.updatedById, comment.updatedBy)} 于 ${fullTime(comment.updatedAt)} 编辑`}
            >
              已编辑
            </span>
          )}
          {mode === "view" && (
            <span className={styles.fbCommentActions}>
              <button aria-label="编辑评论" title="编辑" onClick={startEdit}>
                <Pencil />
              </button>
              <button
                aria-label="删除评论"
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
        </div>
        {comment.text && <p className={styles.fbCommentText}>{comment.text}</p>}
        {comment.images.length > 0 && (
          <ul className={`${styles.fbThumbs} ${styles.small}`} aria-label="评论附图">
            {comment.images.map((image, index) => (
              <li key={image.id}>
                <button
                  className={styles.fbThumb}
                  aria-label={`查看评论附图 ${index + 1}`}
                  onClick={() => onPreview(imageURLs, index)}
                >
                  <img src={imageURLs[index]} alt="" loading="lazy" />
                </button>
              </li>
            ))}
          </ul>
        )}
        {error && (
          <p className={styles.fbItemError} role="alert">
            {error}
          </p>
        )}
        {mode === "delete" && (
          <div className={styles.fbConfirm} role="group" aria-label="确认删除评论">
            <span>删除这条评论？</span>
            <button className={styles.fbGhost} disabled={busy} onClick={() => setMode("view")}>
              取消
            </button>
            <button className={styles.fbDanger} disabled={busy} onClick={() => void confirmDelete()}>
              删除
            </button>
          </div>
        )}
      </div>
    </li>
  );
}
