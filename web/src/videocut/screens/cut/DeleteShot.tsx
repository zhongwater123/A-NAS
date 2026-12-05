// 删除镜头 (M7-3): the panel's 删除, in magenta, and under it what it does.
// The slot takes its next candidate (useEditor's remove, which says 已删除，
// 补入下一候选); the film is no shorter. The delete that used the slot's last
// candidate says there is none left to fill with, and from then on 删除 is
// greyed (PRD A.3, A.5; the user's decision of 12-04).

import { useEditor } from "../../app/editor";
import { useCandidates } from "../../app/features";
import { ActionButton } from "../../ui/ActionButton";
import { messages } from "../../ui/messages";
import { useToast } from "../../ui/Toast";
import styles from "./cut.module.css";

export function DeleteShot({ workId, slot }: { workId: string; slot: number }) {
  const editor = useEditor(workId);
  const candidates = useCandidates(workId, slot);
  const toast = useToast();
  const used = candidates.data?.items.length === 0;
  const remove = async () => {
    if (!(await editor.remove(slot))) return;
    // The edit emptied the lists (useEditor): the slot's is read again.
    const left = await candidates.refetch();
    if (left.data?.items.length === 0) toast(messages.noneToFill);
  };
  return (
    <div className={styles.deleteShot}>
      <ActionButton className={styles.deleteButton} disabled={used} onClick={() => void remove()}>
        {messages.deleteShot}
      </ActionButton>
      <p className={styles.deleteNote}>{messages.deleteNote}</p>
    </div>
  );
}
