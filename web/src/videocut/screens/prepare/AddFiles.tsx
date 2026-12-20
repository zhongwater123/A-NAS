import { Plus } from "lucide-react";

import type { Project } from "../../api/client";
import { useImportIssues, useLocalFiles, useProjectFiles } from "../../app/features";
import { MAX_FILES } from "../../app/localImport";
import { editable } from "../../lib/pages";
import { messages } from "../../ui/messages";
import { useToast } from "../../ui/Toast";
import { Picker } from "../start/ImportPanel";
import styles from "../start/start.module.css";
export function AddFiles({ work }: { work: Project }) {
  const files = useProjectFiles(work);
  const { entries } = useLocalFiles();
  const issues = useImportIssues(work.id);
  const toast = useToast();
  if (!editable(work.state)) return null;
  const full = work.fileCount >= MAX_FILES;
  const trigger = (
    <button
      type="button"
      className={styles.append}
      disabled={
        entries.some((e) => e.projectId === work.id && (e.state === "waiting" || e.state === "reading")) ||
        work.state === "importing" ||
        work.files.some((f) => !f.read)
      }
      onClick={full ? () => toast(messages.maximum) : undefined}
    >
      <Plus size={15} />
      {messages.appendVideo}
    </button>
  );
  return full ? (
    trigger
  ) : (
    <Picker
      work={work}
      trigger={trigger}
      onAdd={async (chosen, rejected) => {
        const added = await files.add(chosen);
        if (!added?.keys.length) return false;
        issues.add(rejected);
        return true;
      }}
    />
  );
}
