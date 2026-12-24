import { useState } from "react";

import { chooseFiles } from "../../../lib/pickedFiles";
import type { Project } from "../../api/client";
import { usePrepareScreen, useProjectFiles, useResumeCheck } from "../../app/prepare";
import { useUpload } from "../../app/shell";
import { ACCEPT } from "../../lib/localRead";
import { editable as isEditable, isUnsent, waitsForUploadSlot } from "../../lib/pages";
import { ConfirmDialog } from "../../ui/ConfirmDialog";
import { uploadFailureText } from "../../ui/errors";
import { messages } from "../../ui/messages";
import { filmText as t } from "../../ui/messages/refine";
import { useToast } from "../../ui/Toast";
import styles from "./prepare.module.css";

export function RecoverFiles({ work }: { work: Project }) {
  const files = useProjectFiles(work);
  const upload = useUpload(work);
  const { generate } = usePrepareScreen();
  const probe = useResumeCheck(work);
  const [confirmation, setConfirmation] = useState<{
    workId: string;
    attempt: Project["uploadAttempt"];
    chosen: File[];
    missing: string[];
    index: number;
  }>();
  const toast = useToast();
  const missing = files.missing;
  const missingSelected = files.missingSelected;
  const editable = isEditable(work.state);
  // Interrupted: the selected files without a video yet, and those of them
  // this tab has. Originals uploaded before the interruption also count
  // when continuing, even if this tab can no longer find their files.
  const interrupted = work.state === "upload_interrupted";
  const selected = work.files.filter((file) => file.selected && !file.readFailed);
  const unsent = selected.filter(isUnsent);
  const sendable = unsent.filter((file) => {
    const entry = files.entryOf(file);
    return entry && entry.state !== "failed";
  }).length;
  const received = selected.length - unsent.length;
  const canGoOn = selected.length > 0;
  const uploadBlocked = waitsForUploadSlot(work);
  const needsFiles = sendable < unsent.length;
  const current = confirmation && work.files.find((file) => file.id === confirmation.missing[confirmation.index]);
  // Only the latest check still on screen may open the dialog or resume.
  const goOn = (chosen: File[] = []) => {
    probe.check(chosen, (missing) => {
      if (missing.length) setConfirmation({ workId: work.id, attempt: work.uploadAttempt, chosen, missing, index: 0 });
      else upload.resume(chosen);
    });
  };
  const chooseToGoOn = () => chooseFiles({ accept: ACCEPT, multiple: true }, goOn);

  const rechoose = () =>
    chooseFiles({ accept: ACCEPT, multiple: true }, (chosen) => {
      const { left } = files.rechoose(chosen);
      if (left > 0) toast(messages.notInWork(left));
    });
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
    <>
      {interrupted && (
        <p className={styles.statusLine}>
          <span className={styles.danger}>{needsFiles ? messages.uploadNeedsFiles : messages.uploadStopped}</span>
          {needsFiles && (
            <button
              type="button"
              className={styles.link}
              onClick={chooseToGoOn}
              disabled={probe.checking || generate.starting || upload.resuming || (uploadBlocked && received === 0)}
            >
              {messages.chooseFiles}
            </button>
          )}
          {canGoOn && (
            <button
              type="button"
              className={styles.link}
              onClick={() => goOn()}
              disabled={probe.checking || generate.starting || upload.resuming || (uploadBlocked && sendable > 0)}
            >
              {messages.resumeUpload}
            </button>
          )}
          {uploadBlocked && <span className={styles.muted}>{messages.uploadBusy}</span>}
          {upload.state?.failure && (
            <span className={styles.muted}>{messages.uploadFailure(uploadFailureText(upload.state.failure))}</span>
          )}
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
      {editable && missingSelected > 0 && missing.length === 0 && (
        <p className={styles.statusLine}>
          <span className={styles.muted}>{sendable ? messages.partlyHere(missingSelected) : messages.notHere}</span>
          <button type="button" className={styles.link} onClick={rechoose}>
            {messages.chooseAgainToGo}
          </button>
        </p>
      )}
      {interrupted && current && confirmation?.workId === work.id && confirmation.attempt === work.uploadAttempt && (
        <ConfirmDialog
          title={messages.confirmResumeTitle}
          message={
            <>
              <div>{t.missingUpload(current.name, selected.length - confirmation.missing.length)}</div>
              {current.starred && <div>{t.starredUpload}</div>}
            </>
          }
          confirmTone="primary"
          confirmDisabled={current.starred}
          confirm={t.skipUpload}
          cancel={t.prepare}
          onConfirm={() => {
            // Only submit the exclusions once the user has reviewed each one.
            if (current.starred) return;
            if (confirmation.index + 1 < confirmation.missing.length) {
              setConfirmation({ ...confirmation, index: confirmation.index + 1 });
              return;
            }
            setConfirmation(undefined);
            upload.resume(confirmation.chosen, confirmation.missing);
          }}
          onCancel={() => {
            files.rechoose(confirmation.chosen);
            setConfirmation(undefined);
            void generate.prepare();
          }}
          onDismiss={() => setConfirmation(undefined)}
        />
      )}
    </>
  );
}
