// The import panel (M2-1) and 下一步 (M2-2): files dropped or chosen are
// read in the browser, nothing is uploaded; the list shows each one as it
// is read, and once one is read 下一步 makes the project and opens it. The
// list stays the project's (继续选择 adds to it) until it is generated.
import { type DragEvent, useEffect, useState } from "react";

import { carriesFiles, chooseFiles, pickedFromDrop } from "../../../lib/pickedFiles";
import type { Project } from "../../api/client";
import { useLocalImport } from "../../app/features";
import { type Added, keyOf, type LocalEntry } from "../../app/localImport";
import { useNav } from "../../app/nav";
import { isFull, useWork } from "../../app/works";
import { daysName } from "../../lib/days";
import { clock } from "../../lib/time";
import { messages } from "../../ui/messages";
import { useToast } from "../../ui/Toast";
import styles from "./start.module.css";

const ACCEPT = "video/mp4,video/quicktime,.mp4,.mov,.m4v";

// told is what add left, in the panel's words; nothing when it took all.
function told(added: Added, given: number): string[] {
  const said: string[] = [];
  if (added.tooLarge) said.push(messages.skippedLarge(added.tooLarge));
  if (added.format) said.push(messages.skippedFormat(added.format));
  if (added.overLimit) said.push(messages.tookFirst200);
  const refused = added.tooLarge + added.format + added.overLimit;
  if (given > 0 && added.taken === 0 && refused === 0) said.push(messages.chosenAlready);
  return said;
}

export function ImportPanel() {
  const local = useLocalImport();
  const toast = useToast();
  const [over, setOver] = useState(false);
  const take = (files: File[]) =>
    local.add(files).then(
      (added) => {
        for (const sentence of told(added, files.length)) toast(sentence);
      },
      () => toast(messages.createFailed),
    );
  const choose = () => chooseFiles({ accept: ACCEPT, multiple: true }, (files) => void take(files));
  const drop = (event: DragEvent) => {
    if (!carriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    setOver(false);
    // Folders are walked for their files (pickedFromDrop).
    void pickedFromDrop(event.dataTransfer).then((picked) => take(picked.map(({ file }) => file)));
  };
  const dragOver = (event: DragEvent) => {
    if (!carriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    setOver(true);
  };
  return (
    <section className={`${styles.panel} ${over ? styles.over : ""}`} aria-label={messages.importPanel}>
      <h2 className={styles.headline}>
        {messages.headline[0]}
        <em>{messages.headline[1]}</em>
        {messages.headline[2]}
      </h2>
      <p className={styles.subhead}>{messages.subhead}</p>
      {/* Files may be dropped anywhere on the list or the empty panel. */}
      <div className={styles.dropTarget} onDragOver={dragOver} onDragLeave={() => setOver(false)} onDrop={drop}>
        {local.entries.length === 0 ? (
          // The whole empty panel opens the picker, as its button does.
          <button type="button" className={styles.dropZone} onClick={choose}>
            <strong>{messages.dropHere}</strong>
            <small>{messages.dropHint}</small>
            <span className={styles.primary}>{messages.chooseVideos}</span>
          </button>
        ) : local.project ? (
          <ProjectList workId={local.project} entries={local.entries} onChoose={choose} />
        ) : (
          <FileList entries={local.entries} onChoose={choose} />
        )}
      </div>
    </section>
  );
}

// ProjectList is the list once 下一步 made its project: × takes a file out
// of the project, and the panel empties once the project is generated.
function ProjectList({
  workId,
  entries,
  onChoose,
}: {
  workId: string;
  entries: readonly LocalEntry[];
  onChoose: () => void;
}) {
  const work = useWork(workId);
  const { leave } = useLocalImport();
  const state = work.data?.state;
  const gone = work.isError;
  useEffect(() => {
    if (gone || (state && state !== "importing" && state !== "pending")) leave(workId);
  }, [gone, state, leave, workId]);
  return <FileList entries={entries} onChoose={onChoose} project={work.data} />;
}

function FileList({
  entries,
  onChoose,
  project,
}: {
  entries: readonly LocalEntry[];
  onChoose: () => void;
  project?: Project;
}) {
  const local = useLocalImport();
  const nav = useNav();
  const toast = useToast();
  const read = entries.filter((entry) => entry.state === "read" || entry.state === "failed").length;
  const ready = entries.filter((entry) => entry.state === "read").length;
  const length = entries.reduce((sum, entry) => sum + (entry.metadata?.duration ?? 0), 0);
  const days = daysName(entries.map((entry) => entry.metadata?.takenAt));
  const fileIdOf = (key: string) => project?.files.find((file) => keyOf(file, Date.parse(file.modifiedAt)) === key)?.id;
  const next = () => {
    if (local.project) return nav.openWork(local.project);
    local.create().then(
      (work) => nav.openWork(work.id),
      // Past the projects a member keeps, they delete some first.
      (error: unknown) => toast(isFull(error) ? messages.tooManyWorks : messages.createFailed),
    );
  };
  return (
    <div className={styles.list}>
      <div className={styles.total} style={{ width: `${(read / entries.length) * 100}%` }} />
      <header className={styles.listHead}>
        <span>{messages.fileCount(entries.length)}</span>
        <span className={styles.muted}>{`${clock(length)}·${days}`}</span>
        <span className={styles.spacer} />
        <span className={styles.muted}>{messages.importProgress(read, entries.length)}</span>
        <button type="button" className={styles.link} onClick={onChoose}>
          {messages.chooseMore}
        </button>
      </header>
      <ul className={styles.files}>
        {entries.map((entry) => (
          <FileRow
            key={entry.key}
            entry={entry}
            onRetry={() => local.retry(entry.key)}
            onRemove={() => void local.remove(entry.key, fileIdOf(entry.key))}
          />
        ))}
      </ul>
      <footer className={styles.listFoot}>
        <span className={styles.muted}>{messages.readyCount(ready)}</span>
        <button type="button" className={styles.primary} disabled={ready === 0 || local.creating} onClick={next}>
          {messages.next}
        </button>
      </footer>
    </div>
  );
}

const SHARE: Record<LocalEntry["state"], number> = { waiting: 0, reading: 50, read: 100, failed: 100 };

function FileRow({ entry, onRetry, onRemove }: { entry: LocalEntry; onRetry: () => void; onRemove: () => void }) {
  const failed = entry.state === "failed";
  return (
    <li className={styles.file} data-state={entry.state}>
      <span className={styles.name}>{entry.file.name}</span>
      <span className={styles.muted}>{entry.metadata ? clock(entry.metadata.duration) : ""}</span>
      <span className={styles.bar}>
        <span style={{ width: `${SHARE[entry.state]}%` }} />
      </span>
      <span className={failed ? styles.failed : styles.muted}>
        {messages.fileState[entry.state]}
        {failed && (
          <>
            {"·"}
            <button type="button" className={styles.link} onClick={onRetry}>
              {messages.retryRead}
            </button>
          </>
        )}
      </span>
      <button
        type="button"
        className={styles.remove}
        aria-label={messages.removeFile(entry.file.name)}
        onClick={onRemove}
      >
        ×
      </button>
    </li>
  );
}
