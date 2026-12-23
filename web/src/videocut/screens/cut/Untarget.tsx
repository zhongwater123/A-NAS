import { X } from "lucide-react";

import { select, useCut, useCutScreen } from "../../app/cut";
import { messages } from "../../ui/messages";
import styles from "./cut.module.css";

// Untarget is the × that takes the selection away: after 助手's 针对第 N 镜
// and in 分镜's head (the prototype's two .fbtn). Not while an edit is made
// or the film exports, as Esc. It reads the lock itself, so a change to it
// redraws the button alone. The focus it leaves is the inspector's to put
// back (CutPage's Inspector).
export function Untarget() {
  const { store } = useCutScreen();
  const locked = useCut((state) => state.busy || state.mode === "exporting");
  return (
    <button
      type="button"
      className={styles.icon}
      title={messages.chat.untarget}
      aria-label={messages.chat.untarget}
      disabled={locked}
      onClick={() => store.set(select(null))}
    >
      <X size={12} aria-hidden="true" />
    </button>
  );
}
