// The import panel (M2-1) and 下一步 (M2-2): files dropped or chosen are
// read in the browser, nothing is uploaded; the list shows each one as it
// is read, and once one is read 下一步 makes the project and opens it. The
// list stays the project's (继续选择 adds to it) until it is closed or the
// project starts generating.
import { type DragEvent, useEffect, useMemo, useRef, useState } from "react";

import { carriesFiles, chooseFiles, pickedFromDrop, pickedFromInput } from "../../../lib/pickedFiles";
import { isIOS } from "../../../lib/touch";
import type { Project } from "../../api/client";
import { failureOf } from "../../app/announce";
import { leavePanel, useLocalImport } from "../../app/features";
import { type Added, ListEmptied, type LocalEntry, projectFileKey } from "../../app/localImport";
import { useNav } from "../../app/nav";
import { isGone, useWork } from "../../app/works";
import { daysName } from "../../lib/days";
import { ACCEPT } from "../../lib/localRead";
import { editable } from "../../lib/pages";
import { clock } from "../../lib/time";
import { limitText } from "../../ui/errors";
import { messages } from "../../ui/messages";
import { useToast } from "../../ui/Toast";
import styles from "./start.module.css";

// told is what add left, in the panel's words; nothing when it took all.
function told(added: Added, given: number): string[] {
  const said: string[] = [];
  if (added.tooLarge) said.push(messages.skippedLarge(added.tooLarge));
  if (added.format) said.push(messages.skippedFormat(added.format));
  if (added.overLimit) said.push(messages.tookFirst200);
  const refused = added.tooLarge + added.format + added.overLimit;
  if (given > 0 && added.keys.length === 0 && refused === 0) said.push(messages.chosenAlready);
  return said;
}

export function ImportPanel() {
  const local = useLocalImport();
  const toast = useToast();
  const [over, setOver] = useState(false);
  const take = (files: File[]) =>
    local.add(files).then(
      (added) => {
        if (added && local.isCurrent()) for (const sentence of told(added, files.length)) toast(sentence);
      },
      // Only adding to the list's project asks the server, and can fail.
      () => {
        if (local.isCurrent()) toast(messages.addFailed);
      },
    );
  const choose = () => chooseFiles({ accept: ACCEPT, multiple: true }, (files) => void take(files));
  // 选择文件夹 takes every file in the folder chosen and the folders in it,
  // as a dropped folder (M2-1, 用户 12-11): the system's picker chooses
  // either files or a folder, so each has its own button.
  // A browser that cannot pick a folder (iOS Safari: no webkitdirectory)
  // would open a plain file picker of any type: no button there (交叉评审).
  const folderInput = useRef<HTMLInputElement | null>(null);
  const folders = picksFolders();
  const chooseFolder = () => folderInput.current?.click();
  const drop = (event: DragEvent) => {
    if (!carriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    setOver(false);
    // Folders are walked for their files (pickedFromDrop).
    void pickedFromDrop(event.dataTransfer).then((picked) => take(ownFiles(picked.map(({ file }) => file))));
  };
  // Leaving the panel, not moving onto one of its rows or buttons.
  const dragLeave = (event: DragEvent) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false);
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
      <div className={styles.dropTarget} onDragOver={dragOver} onDragLeave={dragLeave} onDrop={drop}>
        {local.project ? (
          <ProjectList
            workId={local.project}
            entries={local.entries}
            onChoose={choose}
            onChooseFolder={folders ? chooseFolder : undefined}
          />
        ) : local.entries.length === 0 ? (
          // The whole empty panel opens the picker (PRD M2-1 点任意处或按钮):
          // the pointer's short cut to 选择视频, which the keyboard reaches
          // as the button it is.
          // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- 选择视频 inside is the control
          <div className={styles.dropZone} onClick={choose}>
            <strong>{messages.dropHere}</strong>
            <small>{messages.dropHint}</small>
            {/* A button's click stays its own: the panel does not open its
                picker as well. */}
            <button
              type="button"
              className={styles.primary}
              onClick={(event) => {
                event.stopPropagation();
                choose();
              }}
            >
              {messages.chooseVideos}
            </button>
            {/* 选择文件夹 right under 选择视频, in small underlined words
                (用户 12-16): the second way in, not a second button. */}
            {folders && (
              <button
                type="button"
                className={styles.folder}
                onClick={(event) => {
                  event.stopPropagation();
                  chooseFolder();
                }}
              >
                {messages.chooseFolder}
              </button>
            )}
          </div>
        ) : (
          <FileList entries={local.entries} onChoose={choose} onChooseFolder={folders ? chooseFolder : undefined} />
        )}
      </div>
      {folders && (
        <input
          ref={(element) => {
            folderInput.current = element;
            element?.setAttribute("webkitdirectory", "");
          }}
          type="file"
          multiple
          hidden
          aria-label={messages.chooseFolder}
          onChange={(event) => {
            const files = ownFiles(pickedFromInput(event.target.files).map(({ file }) => file));
            event.target.value = "";
            if (files.length) void take(files);
          }}
        />
      )}
    </section>
  );
}

// picksFolders says whether this browser's file picker can choose a folder.
// Phones' browsers may have webkitdirectory and still open a plain file
// picker (Chrome for Android); iOS Safari has none (交叉评审 #1076). A touch
// screen on a desktop's Chromium picks folders, so the pointer is not asked.
const picksFolders = () =>
  typeof HTMLInputElement !== "undefined" &&
  "webkitdirectory" in HTMLInputElement.prototype &&
  !isIOS() &&
  !/Android/.test(navigator.userAgent);

// ownFiles leaves out what the system keeps in a folder, as .DS_Store,
// AppleDouble's ._ files and Windows' Thumbs.db: not the member's files, so
// not counted as unsupported ones (交叉评审 #1076).
const ownFiles = (files: File[]) => files.filter((file) => !/^\.|^(thumbs\.db|desktop\.ini)$/i.test(file.name));

// ProjectList is the list once 下一步 made its project: × takes a file out
// of the project. 关闭 frees the panel for another project.
function ProjectList({
  workId,
  entries,
  onChoose,
  onChooseFolder,
}: {
  workId: string;
  entries: readonly LocalEntry[];
  onChoose: () => void;
  onChooseFolder?: () => void;
}) {
  const work = useWork(workId);
  const state = work.data?.state;
  // Gone only by the server's not_found: a failed read may succeed the next time.
  const gone = isGone(work.error);
  useEffect(() => {
    if (gone || (state && !editable(state))) leavePanel(workId);
  }, [gone, state, workId]);
  return (
    <FileList
      entries={entries}
      onChoose={onChoose}
      onChooseFolder={onChooseFolder}
      project={work.data}
      onClose={() => leavePanel(workId)}
    />
  );
}

function FileList({
  entries,
  onChoose,
  onChooseFolder,
  project,
  onClose,
}: {
  entries: readonly LocalEntry[];
  onChoose: () => void;
  onChooseFolder?: () => void;
  project?: Project;
  onClose?: () => void;
}) {
  const local = useLocalImport();
  const nav = useNav();
  const toast = useToast();
  const read = entries.filter((entry) => entry.state === "read" || entry.state === "failed").length;
  const ready = entries.filter((entry) => entry.state === "read").length;
  const length = entries.reduce((sum, entry) => sum + (entry.metadata?.duration ?? 0), 0);
  const days = daysName(entries.map((entry) => entry.metadata?.takenAt));
  // Each entry's file in the project, by its key: one map, not a search a row.
  const fileIds = useMemo(() => new Map(project?.files.map((file) => [projectFileKey(file), file.id])), [project]);
  const fileIdOf = (key: string) => fileIds.get(key);
  const percent = entries.length === 0 ? 0 : (read / entries.length) * 100;
  const next = () => {
    if (local.project) return nav.openWork(local.project);
    local.create().then(
      (work) => {
        if (local.isActive(work.id)) nav.openWork(work.id);
      },
      // Every file was taken off while it was made: the list is empty, as
      // asked. A limit, as the projects a member keeps, is said as it is.
      (error: unknown) => {
        if (!(error instanceof ListEmptied)) toast(limitText(failureOf(error)) ?? messages.createFailed);
      },
    );
  };
  return (
    <div className={styles.list}>
      <div className={styles.total} style={{ width: `${percent}%` }} />
      <header className={styles.listHead}>
        {project && (
          <span className={styles.projectName} title={project.name}>
            {project.name}
          </span>
        )}
        <span>{messages.fileCount(entries.length)}</span>
        <span className={styles.muted}>{`${clock(length)}·${days}`}</span>
        <span className={styles.spacer} />
        <span className={styles.muted}>{messages.importProgress(read, entries.length)}</span>
        <button type="button" className={styles.link} onClick={onChoose}>
          {messages.chooseMore}
        </button>
        {onChooseFolder && (
          <button type="button" className={styles.link} onClick={onChooseFolder}>
            {messages.chooseFolder}
          </button>
        )}
        {onClose && (
          <button type="button" className={styles.close} onClick={onClose}>
            {messages.close}
          </button>
        )}
      </header>
      <ul className={styles.files}>
        {entries.map((entry) => {
          const fileId = fileIdOf(entry.key);
          // In the project, × waits until the server lists the file.
          const onRemove = local.project && !fileId ? undefined : () => local.remove(entry.key, fileId);
          return <FileRow key={entry.key} entry={entry} onRetry={() => local.retry(entry.key)} onRemove={onRemove} />;
        })}
      </ul>
      <footer className={styles.listFoot}>
        <span className={styles.muted}>{messages.readyCount(ready)}</span>
        <button
          type="button"
          className={styles.primary}
          disabled={!local.project && (ready === 0 || local.creating)}
          onClick={next}
        >
          {messages.next}
        </button>
      </footer>
    </div>
  );
}

const SHARE: Record<LocalEntry["state"], number> = { waiting: 0, reading: 50, read: 100, failed: 100 };

function FileRow({
  entry,
  onRetry,
  onRemove,
}: {
  entry: LocalEntry;
  onRetry: () => void;
  onRemove?: () => Promise<unknown>;
}) {
  const failed = entry.state === "failed";
  // One × at a time: a second click would ask to remove a file already gone.
  const [removing, setRemoving] = useState(false);
  const remove = () => {
    if (!onRemove) return;
    setRemoving(true);
    void onRemove().finally(() => setRemoving(false));
  };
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
        disabled={!onRemove || removing}
        onClick={remove}
      >
        ×
      </button>
    </li>
  );
}
