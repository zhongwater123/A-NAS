// 添加素材 (M3-4): a button that stays at the overview's bottom right and
// opens the system's file picker; the files chosen are read as on the start
// page, go to their days and are selected once read. A project takes 200
// files at most; it is not offered once generating was asked for.
import { chooseFiles } from "../../../lib/pickedFiles";
import type { Project } from "../../api/client";
import { useProjectFiles } from "../../app/features";
import { messages } from "../../ui/messages";
import { useToast } from "../../ui/Toast";
import { ACCEPT } from "./ImportStatus";
import styles from "./prepare.module.css";

export function AddFiles({ work }: { work: Project }) {
  const files = useProjectFiles(work);
  const toast = useToast();
  if (work.state !== "importing" && work.state !== "pending") return null;
  // A refusal is said by useProjectFiles.
  const add = (chosen: File[]) =>
    files.add(chosen).then((added) => {
      if (added?.format) toast(messages.skippedFormat(added.format));
      if (added?.tooLarge) toast(messages.skippedLarge(added.tooLarge));
      if (added?.overLimit) toast(messages.reachedLimit(added.overLimit));
    });
  return (
    <button
      type="button"
      className={styles.addFiles}
      onClick={() => chooseFiles({ accept: ACCEPT, multiple: true }, (chosen) => void add(chosen))}
    >
      {messages.addFiles}
    </button>
  );
}
