import type { Project } from "../../api/client";
import { useCut, useCutScreen } from "../../app/cut";
import { downloadFilm } from "../../app/shell";
import { ActionButton } from "../../ui/ActionButton";
import { ActionLock } from "../../ui/lock";
import { messages } from "../../ui/messages";
import { useToast } from "../../ui/Toast";
import layout from "../layout.module.css";
import styles from "./cut.module.css";

// The top bar's right end (M9), in the prototype's order: the 导出中 line
// (M9-2), 反馈 (M9-3), then 下载 and 导出 (M9-1). CutPage puts each in its
// slot; the 2 px line under the bar is CutPage's (ExportLine).

// minutesLeft is 约 N 分钟's N: rounded up (PRD M10-1 估时向上取整), and at
// least 1, so the last seconds do not say 约 0 分钟.
const minutesLeft = (seconds: number) => Math.max(1, Math.ceil(seconds / 60));

/**
 * The line left of 反馈 while the film exports (M9-2): 正在导出 1080p, then,
 * 1024 wide and more, 约 N 分钟 once there is an estimate and 导出期间不能修改.
 * While another project's export goes first it says the export waits.
 */
export function ExportingLine({ work }: { work: Project }) {
  const exporting = useCut((state) => state.mode === "exporting");
  if (!exporting) return null;
  const progress = work.exportProgress;
  if (progress?.queued) return <span className={styles.exportingLine}>{messages.queued}</span>;
  const seconds = progress?.remainingSeconds;
  return (
    <span className={styles.exportingLine}>
      {messages.exportingLine}
      <span className={layout.wideOnly}>
        {seconds !== undefined && messages.exportMinutes(minutesLeft(seconds))}
        {messages.exportReadOnly}
      </span>
    </span>
  );
}

/**
 * 反馈 (M9-3): the desktop's 问题反馈 with 作品名·成片页 filled in. Always
 * there, greyed only while the film is being made (the prototype, PRD A.5).
 * Once it failed to be made it can be clicked: from the third failure the
 * page asks to contact us (the user's decision of 12-06, #850 F2). Until
 * the desktop opens it from elsewhere (useFeedback), there is none, as on
 * the work cards.
 */
export function FeedbackButton({ work }: { work: Project }) {
  const { feedback } = useCutScreen();
  const generating = useCut((state) => state.mode === "generating");
  if (!feedback.available) return null;
  return (
    <button
      type="button"
      className={styles.feedback}
      disabled={generating}
      onClick={() => feedback.open({ text: work.name, source: messages.cutFeedbackSource })}
    >
      {messages.feedback}
    </button>
  );
}

/**
 * 下载 and 导出 (M9-1). 导出 renders the film as it is now; it reads 导出中
 * while it does, in the same width (ActionButton's), so nothing moves. It is greyed while the
 * film is made or failed to be, while it exports, while an edit is being
 * made, and while a shot's own video uploads (saying so on hover). The sample
 * exports too: its film is made already, and downloads at once (useExport).
 * 下载 is there once the film is exported, until it is changed again: it
 * downloads the same file, not rendered again.
 */
export function ExportButtons({ work }: { work: Project }) {
  const toast = useToast();
  const { start } = useCutScreen().exporting;
  const mode = useCut((state) => state.mode);
  const busy = useCut((state) => state.busy);
  const uploading = useCut((state) => state.waitingSlots.length > 0);
  const exporting = mode === "exporting";
  return (
    <>
      {work.state === "exported" && (
        <button
          type="button"
          className={styles.download}
          title={messages.downloadAgain}
          onClick={() => {
            downloadFilm(work.id);
            toast(messages.downloading(work.name));
          }}
        >
          {messages.download}
        </button>
      )}
      {/* The page's lock counts the sample read only, and the sample exports:
          so 导出 is not under it, and says itself when it is greyed. */}
      <ActionLock.Provider value={false}>
        <ActionButton
          className={styles.export}
          disabled={mode !== "ready" || busy || uploading}
          title={mode === "ready" && uploading ? messages.footageUploading : undefined}
          onClick={() => void start()}
        >
          {exporting ? messages.exporting : messages.export}
        </ActionButton>
      </ActionLock.Provider>
    </>
  );
}
