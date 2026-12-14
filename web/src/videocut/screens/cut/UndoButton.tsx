import { Redo2, RotateCw, Undo2 } from "lucide-react";

import { useCut } from "../../app/cutStore";
import { useEditor } from "../../app/editor";
import { useRefresh } from "../../app/features";
import { isMaking } from "../../lib/pages";
import { ActionButton } from "../../ui/ActionButton";
import { messages } from "../../ui/messages";
import venus from "../../ui/venus.module.css";
import styles from "./cut.module.css";

// 撤销、重做与刷新 (M6-5): three icons in the top bar, each named by its
// tooltip, left to right as PRD M6-5 has them, drawn as the prototype's
// #hist: a divider, then three 28 px ghost icon buttons (#952 验收反馈
// 按 html 开发, replacing the bordered buttons of 12-06's decision 52). 撤销 takes the last edit back
// and 重做 makes it again, one step each; each is grey when this opening of
// the page has nothing for it (useEditor). 刷新 reads the whole work again
// (useRefresh). An edit being made, or the film exporting, greys all three
// (PRD A.5); while the film is made they are not there (the prototype's
// .only-edit). The keys do the same as the first two (app/shortcuts.ts).
export function UndoButton({ workId }: { workId: string }) {
  const editor = useEditor(workId);
  const { refresh } = useRefresh(workId);
  const mode = useCut((state) => state.mode);
  const busy = useCut((state) => state.busy);
  if (isMaking(mode)) return null;
  return (
    <span className={styles.history}>
      <ActionButton
        className={venus.iconButton}
        title={messages.undo}
        aria-label={messages.undo}
        disabled={!editor.canUndo}
        onClick={() => void editor.undo()}
      >
        <Undo2 size={16} strokeWidth={1.5} aria-hidden="true" />
      </ActionButton>
      <ActionButton
        className={venus.iconButton}
        title={messages.redo}
        aria-label={messages.redo}
        disabled={!editor.canRedo}
        onClick={() => void editor.redo()}
      >
        <Redo2 size={16} strokeWidth={1.5} aria-hidden="true" />
      </ActionButton>
      {/* Not an edit: the sample may be read again too. */}
      <button
        type="button"
        className={venus.iconButton}
        title={messages.refresh}
        aria-label={messages.refresh}
        disabled={busy || mode === "exporting"}
        onClick={refresh}
      >
        <RotateCw size={16} strokeWidth={1.5} aria-hidden="true" />
      </button>
    </span>
  );
}
