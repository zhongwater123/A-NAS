import { useEffect } from "react";

import type { Project } from "../../api/client";
import { useGenerate } from "../../app/features";
import { toldList } from "../../app/told";
import { messages } from "../../ui/messages";
import { useToast } from "../../ui/Toast";
import styles from "./making.module.css";
import { SongReplaced } from "./SongReplaced";

// 生成中 and 生成失败 in the film page's middle (M5-1, M5-3; the prototype's
// #wait and #wait-fail). What the server works out, the page only shows: the
// counts, the generate bar's percent (absent until arranging starts, then
// slots filled of all), the estimate and whether it runs late (#852).

// minutesLeft is 约 N 分钟's N: rounded up, and at least 1 (PRD M5-1).
const minutesLeft = (seconds: number) => Math.max(1, Math.ceil(seconds / 60));

/** 生成中 (M5-1): three bars and the estimate line, with what goes under it. */
export function Making({ work }: { work: Project }) {
  const { files, uploaded, analysed, percent, stage } = work.progress;
  const activity = work.state === "generating" && stage ? messages.makingStage[stage] : undefined;
  return (
    <div className={styles.making}>
      <Bar label={messages.makingBars.upload} done={uploaded} of={files} />
      {/* Analysis counts of what was uploaded (docs/specs/venus-cut.md, M5-1). */}
      <Bar label={messages.makingBars.analysis} done={analysed} of={uploaded} />
      <Bar label={messages.makingBars.generate} done={percent} of={100} percent />
      {activity && (
        <p className={styles.estimate} aria-live="polite">
          {activity}
        </p>
      )}
      <Estimate work={work} />
      <SongReplaced work={work} />
    </div>
  );
}

// Bar is one of the three: its name, the line, and N / M or the percent;
// a bar with nothing to count yet (the generate bar before arranging) says —.
function Bar({ label, done, of, percent }: { label: string; done?: number; of: number; percent?: boolean }) {
  const known = done !== undefined;
  const shown = known
    ? percent
      ? messages.makingPercent(done)
      : messages.makingCount(done, of)
    : messages.makingNotYet;
  const width = known && of > 0 ? Math.min(100, (done / of) * 100) : 0;
  return (
    <div className={styles.bar}>
      <span className={styles.barLabel}>{label}</span>
      <div
        className={styles.track}
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        // Nothing to count yet (no files told, or none uploaded to analyse):
        // no range, only the words.
        aria-valuemax={of > 0 ? of : undefined}
        aria-valuenow={of > 0 ? done : undefined}
        aria-valuetext={shown}
      >
        <span style={{ width: `${width}%` }} />
      </div>
      <span className={styles.barCount}>{shown}</span>
    </div>
  );
}

// Estimate is the line under the bars, its parts joined by · as the spec
// and the prepare page write it: 约N分钟 (or 比预计慢 once the server says it
// runs late by half), then what happens next and to keep the page open.
// While the project waits its turn the whole line says so instead (PRD A.2
// 生成排队). Without an estimate yet, the rest of the line stands alone.
// A tab with its files can stay here and resume an interrupted upload on
// its own. While another work occupies the slot, say why it is waiting.
function Estimate({ work }: { work: Project }) {
  if (work.state === "queued") return <p className={styles.estimate}>{messages.queued}</p>;
  if (work.state === "upload_interrupted" && work.uploadBlocked && work.progress.uploaded < work.progress.files) {
    return (
      <p className={styles.estimate} role="status">
        {messages.uploadBusy}
      </p>
    );
  }
  const { slow, remainingSeconds, stage } = work.progress;
  const estimate = slow
    ? messages.slow
    : remainingSeconds !== undefined
      ? messages.makingMinutes(minutesLeft(remainingSeconds))
      : undefined;
  const parts = stage ? [estimate] : [estimate, messages.makingThen, messages.makingKeepOpen];
  const line = parts.filter(Boolean).join("·");
  if (!line) return null;
  return <p className={styles.estimate}>{line}</p>;
}

// CONTACT_FROM is from which retry count on a failure also says to contact
// us: retries 2 is the third failure (the contract's VideoCutFailure).
const CONTACT_FROM = 2;
const { tell } = toldList("videocut-told");

/**
 * 生成失败 (M5-3): retry the same inputs or go back to prepare to edit them.
 * After three failures the page also says to contact us (PRD A.3).
 */
export function MakingFailed({ work }: { work: Project }) {
  const toast = useToast();
  const { retry, prepare, starting } = useGenerate(work.id);
  const failure = work.failure;
  useEffect(() => {
    if (!failure || failure.retries < CONTACT_FROM) return;
    if (tell(`makingFailed:${work.id}:${failure.retries}`)) toast(messages.tooManyRetries);
  }, [work.id, failure, toast]);
  return (
    <div className={styles.failed}>
      {failure && <p className={styles.alert}>{messages.makingFailed(messages.failure[failure.reason])}</p>}
      {/* What mends it, where only an administrator can (#952 P0-9). */}
      {failure?.cause && <p className={styles.cause}>{messages.failureCause[failure.cause]}</p>}
      <div className={styles.actions}>
        <button type="button" className={styles.primary} disabled={starting} onClick={() => void retry()}>
          {messages.retry}
        </button>
        <button type="button" className={styles.secondary} disabled={starting} onClick={() => void prepare()}>
          {messages.backToPrepare}
        </button>
      </div>
    </div>
  );
}
