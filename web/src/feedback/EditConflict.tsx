import { nameOfAccount, usePeople } from "../people/people";
import type { FeedbackComment, FeedbackItem } from "./api";
import styles from "./feedback.module.css";
import type { Conflict } from "./useEdit";

// EditConflict says above an edit that someone else saved first, and what
// they wrote.
export function EditConflict({
  what,
  conflict,
  latest,
  onCheck,
}: {
  what: "反馈" | "评论";
  conflict: Conflict;
  latest: FeedbackItem | FeedbackComment;
  onCheck: () => void;
}) {
  const people = usePeople();
  return (
    <div className={styles.fbConflict} role="status">
      {conflict === "reviewed" && (
        <>
          <strong>
            {latest.updatedBy
              ? nameOfAccount(people, latest.updatedById, latest.updatedBy)
              : nameOfAccount(people, latest.createdById, latest.createdBy)}{" "}
            刚刚修改了这条{what}
          </strong>
          {latest.text && <blockquote>{latest.text}</blockquote>}
          <span>你的内容还在下面。核对后可再次保存。</span>
        </>
      )}
      {conflict === "checking" && <span>正在核对这条{what}的最新版本…</span>}
      {conflict === "unverified" && (
        <>
          <span>没能核对最新版本。你的内容仍在，请先核对再保存。</span>
          <button type="button" className={styles.fbGhost} onClick={onCheck}>
            核对最新版本
          </button>
        </>
      )}
    </div>
  );
}
