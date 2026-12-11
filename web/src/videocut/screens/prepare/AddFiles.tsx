// 添加素材 (M3-4): a button that stays at the overview's bottom right and
// opens the system's file picker; the files chosen are read as on the start
// page, go to their days and are selected once read, and then the page says
// how many went to which days (已添加N段，归入 日期); 添加素材 again before
// those are read joins them, and one toast says both. A project takes 200
// files at most; it is not offered once generating was asked for.
import { useEffect, useRef, useState } from "react";

import { chooseFiles } from "../../../lib/pickedFiles";
import type { Project } from "../../api/client";
import { useLocalFiles, useProjectFiles } from "../../app/features";
import { projectFileKey } from "../../app/localImport";
import { daysList } from "../../lib/days";
import { ACCEPT } from "../../lib/localRead";
import { editable } from "../../lib/pages";
import { messages } from "../../ui/messages";
import { useToast } from "../../ui/Toast";
import styles from "./prepare.module.css";

export function AddFiles({ work }: { work: Project }) {
  const files = useProjectFiles(work);
  const toast = useToast();
  const { entries } = useLocalFiles();
  // The files 添加素材 took, by key, until each is done: those of every
  // 添加素材 since the last toast (decided with product for #952).
  const adding = useRef<string[]>(undefined);
  // Each 添加素材 looks again, for files read before the list was answered.
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    const keys = adding.current;
    if (!keys) return;
    const listed = new Map(work.files.map((file) => [projectFileKey(file), file]));
    const local = new Map(entries.filter((entry) => entry.projectId === work.id).map((entry) => [entry.key, entry]));
    // A file is done once the list or this tab has read it, this tab could
    // not, or it is in neither, taken out: one the server never hears read
    // of, or one skipped before the list showed it, holds no toast up
    // (#980 review). Those read are said, with their days.
    const days: (string | undefined)[] = [];
    for (const key of keys) {
      const file = listed.get(key);
      const entry = local.get(key);
      if (file?.read) {
        if (!file.readFailed) days.push(file.takenAt);
      } else if (entry?.state === "read") days.push(entry.metadata?.takenAt);
      else if (entry?.state !== "failed" && (entry || file)) return;
    }
    adding.current = undefined;
    if (days.length > 0) toast(messages.addedTo(days.length, daysList(days)));
  }, [work.files, work.id, entries, toast, turn]);
  if (!editable(work.state)) return null;
  // A refusal is said by useProjectFiles.
  const add = (chosen: File[]) =>
    files.add(chosen).then((added) => {
      if (added?.format) toast(messages.skippedFormat(added.format));
      if (added?.tooLarge) toast(messages.skippedLarge(added.tooLarge));
      if (added?.overLimit) toast(messages.reachedLimit(added.overLimit));
      if (!added?.keys.length) return;
      adding.current = [...(adding.current ?? []), ...added.keys];
      setTurn((n) => n + 1);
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
