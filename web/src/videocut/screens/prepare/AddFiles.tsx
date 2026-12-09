// 添加素材 (M3-4): a button that stays at the overview's bottom right and
// opens the system's file picker; the files chosen are read as on the start
// page, go to their days and are selected once read, and then the page says
// how many went to which days (已添加N段，归入 日期). A project takes 200
// files at most; it is not offered once generating was asked for.
import { useEffect, useRef, useState } from "react";

import { chooseFiles } from "../../../lib/pickedFiles";
import type { Project } from "../../api/client";
import { useProjectFiles } from "../../app/features";
import { projectFileKey } from "../../app/localImport";
import { dayOf } from "../../lib/days";
import { ACCEPT } from "../../lib/localRead";
import { editable } from "../../lib/pages";
import { messages } from "../../ui/messages";
import { useToast } from "../../ui/Toast";
import styles from "./prepare.module.css";

export function AddFiles({ work }: { work: Project }) {
  const files = useProjectFiles(work);
  const toast = useToast();
  // The files the last 添加素材 took, by key, until all are read; seen are
  // those the project's list showed, so that one skipped meanwhile counts
  // as gone rather than not there yet.
  const adding = useRef<{ keys: string[]; seen: Set<string> }>(undefined);
  // Each 添加素材 looks again, for files read before the list was answered.
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    const now = adding.current;
    if (!now) return;
    const byKey = new Map(work.files.map((file) => [projectFileKey(file), file]));
    const listed = now.keys.map((key) => byKey.get(key));
    for (const [i, file] of listed.entries()) if (file) now.seen.add(now.keys[i]);
    const waiting = listed.some((file, i) => (file ? !file.read : !now.seen.has(now.keys[i])));
    if (waiting) return;
    adding.current = undefined;
    const read = listed.filter((file) => file && !file.readFailed) as Project["files"];
    if (read.length === 0) return;
    const days = [...new Set(read.map((file) => dayOf(file.takenAt)))]
      .sort((a, b) => (a === undefined ? 1 : b === undefined ? -1 : a.localeCompare(b)))
      .map((day) => (day ? day.slice(5) : messages.unknownDay));
    toast(messages.addedTo(read.length, days.join("、")));
  }, [work.files, toast, turn]);
  if (!editable(work.state)) return null;
  // A refusal is said by useProjectFiles.
  const add = (chosen: File[]) =>
    files.add(chosen).then((added) => {
      if (added?.format) toast(messages.skippedFormat(added.format));
      if (added?.tooLarge) toast(messages.skippedLarge(added.tooLarge));
      if (added?.overLimit) toast(messages.reachedLimit(added.overLimit));
      if (!added?.keys.length) return;
      adding.current = { keys: added.keys, seen: new Set() };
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
