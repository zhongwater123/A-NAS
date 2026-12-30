import { Check, ChevronLeft, ChevronRight, Film, Folder, HardDrive } from "lucide-react";
import { useState } from "react";

import type { FileEntry } from "../../../api.generated";
import { formatBytes } from "../../../lib/bytes";
import type { Project } from "../../api/client";
import { keyOf, MAX_FILES, type NasVideo, projectFileKey, useNasListing, useNasRead } from "../../app/shell";
import { nasFailureText } from "../../ui/errors";
import { nasText as m } from "../../ui/messages/nas";
import styles from "./nas.module.css";

const PAGE_SIZE = 30;
type PathItem = Pick<FileEntry, "name" | "id" | "spaceId">;

const entryKey = (entry: FileEntry) => keyOf({ name: entry.name, size: entry.sizeBytes }, Date.parse(entry.modifiedAt));

export function NasPicker({
  onBack,
  onPick,
  work,
  recoverable,
}: {
  onBack: () => void;
  /** folderName is the folder every video is directly in; none for several, or a space's own top. */
  onPick: (items: NasVideo[], folderName?: string) => Promise<void>;
  work?: Project;
  recoverable?: ReadonlySet<string>;
}) {
  const [path, setPath] = useState<PathItem[]>([]);
  const [page, setPage] = useState(0);
  const [chosen, setChosen] = useState(new Map<string, FileEntry>());
  // The names of the folders visited, by id: a space's top has no id.
  const [folders, setFolders] = useState(new Map<string, string>());
  const reading = useNasRead((items) => {
    const [parent, ...others] = new Set(items.map(({ entry }) => entry.parentId));
    return onPick(items, others.length ? undefined : folders.get(parent ?? ""));
  });
  const folder = path.at(-1);
  const listing = useNasListing(folder);
  const items = listing.data ?? [];
  const pages = Math.ceil(items.length / PAGE_SIZE);
  const current = Math.min(page, Math.max(pages - 1, 0));
  const selected = Array.from(chosen.values());
  // Mirror inspectBatch's identity before fetching any bytes. A missing
  // original already owns a slot, even when the project is otherwise full.
  const attached = new Set(work?.files.map(projectFileKey));
  const choice = (files: FileEntry[]) => ({
    keys: new Set(files.map(entryKey)),
    count: (work?.fileCount ?? 0) + files.filter((file) => !recoverable?.has(entryKey(file))).length,
  });
  const now = choice(selected);
  const full = now.count >= MAX_FILES;
  function reason(entry: FileEntry, { keys, count } = now) {
    const key = entryKey(entry);
    if (keys.has(key) || (attached.has(key) && !recoverable?.has(key))) return m.already;
    if (count >= MAX_FILES && !recoverable?.has(key)) return m.full;
  }
  // The videos of this folder alone, on all its pages: not those of the
  // folders in it.
  const videos = items.filter((entry): entry is FileEntry => entry.kind === "file");
  const unchosen = videos.filter((entry) => !chosen.has(entry.id));
  const free = unchosen.some((entry) => !reason(entry));
  const left = unchosen.filter((entry) => reason(entry) === m.full).length;
  const total = selected.reduce((sum, file) => sum + file.sizeBytes, 0);
  const title = [m.title, ...path.map((part) => part.name)].join(" / ");

  function visit(parts: PathItem[]) {
    setPage(0);
    setPath(parts);
    const entered = parts.at(-1);
    if (entered?.id) setFolders(new Map(folders).set(entered.id, entered.name));
  }
  function toggle(entry: FileEntry) {
    reading.clearError();
    const next = new Map(chosen);
    if (next.has(entry.id)) next.delete(entry.id);
    else next.set(entry.id, entry);
    setChosen(next);
  }
  function toggleAll() {
    reading.clearError();
    const next = new Map(chosen);
    if (free) {
      // In the order listed, until the project is full.
      const taken = choice(selected);
      for (const entry of unchosen) {
        if (reason(entry, taken)) continue;
        next.set(entry.id, entry);
        taken.keys.add(entryKey(entry));
        if (!recoverable?.has(entryKey(entry))) taken.count++;
      }
    } else for (const entry of videos) next.delete(entry.id);
    setChosen(next);
  }
  if (reading.progress) {
    const { index, percent, name } = reading.progress;
    return (
      <section className={styles.reader} aria-label={m.title}>
        <div role="status">{name ? m.progress(index, selected.length) : m.saving}</div>
        <span className={styles.name} title={name}>
          {name}
        </span>
        <progress aria-label={m.progress(index, selected.length)} max={100} value={percent} />
        <span>{percent}%</span>
        <button type="button" className={styles.action} disabled={!name} onClick={reading.cancel}>
          {m.stop}
        </button>
      </section>
    );
  }

  return (
    <section className={styles.panel} aria-label={m.title}>
      <div className={styles.bar}>
        <button
          type="button"
          aria-label={folder ? m.up : m.sources}
          title={folder ? m.up : m.sources}
          onClick={() => (folder ? visit(path.slice(0, -1)) : onBack())}
        >
          <ChevronLeft size={19} />
        </button>
        <strong className={styles.name} title={title}>
          {folder?.name ?? m.title}
        </strong>
        {videos.length > 0 && (
          <button
            type="button"
            className={styles.all}
            disabled={!free && unchosen.length === videos.length}
            onClick={toggleAll}
          >
            {free || unchosen.length === videos.length ? m.all : m.none}
          </button>
        )}
        {pages > 1 && (
          <>
            <button type="button" aria-label={m.previous} disabled={!current} onClick={() => setPage(current - 1)}>
              <ChevronLeft size={17} />
            </button>
            <small>
              {current + 1} / {pages}
            </small>
            <button
              type="button"
              aria-label={m.next}
              disabled={current + 1 >= pages}
              onClick={() => setPage(current + 1)}
            >
              <ChevronRight size={17} />
            </button>
          </>
        )}
      </div>
      <div className={styles.list} key={JSON.stringify([folder?.spaceId, folder?.id, current])}>
        {listing.isPending ? (
          <span role="status">{m.loading}</span>
        ) : listing.isError ? (
          <div role="alert">
            {folder ? m.unavailableFolder : m.unavailable}
            <button type="button" onClick={() => void listing.refetch()}>
              {m.retry}
            </button>
          </div>
        ) : items.length === 0 ? (
          <span role="status">{folder ? m.empty : m.unavailable}</span>
        ) : (
          items.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE).map((entry) =>
            entry.kind === "directory" ? (
              <button type="button" key={entry.id || entry.spaceId} onClick={() => visit([...path, entry])}>
                {folder ? <Folder size={18} /> : <HardDrive size={18} />}
                <span className={styles.name} title={entry.name}>
                  {entry.name}
                </span>
                <ChevronRight size={16} />
              </button>
            ) : (
              <button
                type="button"
                key={entry.id}
                aria-pressed={chosen.has(entry.id)}
                aria-label={entry.name}
                disabled={!chosen.has(entry.id) && Boolean(reason(entry))}
                onClick={() => toggle(entry)}
              >
                <Film size={18} />
                <span className={styles.name} title={entry.name}>
                  {entry.name}
                </span>
                <small>{(!chosen.has(entry.id) && reason(entry)) || formatBytes(entry.sizeBytes)}</small>
                <span className={styles.box}>{chosen.has(entry.id) && <Check size={13} />}</span>
              </button>
            ),
          )
        )}
      </div>
      <small>{full ? m.limit(MAX_FILES, left) : m.limits}</small>
      {reading.error && <div role="alert">{m.failed(reading.error.name, nasFailureText(reading.error))}</div>}
      <div className={styles.footer}>
        <span>
          {m.selected(chosen.size)}
          {chosen.size > 0 && " · " + formatBytes(total)}
        </span>
        {chosen.size > 0 && (
          <button
            type="button"
            onClick={() => {
              setChosen(new Map());
              reading.clearError();
            }}
          >
            {m.clear}
          </button>
        )}
        <button
          type="button"
          className={styles.action}
          disabled={!chosen.size}
          onClick={() => void reading.start(selected)}
        >
          {reading.error ? m.retryRead : m.import}
        </button>
      </div>
    </section>
  );
}
