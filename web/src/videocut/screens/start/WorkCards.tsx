// 作品 (M1-1): the member's projects, the most recently changed first, and
// last the sample; each card's cover, name and state, kept up by polling
// (useWorks, every 5 seconds). On hover a card offers 反馈 (M1-3) and 删除
// (M1-2), which asks first. The sample's 删除 takes it out of this
// member's list alone: every member shares it (PRD v0.5).
import { useState } from "react";

import type { ProjectSummary } from "../../api/client";
import { useFeedback } from "../../app/features";
import { fileThumbnailURL, frameURL } from "../../app/media";
import { useNav } from "../../app/nav";
import { useRemoveWork, useWorks } from "../../app/works";
import { clock } from "../../lib/time";
import { failureReason } from "../../lib/words";
import { ConfirmDialog } from "../../ui/ConfirmDialog";
import { Empty } from "../../ui/Empty";
import { messages } from "../../ui/messages";
import { RetryImage } from "../../ui/RetryImage";
import { useToast } from "../../ui/Toast";
import styles from "./start.module.css";

// Work still going on: deleting it stops it first (正在处理的任务会停止).
const BUSY = new Set(["importing", "uploading", "upload_interrupted", "queued", "generating", "exporting"]);

/** A card's state line, in short words and numbers (M10-1). */
export function stateLine(work: ProjectSummary): string {
  const { card } = messages;
  const length = clock(work.film?.duration ?? 0);
  switch (work.state) {
    case "importing":
      return card.importing(work.filesRead, work.fileCount);
    case "uploading":
      return card.uploading(work.progress.uploaded, work.progress.files);
    case "generating":
      return card.generating(work.progress.percent ?? 0);
    case "ready":
      return card.ready(length);
    case "exported":
      return card.exported(length);
    case "failed":
      return card.failed(work.failure ? failureReason(work.failure) : "");
    default:
      return card[work.state];
  }
}

export function WorkCards() {
  const works = useWorks();
  const [deleting, setDeleting] = useState<ProjectSummary>();
  return (
    <section className={styles.works} aria-label={messages.works}>
      <h2>{messages.works}</h2>
      {works.data?.length === 0 && <Empty text={messages.noWorks} />}
      <div className={styles.grid}>
        {works.data?.map((work) => (
          <Card key={work.id} work={work} onDelete={() => setDeleting(work)} />
        ))}
      </div>
      {deleting && <Delete work={deleting} onDone={() => setDeleting(undefined)} />}
    </section>
  );
}

function Card({ work, onDelete }: { work: ProjectSummary; onDelete: () => void }) {
  const nav = useNav();
  const feedback = useFeedback();
  return (
    <article className={styles.card}>
      <button
        type="button"
        className={styles.open}
        aria-label={work.name}
        aria-describedby={`state-${work.id}`}
        onClick={() => nav.openWork(work.id)}
      >
        <Cover work={work} />
        <span className={styles.cardName}>{work.name}</span>
        <span className={styles.cardState} id={`state-${work.id}`}>
          {stateLine(work)}
          {work.state === "uploading" && work.progress.files > 0 && (
            <span className={styles.cardBar}>
              <span style={{ width: `${(work.progress.uploaded / work.progress.files) * 100}%` }} />
            </span>
          )}
        </span>
      </button>
      <div className={styles.cardActions}>
        {feedback.available && (
          <button type="button" onClick={() => feedback.open({ text: work.name, source: messages.feedbackSource })}>
            {messages.feedback}
          </button>
        )}
        <button type="button" className={styles.danger} onClick={onDelete}>
          {messages.delete}
        </button>
      </div>
    </article>
  );
}

// The server picks the cover, so another tab sees the same selection; it
// names a saved thumbnail (coverFileId) only before the film is made.
function Cover({ work }: { work: ProjectSummary }) {
  const src =
    (work.coverFileId && fileThumbnailURL(work.id, work.coverFileId)) ||
    (work.coverAssetId && frameURL(work.id, work.coverAssetId, work.coverAt ?? 0));
  const placeholder = <span className={styles.cover} />;
  return src ? <RetryImage key={src} src={src} className={styles.cover} fallback={placeholder} /> : placeholder;
}

function Delete({ work, onDone }: { work: ProjectSummary; onDone: () => void }) {
  const remove = useRemoveWork();
  const toast = useToast();
  return (
    <ConfirmDialog
      title={work.sample ? messages.deleteSampleTitle : messages.deleteTitle(work.name)}
      message={
        work.sample ? (
          messages.deleteSampleBody
        ) : (
          <>
            {messages.deleteBody}
            {BUSY.has(work.state) && messages.deleteBusy}
          </>
        )
      }
      confirm={messages.delete}
      onCancel={onDone}
      onConfirm={() => {
        onDone();
        // The dialog is gone by the answer: a promise, not mutate's callbacks,
        // which TanStack drops for an unmounted caller.
        remove.mutateAsync(work.id).then(
          () => toast(messages.deleted),
          () => toast(messages.deleteFailed),
        );
      }}
    />
  );
}
