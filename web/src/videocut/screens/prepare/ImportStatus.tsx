// The import's progress (M3-1) and its failures (M3-2), under the top bar:
// how many files are read here and about how long the rest will take; the
// files that failed, with 重试 and 跳过; after a reload, the files not
// found in this tab, with 重新选择文件; and once the upload was interrupted,
// in the place of the import's progress, which is done by then: 继续上传
// with the files this tab has, and 选择文件 for the others (PRD A.2, not a
// banner).
import { useState } from "react";

import { chooseFiles } from "../../../lib/pickedFiles";
import type { Project } from "../../api/client";
import { useProjectFiles, useUpload } from "../../app/features";
import { ACCEPT } from "../../lib/localRead";
import { editable as isEditable, waitsForUploadSlot } from "../../lib/pages";
import { ConfirmDialog } from "../../ui/ConfirmDialog";
import { uploadFailureText } from "../../ui/errors";
import { messages } from "../../ui/messages";
import { useToast } from "../../ui/Toast";
import styles from "./prepare.module.css";

export function ImportStatus({ work }: { work: Project }) {
  const files = useProjectFiles(work);
  const upload = useUpload(work);
  const [confirmation, setConfirmation] = useState<{
    workId: string;
    attempt: Project["uploadAttempt"];
    chosen: File[];
    missing: string[];
  }>();
  const toast = useToast();
  const total = work.fileCount;
  const read = work.filesRead;
  const minutes = files.minutesLeft;
  const failed = work.files.filter((file) => file.readFailed);
  // 重试 reads again what this tab has; a failed file it does not have is chosen again.
  const retryable = failed.filter((file) => files.entryOf(file)?.state === "failed");
  const missing = files.missing;
  const noneHere = files.noneHere;
  const editable = isEditable(work.state);
  // A failed file this tab does not have is chosen again here, unless a
  // line below asks for the files already.
  const chooseFailed = !noneHere && missing.length === 0 && failed.some((file) => !files.entryOf(file));
  // Interrupted: the selected files without a video yet, and those of them
  // this tab has. Originals uploaded before the interruption also count
  // when continuing, even if this tab can no longer find their files.
  const interrupted = work.state === "upload_interrupted";
  const selected = work.files.filter((file) => file.selected && !file.readFailed);
  const unsent = selected.filter((file) => file.upload !== "done");
  const sendable = unsent.filter((file) => {
    const entry = files.entryOf(file);
    return entry && entry.state !== "failed";
  }).length;
  const received = selected.length - unsent.length;
  const canGoOn = sendable > 0 || (unsent.length === 0 && received > 0);
  const uploadBlocked = waitsForUploadSlot(work);
  const needsFiles = sendable < unsent.length;
  const goOn = (chosen: File[] = []) => {
    const missing = upload.resumeMissing(chosen);
    if (missing.length) setConfirmation({ workId: work.id, attempt: work.uploadAttempt, chosen, missing });
    else upload.resume(chosen);
  };
  const chooseToGoOn = () => chooseFiles({ accept: ACCEPT, multiple: true }, goOn);

  const rechoose = () =>
    chooseFiles({ accept: ACCEPT, multiple: true }, (chosen) => {
      const { left } = files.rechoose(chosen);
      if (left > 0) toast(messages.notInWork(left));
    });
  // Once every file is read again, one toast for those still failing (PRD A.3).
  const retryAll = async () => {
    const read = await Promise.all(
      retryable.map((file) => {
        const entry = files.entryOf(file);
        return entry ? files.retry(entry.key) : true;
      }),
    );
    const failing = read.filter((ok) => !ok).length;
    if (failing > 0) toast(messages.retryStillFailed(failing));
  };
  // One at a time; the first refused stops the rest, and is said once.
  // Skipping the last file deleted the project: nothing is said of it then.
  const skipAll = async (list: Project["files"]) => {
    let skipped = 0;
    for (const file of list) {
      const done = await files.skip(file.id, files.entryOf(file)?.key);
      if (done === "deleted") return;
      if (!done) break;
      skipped += 1;
    }
    if (skipped > 0) toast(messages.skippedFiles(skipped));
  };

  return (
    <section className={styles.status} aria-label={messages.importing(read, total)}>
      <div className={styles.progress}>
        <span style={{ width: `${total ? (read / total) * 100 : 100}%` }} />
      </div>
      {interrupted ? (
        <p className={styles.statusLine}>
          <span className={styles.danger}>{needsFiles ? messages.uploadNeedsFiles : messages.uploadStopped}</span>
          {needsFiles && (
            <button
              type="button"
              className={styles.link}
              onClick={chooseToGoOn}
              disabled={upload.resuming || (uploadBlocked && received === 0)}
            >
              {messages.chooseFiles}
            </button>
          )}
          {canGoOn && (
            <button
              type="button"
              className={styles.link}
              onClick={() => void goOn()}
              disabled={upload.resuming || (uploadBlocked && sendable > 0)}
            >
              {messages.resumeUpload}
            </button>
          )}
          {uploadBlocked && <span className={styles.muted}>{messages.uploadBusy}</span>}
          {upload.state?.failure && (
            <span className={styles.muted}>{messages.uploadFailure(uploadFailureText(upload.state.failure))}</span>
          )}
        </p>
      ) : (
        <p className={styles.statusLine}>
          {read < total ? (
            <span>
              {[messages.importing(read, total), minutes && messages.minutesLeft(minutes), messages.readHere]
                .filter(Boolean)
                .join("·")}
            </span>
          ) : (
            <span>{messages.imported(total)}</span>
          )}
          <span className={styles.muted}>{messages.uploadLater}</span>
        </p>
      )}
      {editable && failed.length > 0 && (
        <p className={styles.statusLine}>
          <span className={styles.danger}>{messages.failedCount(failed.length)}</span>
          {retryable.length > 0 && (
            <button type="button" className={styles.link} onClick={() => void retryAll()}>
              {messages.retryFailed}
            </button>
          )}
          {chooseFailed && (
            <button type="button" className={styles.link} onClick={rechoose}>
              {messages.chooseAgain}
            </button>
          )}
          <button type="button" className={styles.link} onClick={() => void skipAll(failed)}>
            {messages.skipFailed}
          </button>
          <span className={styles.muted}>{messages.skippedNote}</span>
        </p>
      )}
      {editable && missing.length > 0 && (
        <p className={styles.statusLine}>
          <span className={styles.danger}>{messages.missingCount(missing.length)}</span>
          <button type="button" className={styles.link} onClick={rechoose}>
            {messages.chooseAgain}
          </button>
          <button type="button" className={styles.link} onClick={() => void skipAll(missing)}>
            {messages.skip}
          </button>
        </p>
      )}
      {editable && noneHere && missing.length === 0 && (
        <p className={styles.statusLine}>
          <span className={styles.muted}>{messages.notHere}</span>
          <button type="button" className={styles.link} onClick={rechoose}>
            {messages.chooseAgainToGo}
          </button>
        </p>
      )}
      {interrupted && confirmation?.workId === work.id && confirmation.attempt === work.uploadAttempt && (
        <ConfirmDialog
          title={messages.confirmResumeTitle}
          message={messages.confirmResumeMissing(confirmation.missing.length)}
          confirm={messages.confirmResumeSkip}
          onConfirm={() => {
            setConfirmation(undefined);
            upload.resume(confirmation.chosen, confirmation.missing);
          }}
          onCancel={() => setConfirmation(undefined)}
        />
      )}
    </section>
  );
}
