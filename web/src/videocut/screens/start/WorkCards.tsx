import { Ellipsis, Pencil, Play, Trash2 } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { useEffect, useRef, useState } from "react";

import type { ProjectSummary } from "../../api/client";
import { sampleFiles } from "../../app/example";
import { useBeginWork, useLocalFiles } from "../../app/features";
import { useEntryOf } from "../../app/localImport";
import { fileThumbnailURL, frameURL } from "../../app/media";
import { useNav } from "../../app/nav";
import { useObjectURL } from "../../app/resources";
import { keepDraft, uploadDraftVisible } from "../../app/uploadDraft";
import { useRemoveWork, useRename, useWork, useWorks } from "../../app/works";
import { draftCoverFile } from "../../lib/cover";
import { ConfirmDialog } from "../../ui/ConfirmDialog";
import { Empty } from "../../ui/Empty";
import { messages as m } from "../../ui/messages";
import { RetryImage } from "../../ui/RetryImage";
import { useToast } from "../../ui/Toast";
import { useWindowRoot } from "../../ui/windowRoot";
import sampleFront from "./sample-front.webp";
import sampleMiddle from "./sample-middle.webp";
import styles from "./start.module.css";

export function stateLine(work: ProjectSummary) {
  switch (work.state) {
    case "failed":
      return m.renderFailed;
    case "uploading":
      return m.draft;
    case "queued":
    case "generating":
      return m.rendering;
    case "ready":
    case "exporting":
    case "exported":
      return m.rendered;
    default:
      return m.draft;
  }
}

export function editedAt(value: string, now = new Date()) {
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return "";
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (at >= today) {
    const minutes = Math.floor((now.getTime() - at.getTime()) / 60000);
    return minutes < 1 ? m.justNow : minutes < 60 ? m.minutesAgo(minutes) : m.hoursAgo(Math.floor(minutes / 60));
  }
  today.setDate(today.getDate() - 1);
  if (at >= today) return m.yesterday;
  return at.toLocaleDateString("zh-CN", {
    year: at.getFullYear() === now.getFullYear() ? undefined : "numeric",
    month: "long",
    day: "numeric",
  });
}

function Example() {
  const begin = useBeginWork();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => controller.current?.abort(), []);
  async function start() {
    setBusy(true);
    const abort = new AbortController();
    controller.current = abort;
    try {
      const files = await sampleFiles(abort.signal);
      if (!abort.signal.aborted) await begin(files, m.sampleName);
    } catch {
      if (!abort.signal.aborted) toast(m.createFailed);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className={styles.empty}>
      <div aria-hidden="true">
        <img src="/assets/venus/cover-1.webp" alt="" />
        <img src={sampleMiddle} alt="" />
        <img src={sampleFront} alt="" />
      </div>
      <div>
        <h3>{m.noWorks}</h3>
        <p>{m.emptyHint}</p>
      </div>
      <button type="button" disabled={busy} onClick={() => void start()}>
        <Play size={15} />
        {m.trySample}
      </button>
    </div>
  );
}

export function WorkCards() {
  const works = useWorks();
  useEffect(() => {
    for (const work of works.data ?? []) {
      if (work.state === "upload_interrupted" || work.state === "uploading") keepDraft(work);
    }
  }, [works.data]);
  const [deleting, setDeleting] = useState<ProjectSummary>();
  const remove = useRemoveWork();
  const toast = useToast();
  // Recompute relative dates even when a successful poll returned identical projects.
  const now = new Date(works.dataUpdatedAt);
  const projects = works.data
    ?.filter((w) => !w.sample && uploadDraftVisible(w))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return (
    <section className={styles.works} aria-label={m.works}>
      <h2>
        {m.works} {!works.isError && <small>{projects?.length}</small>}
      </h2>
      {works.isError ? (
        <Empty
          text={m.worksFailed}
          action={
            <button type="button" disabled={works.isFetching} onClick={() => void works.refetch()}>
              {m.retry}
            </button>
          }
        />
      ) : projects?.length === 0 ? (
        <Example />
      ) : (
        <div className={styles.grid}>
          {projects?.map((work) => (
            <Card now={now} key={work.id} work={work} onDelete={() => setDeleting(work)} />
          ))}
        </div>
      )}
      {deleting && (
        <ConfirmDialog
          title={m.deleteHeading}
          message={m.deleteBody(deleting.name, deleting.state === "uploading" || stateLine(deleting) === m.rendering)}
          confirm={m.delete}
          onCancel={() => setDeleting(undefined)}
          onConfirm={() => {
            setDeleting(undefined);
            remove.mutateAsync(deleting.id).then(
              () => toast(m.deleted),
              () => toast(m.deleteFailed),
            );
          }}
        />
      )}
    </section>
  );
}

function Card({ work, now, onDelete }: { work: ProjectSummary; now: Date; onDelete: () => void }) {
  const nav = useNav();
  const root = useWindowRoot();
  const rename = useRename(work.id);
  const input = useRef<HTMLInputElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const [name, setName] = useState<string>();
  const [warning, setWarning] = useState("");
  const state = stateLine(work);
  const editing = name !== undefined;
  const close = () => {
    setName(undefined);
    setWarning("");
  };
  useEffect(() => {
    if (editing) input.current?.select();
  }, [editing]);
  async function save() {
    if (rename.isPending) return;
    const next = name?.trim();
    if (!next) return setWarning(m.emptyName);
    if (next === work.name) return close();
    try {
      await rename.mutateAsync(next);
      close();
    } catch {
      setWarning(m.renameFailed);
    }
  }
  const statusLine = (
    <span className={styles.state} id={"state-" + work.id}>
      <time title={new Date(work.updatedAt).toLocaleString()} dateTime={work.updatedAt}>
        {editedAt(work.updatedAt, now)}
      </time>
      {" · "}
      <span className={state === m.rendering ? styles.mint : state === m.renderFailed ? styles.red : undefined}>
        {state}
      </span>
    </span>
  );
  return (
    <article className={styles.card}>
      <button
        type="button"
        className={styles.open}
        aria-label={work.name}
        aria-describedby={"state-" + work.id}
        onClick={() => nav.openWork(work.id)}
      >
        <Cover work={work} />
        {!editing && <strong title={work.name}>{work.name}</strong>}
        {!editing && statusLine}
      </button>
      {editing && (
        <div className={styles.editor}>
          <input
            ref={input}
            value={name}
            readOnly={rename.isPending}
            aria-label={m.renameWork}
            aria-invalid={!!warning}
            onChange={(e) => {
              setName(Array.from(e.target.value).slice(0, 60).join(""));
              setWarning("");
            }}
            onBlur={close}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Escape") {
                e.preventDefault();
                close();
                more.current?.focus();
              }
              if (e.key === "Enter") void save();
            }}
          />
          {warning && <span role="alert">{warning}</span>}
        </div>
      )}
      {editing && statusLine}
      <DropdownMenu.Root>
        <DropdownMenu.Trigger ref={more} className={styles.more} aria-label={m.moreActions(work.name)}>
          <Ellipsis size={24} aria-hidden="true" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal container={root?.current}>
          <DropdownMenu.Content
            className={styles.menu}
            align="end"
            side="top"
            sideOffset={2}
            onCloseAutoFocus={(e) => {
              if (input.current) e.preventDefault();
            }}
          >
            <DropdownMenu.Item onSelect={() => setName(work.name)}>
              <Pencil size={14} aria-hidden="true" />
              {m.renameWork}
            </DropdownMenu.Item>
            <DropdownMenu.Item className={styles.red} onSelect={onDelete}>
              <Trash2 size={14} aria-hidden="true" />
              {m.delete}
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </article>
  );
}
function Cover({ work }: { work: ProjectSummary }) {
  const src =
    (work.coverFileId && fileThumbnailURL(work.id, work.coverFileId)) ||
    (work.coverAssetId && frameURL(work.id, work.coverAssetId, work.coverAt ?? 0));
  return src ? (
    <RetryImage key={src} src={src} className={styles.cover} fallback={<span className={styles.cover} />} />
  ) : (
    <LocalCover projectId={work.id} />
  );
}

function LocalCover({ projectId }: { projectId: string }) {
  const { entries } = useLocalFiles();
  const entryOf = useEntryOf(entries, projectId);
  const hasLocalFrame = entries.some((entry) => entry.projectId === projectId && entry.frame);
  const { data } = useWork(projectId, hasLocalFrame);
  const first = data && draftCoverFile(data.files);
  const src = useObjectURL(first && entryOf(first)?.frame);
  return src ? <img className={styles.cover} src={src} alt="" /> : <span className={styles.cover} />;
}
