// The import's progress (M3-1) and its failures (M3-2), under the top bar:
// how many files are read here and about how long the rest will take; the
// files that failed, with 重试 and 跳过; and, after a reload, the files not
// found in this tab, with 重新选择文件.
import { chooseFiles } from "../../../lib/pickedFiles";
import type { Project } from "../../api/client";
import { useProjectFiles } from "../../app/features";
import { messages } from "../../ui/messages";
import { useToast } from "../../ui/Toast";
import styles from "./prepare.module.css";

export const ACCEPT = "video/mp4,video/quicktime,.mp4,.mov,.m4v";

export function ImportStatus({ work }: { work: Project }) {
  const files = useProjectFiles(work);
  const toast = useToast();
  const total = work.fileCount;
  const read = work.filesRead;
  const minutes = files.minutesLeft;
  const failed = work.files.filter((file) => file.readFailed);
  // 重试 reads again what this tab has; a failed file it does not have is chosen again.
  const retryable = failed.filter((file) => files.entryOf(file)?.state === "failed");
  const missing = files.missing;
  // A project this tab has none of the files of: they are wanted again,
  // for the frames and the upload (重新选择文件继续).
  const noneHere = files.entries.length === 0 && total > 0;
  const editable = work.state === "importing" || work.state === "pending";

  const rechoose = () =>
    chooseFiles({ accept: ACCEPT, multiple: true }, (chosen) => {
      const { left } = files.rechoose(chosen);
      if (left > 0) toast(messages.notInWork(left));
    });
  const retryAll = () =>
    Promise.all(
      retryable.map(async (file) => {
        const entry = files.entryOf(file);
        if (entry && !(await files.retry(entry.key))) toast(messages.unreadable(file.name));
      }),
    );
  // One at a time; the first refused stops the rest, and is said once.
  const skipAll = async (list: Project["files"]) => {
    for (const file of list) if (!(await files.skip(file.id, files.entryOf(file)?.key))) return;
  };

  return (
    <section className={styles.status} aria-label={messages.importing(read, total)}>
      <div className={styles.progress}>
        <span style={{ width: `${total ? (read / total) * 100 : 100}%` }} />
      </div>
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
      {editable && failed.length > 0 && (
        <p className={styles.statusLine}>
          <span className={styles.danger}>{messages.failedCount(failed.length)}</span>
          {retryable.length > 0 ? (
            <button type="button" className={styles.link} onClick={() => void retryAll()}>
              {messages.retryFailed}
            </button>
          ) : (
            !noneHere &&
            failed.some((file) => !files.entryOf(file)) && (
              <button type="button" className={styles.link} onClick={rechoose}>
                {messages.chooseAgain}
              </button>
            )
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
    </section>
  );
}
