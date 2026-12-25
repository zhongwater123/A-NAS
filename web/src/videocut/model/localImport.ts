// The files read in the browser (docs/architecture/venus-start-prepare.md,
// 本机导入; docs/specs/venus.md#本机文件), a desktop-level resource
// (资源分级): the files themselves, what was read of them and their first
// frames live here, outside React, so closing VideoCut's window keeps them;
// a reload loses them. Files are read 4 at a time (importPool); each one
// read, or failed, is told to the server at once once its project exists,
// and the project is reported (报到) every 30 seconds while some of its
// files are still waiting to be read.
import { APIError } from "../../api/client";
import { requestKey } from "../../api/requestKey";
import {
  addFiles,
  cancelImport,
  createProject,
  deleteProject,
  isGone,
  isLasting,
  isPastImport,
  isTooManyFiles,
  isTooManyProjects,
  type LocalFile,
  type Project,
  putFileThumbnail,
  type ResumeFiles,
  removeFile,
  report,
  updateSelection,
} from "../api/client";
import { type Metadata, readFirstFrame, readMetadata, refusal } from "../lib/localRead";
import { isUnsent } from "../lib/pages";
import { createImportTracking } from "./importTracking";
import { importPool, pool } from "./pool";

export const MAX_FILES = 200;
const REPORT_EVERY = 30_000;
const THUMBNAIL_MAX_ATTEMPTS = 3;
const THUMBNAIL_TRANSFER_TIMEOUT = 30_000;
// 约N分钟 waits for 3 files read, or one read after 10 seconds: a first
// short clip says little of the rest (2026-12-02 用户决定).
const ESTIMATE_AFTER = { files: 3, seconds: 10 };

export type ReadState = "waiting" | "reading" | "read" | "failed";

/** A file chosen in this tab, and what was read of it. */
export interface LocalEntry {
  readonly key: string;
  readonly file: File;
  readonly state: ReadState;
  readonly metadata?: Metadata;
  // Absent where the browser could not decode it (Windows without HEVC):
  // the page shows a grey block with the name.
  readonly frame?: Blob;
  // The project it is in; absent while it is only on the start page's list.
  readonly projectId?: string;
}

/** What add took of the files it was given, and why it left the rest. */
export interface Added {
  // The keys of the files taken (keyOf), to follow their reading.
  keys: string[];
  format: number;
  tooLarge: number;
  // Past the 200 a project takes (已取前200段).
  overLimit: number;
}

/** 下一步 found its list empty once the project was made: every file was taken off (×) meanwhile. */
export class ListEmptied extends Error {
  constructor() {
    super("every file was taken off the list");
  }
}

export class ResumeSelectionChanged extends Error {}

export interface Reader {
  metadata(file: File): Promise<Metadata>;
  frame(file: File): Promise<Blob>;
}

export interface ImportAPI {
  create(files: LocalFile[], importDraftId?: string, requestKey?: string, folderName?: string): Promise<Project>;
  add(projectId: string, files: LocalFile[]): Promise<Project>;
  thumbnail(projectId: string, fileId: string, jpeg: Blob, signal: AbortSignal): Promise<unknown>;
  remove(projectId: string, fileId: string, ignoreAllFailed?: boolean): Promise<Project | undefined>;
  report(projectId: string): Promise<unknown>;
  delete(projectId: string): Promise<unknown>;
  select(projectId: string, files: { fileId: string; selected: boolean }[]): Promise<Project>;
}

/** A file's key: its name, size and modification time, as the server tells files apart. */
export const keyOf = (file: { name: string; size: number }, modified: number) =>
  `${file.name}\u0000${file.size}\u0000${modified}`;
const fileKey = (file: File) => keyOf(file, file.lastModified);
/** A project's file's key, as keyOf makes a local file's. */
export const projectFileKey = (file: Project["files"][number]) => keyOf(file, Date.parse(file.modifiedAt));

interface Entry extends LocalEntry {
  // Its own for as long as it lives: a project made of the start page's
  // list gives its entries a projectId while they are being read.
  id: number;
  // The server has the entry as it is now.
  told: boolean;
  fileId?: string;
  // Not published (noteTransfer): read these only in this store.
  thumbnailSent?: boolean;
  thumbnailFailures?: number;
  // Read again after it failed: selected again once it reads (重试成功自动勾回).
  retried: boolean;
}

export interface Batch {
  keys: readonly string[];
  since: number;
  paused?: number;
}

/** A file of a project the server did not take, which this tab let go: the page says so. */
export interface Refused {
  name: string;
  reason: "over" | "refused";
}

interface Snapshot {
  batches: ReadonlyMap<string, Batch>;
  // By project, until the page's 忽略 (dismissRefused).
  refused: ReadonlyMap<string, readonly Refused[]>;

  entries: readonly LocalEntry[];
  // About how many minutes the files a project has still waiting here take
  // (M3-1): from how fast this tab read them so far, rounded up, at least
  // one, and never growing while they are read.
  minutesLeft: Readonly<Record<string, number>>;
  // The project the start page's list became (下一步): 继续选择 adds to it
  // until its list is closed or the project starts generating.
  panel?: string;
  // This list keeps its identity through 下一步. A new list must not receive
  // a picker or directory scan started for the previous one.
  panelVersion: number;
  creating: boolean;
}

// unframed is a file read without its first frame (a grey block on the
// page), the reason kept in the console.
const unframed = (file: File) => (error: unknown) => {
  console.warn(`Venus has no first frame of ${file.name}`, error);
  return undefined;
};

export function createLocalImport({
  reader = { metadata: readMetadata, frame: readFirstFrame },
  api = {
    create: createProject,
    add: addFiles,
    thumbnail: putFileThumbnail,
    remove: removeFile,
    report,
    delete: deleteProject,
    select: updateSelection,
  },
  run = importPool,
  telemetry,
}: {
  reader?: Reader;
  telemetry?: ReturnType<typeof createImportTracking>;
  api?: ImportAPI;
  run?: <T>(task: () => Promise<T>, foreground?: () => boolean) => Promise<T>;
} = {}) {
  let entries: Entry[] = [];
  let pendingCreate:
    | { id: string; key: string; files: LocalFile[]; sentRead: Set<string>; folderName?: string }
    | undefined;
  let panel: string | undefined;
  let panelVersion = 0;
  const batches = new Map<string, Batch>();
  const refused = new Map<string, readonly Refused[]>();
  let snapshot: Snapshot = { batches, refused, entries, panelVersion, creating: false, minutesLeft: {} };
  // When this tab started reading each project's waiting files, how many
  // it had read then, and how many files it had: more (添加素材) start it again.
  const reading = new Map<string, { since: number; from: number; files: number; minutes?: number }>();
  // The 重试 in flight, by entry: asked again, 重试 answers the same.
  const retrying = new Map<number, Promise<boolean>>();
  const listeners = new Set<() => void>();
  const projectListeners = new Set<(project: Project) => void>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let ids = 0;
  // Repeated 下一步 shares a server request only while it is for the same list.
  // Once bound, a draft stays saved even if the panel is closed before Next returns.
  const creating = new Map<number, { project: Promise<Project>; bound: boolean }>();
  // Files taken off the start page's list (×) while 下一步 was making its
  // project: the server has them, unread, and they are taken out of its
  // list again until it answers, or the project would wait for them and be
  // dropped two minutes later.
  let dropping: { projectId: string; fileId: string }[] = [];
  // How many files this tab is adding to each project that the server has
  // not answered yet: a project's count as last read leaves them out.
  const sending = new Map<string, number>();
  // Each entry's telling under way (tell).
  const telling = new Map<number, Promise<void>>();
  const savingThumbnails = new Map<number, Promise<void>>();
  const runThumbnail = pool(4);
  // Entries added to a project whose whole choice the server has not
  // answered yet (addToProject): none is told alone until it answers, or
  // a refused choice would leave the ones told before it in the project.
  const holding = new Set<number>();

  const unread = (entry: Entry) => entry.state === "waiting" || entry.state === "reading";
  const hasThumbnailToSave = (entry: Entry): entry is Entry & { projectId: string; fileId: string; frame: Blob } =>
    Boolean(
      entry.projectId &&
        entry.told &&
        entry.frame?.type === "image/jpeg" &&
        entry.fileId &&
        !entry.thumbnailSent &&
        (entry.thumbnailFailures ?? 0) < THUMBNAIL_MAX_ATTEMPTS,
    );
  const estimate = () => {
    const minutesLeft: Record<string, number> = {};
    const projects = new Set(entries.map((e) => e.projectId));
    // A project whose files went (跳过, a reload, deleted) starts again.
    for (const projectId of reading.keys()) if (!projects.has(projectId)) reading.delete(projectId);
    for (const projectId of projects) {
      if (!projectId) continue;
      const own = entries.filter((e) => e.projectId === projectId);
      const left = own.filter(unread).length;
      if (left === 0) {
        reading.delete(projectId);
        continue;
      }
      // Only files read count: one that failed at once says nothing of how
      // long the others take.
      const read = own.filter((e) => e.state === "read").length;
      const known = reading.get(projectId);
      const base = known && own.length <= known.files ? known : { since: Date.now(), from: read, files: own.length };
      base.files = own.length;
      reading.set(projectId, base);
      const done = read - base.from;
      const seconds = (Date.now() - base.since) / 1000;
      const enough = done >= ESTIMATE_AFTER.files || (done > 0 && seconds >= ESTIMATE_AFTER.seconds);
      if (enough && seconds > 0) {
        const minutes = Math.max(1, Math.ceil(((seconds / done) * left) / 60));
        base.minutes = Math.min(base.minutes ?? minutes, minutes);
      }
      if (base.minutes) minutesLeft[projectId] = base.minutes;
    }
    return minutesLeft;
  };
  const changed = () => {
    snapshot = {
      batches: new Map(batches),
      refused: new Map(refused),
      entries,
      panel,
      panelVersion,
      creating: creating.has(panelVersion),
      minutesLeft: estimate(),
    };
    for (const listener of listeners) listener();
    keepReporting();
  };
  const patch = (id: number, change: Partial<Entry>) => {
    entries = entries.map((entry) => (entry.id === id ? { ...entry, ...change } : entry));
  };
  const update = (id: number, change: Partial<Entry>) => {
    patch(id, change);
    if (change.state === "read" || change.state === "failed") {
      telemetry?.result(id, change.metadata?.duration ?? 0, change.state === "failed");
    }
    changed();
  };
  // A thumbnail transfer's outcome matters only to reporting and the unload
  // guard: the page already shows the local frame, so it publishes no
  // snapshot (198 transfers re-rendered the start page's list 198 times).
  const noteTransfer = (id: number, change: Pick<Entry, "thumbnailSent" | "thumbnailFailures">) => {
    patch(id, change);
    keepReporting();
  };
  const byId = (id: number) => entries.find((entry) => entry.id === id);
  const find = (key: string, projectId: string | undefined) =>
    entries.find((entry) => entry.key === key && entry.projectId === projectId);
  const answered = (project: Project) => {
    for (const listener of projectListeners) listener(project);
    return project;
  };
  const resetPanel = () => {
    panel = undefined;
    panelVersion++;
  };
  // lost forgets a project that is gone: deleted in another tab, or dropped
  // by the server.
  const lost = (projectId: string) => {
    for (const entry of entries) if (entry.projectId === projectId) parked.delete(entry.id);
    batches.delete(projectId);
    refused.delete(projectId);
    telemetry?.discard(entries.filter((entry) => entry.projectId === projectId).map(({ id }) => id));
    entries = entries.filter((e) => e.projectId !== projectId);
    dropping = dropping.filter((d) => d.projectId !== projectId);
    if (panel === projectId) resetPanel();
    changed();
  };

  // refuse lets go of files the server will not take into the project, and
  // keeps their names for the page to say so.
  const refuse = (projectId: string, files: Entry[], error: unknown) => {
    const gone = new Set(files.map(({ id }) => id));
    for (const id of gone) parked.delete(id);
    telemetry?.discard([...gone]);
    entries = entries.filter((entry) => !gone.has(entry.id));
    for (const id of gone) holding.delete(id);
    const reason = isTooManyFiles(error) ? "over" : "refused";
    refused.set(projectId, [
      ...(refused.get(projectId) ?? []),
      ...files.map(({ file }) => ({ name: file.name, reason }) as const),
    ]);
    changed();
  };

  // local is the entry as the server is told it.
  const local = (entry: Entry): LocalFile => {
    const { file, state, metadata } = entry;
    const told: LocalFile = {
      name: file.name,
      size: file.size,
      modifiedAt: new Date(file.lastModified).toISOString(),
      read: state === "read" || state === "failed",
    };
    if (state === "failed") told.readFailed = true;
    if (state === "read" && metadata) Object.assign(told, metadata);
    return told;
  };

  // A thumbnail is independent of the metadata. Limit concurrency and
  // retry transient failures while this tab still holds the small image.
  function saveThumbnail(id: number): Promise<void> {
    const active = savingThumbnails.get(id);
    if (active) return active;
    const entry = byId(id);
    if (!entry || !hasThumbnailToSave(entry)) return Promise.resolve();
    const { projectId, fileId, frame } = entry;
    const saving = runThumbnail(async () => {
      if (!byId(id)) return;
      try {
        await api.thumbnail(projectId, fileId, frame, AbortSignal.timeout(THUMBNAIL_TRANSFER_TIMEOUT));
      } catch (error) {
        const permanent = error instanceof APIError && [400, 404, 413].includes(error.status);
        const failures = permanent ? THUMBNAIL_MAX_ATTEMPTS : (entry.thumbnailFailures ?? 0) + 1;
        noteTransfer(id, { thumbnailFailures: failures });
        return;
      }
      noteTransfer(id, { thumbnailSent: true });
    }).finally(() => savingThumbnails.delete(id));
    savingThumbnails.set(id, saving);
    return saving;
  }

  function bind(entryId: number, file: { id?: string; hasThumbnail?: boolean } | undefined, told = true) {
    // Let the caller publish the binding, including a whole newly created list,
    // before the thumbnail transfer reads it.
    if (told) queueMicrotask(() => void saveThumbnail(entryId));
    return { told, fileId: file?.id, thumbnailSent: file?.hasThumbnail };
  }

  // tell sends what was read of an entry to its project; one the server
  // did not take is told again with the next 报到. A retry that read is
  // told once it is selected again too. A project generated meanwhile
  // takes nothing more, and is told nothing more. A file refused for good
  // (isLasting, #878) is told as 读取失败 instead, as the server's list may
  // still wait for it, and let go when that is refused too, or when the
  // list is full. An entry's tellings go one after another, so the server
  // never takes an older one last (a failure still being told when 重试
  // reads it).
  function tell(id: number): Promise<void> {
    const next = (telling.get(id) ?? Promise.resolve()).then(() => tellNow(id));
    telling.set(id, next);
    const done = () => {
      if (telling.get(id) === next) telling.delete(id);
    };
    next.then(done, done);
    return next;
  }

  async function tellNow(id: number) {
    const entry = byId(id);
    const projectId = entry?.projectId;
    if (!entry || !projectId || entry.told || unread(entry) || holding.has(id) || paused(id)) return;
    let project: Project;
    try {
      project = answered(await api.add(projectId, [local(entry)]));
    } catch (error) {
      if (isGone(error)) lost(projectId);
      // Past import, no thumbnail can be saved any more.
      else if (isPastImport(error) && byId(id) === entry)
        update(id, { told: true, retried: false, thumbnailSent: true });
      else if (isLasting(error) && byId(id) === entry) {
        console.warn(`Venus's server refused ${entry.file.name}`, error);
        // A full project has not the file in its list: nothing waits for it.
        if (entry.state === "failed" || isTooManyFiles(error)) return refuse(projectId, [entry], error);
        update(id, { state: "failed", metadata: undefined, frame: undefined });
        return tellNow(id);
      }
      return;
    }
    const file = project.files.find((f) => projectFileKey(f) === entry.key);
    if (entry.retried && entry.state === "read") {
      try {
        if (file && !file.selected) answered(await api.select(projectId, [{ fileId: file.id, selected: true }]));
      } catch (error) {
        // Not found, the file was taken out meanwhile: nothing to select.
        if (!isGone(error) && !isPastImport(error)) return;
      }
    }
    // What was told is the entry as it was: one changed meanwhile is told
    // again as it is now.
    if (byId(id) === entry) {
      const binding = bind(id, {
        id: file?.id ?? entry.fileId,
        hasThumbnail: file?.hasThumbnail || entry.thumbnailSent,
      });
      update(id, { ...binding, retried: false });
    } else void saveThumbnail(id);
  }

  // drop takes out of their projects' lists the files taken off the start
  // page's list while 下一步 made it; one the server did not take out is
  // taken out with the next 报到. It answers projectId as it was answered
  // last, when it takes out only that project's.
  async function drop(projectId?: string): Promise<Project | undefined> {
    let last: Project | undefined;
    for (const removal of dropping.filter((d) => !projectId || d.projectId === projectId)) {
      try {
        const removed = await api.remove(removal.projectId, removal.fileId);
        // Its last file taken out, the project was deleted with it.
        if (removed) last = answered(removed);
        else lost(removal.projectId);
      } catch (error) {
        // Not found, the file or the project is gone already; past
        // importing, the project was generated with the file, read.
        if (!isGone(error) && !isPastImport(error)) continue;
      }
      dropping = dropping.filter((d) => d !== removal);
    }
    changed();
    return last;
  }

  // read reads an entry; known is what the server read of it already, as
  // for a file chosen again after a reload: only its frame is wanted.
  // It answers whether the file was read, once the server was told.
  // A paused project never occupies a slot in the shared decoder pool.
  // Park a completed decode before publishing it, and resume queued work later.
  const paused = (id: number) => Boolean(batches.get(byId(id)?.projectId ?? "")?.paused);
  const parked = new Map<number, Partial<Entry>>();
  function publish(id: number, change: Partial<Entry>) {
    if (!byId(id)) return;
    if (paused(id)) parked.set(id, change);
    else update(id, change);
  }
  function read(id: number, known?: Metadata): Promise<boolean> {
    return run(
      async () => {
        const entry = byId(id);
        if (!entry || entry.state !== "waiting" || paused(id)) return;
        update(id, { state: "reading" });
        if (known) {
          const frame = await reader.frame(entry.file).catch(unframed(entry.file));
          update(id, { state: "read", metadata: known, frame, told: true });
          return;
        }
        let metadata: Metadata;
        try {
          metadata = await reader.metadata(entry.file);
        } catch (error) {
          // The page says only 读取失败: the console keeps why (#952).
          console.warn(`Venus could not read ${entry.file.name}`, error);
          publish(id, { state: "failed" });
          return;
        }
        // Without a frame the file still counts as read: its metadata is
        // what the server needs.
        const frame = await reader.frame(entry.file).catch(unframed(entry.file));
        publish(id, { state: "read", metadata, frame });
      },
      () => {
        const entry = byId(id);
        return entry !== undefined && entry.projectId === panel;
      },
    ).then(async () => {
      if (!byId(id)?.told) await tell(id);
      else void saveThumbnail(id);
      return byId(id)?.state === "read";
    });
  }

  // tick is a 报到 for each project with files still waiting to be read in
  // this tab, and tells again what the server did not take.
  async function tick() {
    const waiting = new Set(entries.filter((e) => e.projectId && unread(e)).map((e) => e.projectId as string));
    await Promise.all(
      [...waiting].map((id) =>
        api.report(id).catch((error: unknown) => {
          if (isGone(error)) lost(id);
        }),
      ),
    );
    if (dropping.length > 0) await drop();
    await Promise.all(entries.filter((e) => e.projectId && !e.told && !unread(e)).map((e) => tell(e.id)));
    await Promise.all(entries.filter(hasThumbnailToSave).map((entry) => saveThumbnail(entry.id)));
  }

  function keepReporting() {
    const needed =
      dropping.length > 0 || entries.some((e) => e.projectId && (unread(e) || !e.told || hasThumbnailToSave(e)));
    if (needed && !timer) timer = setInterval(() => void tick(), REPORT_EVERY);
    if (!needed && timer) {
      clearInterval(timer);
      timer = undefined;
    }
    // Reloading also discards any draft JPEG that has yet to reach the NAS.
    const unsaved = entries.some((entry) => unread(entry) || hasThumbnailToSave(entry));
    if (typeof window === "undefined") return;
    if (unsaved) window.addEventListener("beforeunload", confirmLeaving);
    else window.removeEventListener("beforeunload", confirmLeaving);
  }

  // take adds files to the entries of projectId (undefined: the start
  // page's list), at most room of them, and starts reading them.
  function take(files: File[], projectId: string | undefined, room: number, hold = false) {
    const added: Added = { keys: [], format: 0, tooLarge: 0, overLimit: 0 };
    const taken: Entry[] = [];
    for (const file of files) {
      const why = refusal(file);
      if (why === "format") added.format += 1;
      else if (why === "too_large") added.tooLarge += 1;
      if (why) continue;
      const key = fileKey(file);
      if (find(key, projectId) || taken.some((e) => e.key === key)) continue;
      if (taken.length >= room) {
        added.overLimit += 1;
        continue;
      }
      taken.push({ id: ++ids, key, file, state: "waiting", projectId, told: false, retried: false });
    }
    added.keys = taken.map((entry) => entry.key);
    telemetry?.begin(
      taken.map(({ id }) => id),
      projectId,
    );
    if (hold) for (const entry of taken) holding.add(entry.id);
    entries = [...entries, ...taken];
    changed();
    return { added, taken, reading: taken.map((entry) => read(entry.id)) };
  }

  // makeProject makes the project of the start page's list (下一步).
  async function makeProject(folderName?: string, retryDraftConflict = true): Promise<Project> {
    const makingVersion = panelVersion;
    const draft = entries.filter((e) => !e.projectId);
    if (draft.length === 0) throw new Error("no files to make a project of");
    // A file read while the project is being made was sent unread: it is
    // told after.
    let sentRead = new Set(draft.filter((e) => !unread(e)).map((e) => e.key));
    const importDraftId = telemetry?.draftId;
    let project: Project;
    if (importDraftId) {
      if (pendingCreate?.id !== importDraftId) {
        pendingCreate = { id: importDraftId, key: requestKey(), files: draft.map(local), sentRead, folderName };
      }
      const attempt = pendingCreate;
      sentRead = attempt.sentRead;
      try {
        project = await api.create(attempt.files, attempt.id, attempt.key, attempt.folderName);
        if (pendingCreate === attempt) pendingCreate = undefined;
      } catch (error) {
        const rejectedCurrent = pendingCreate === attempt;
        // A lost response may have committed the work. Keep the same id,
        // key and original file snapshot when 下一步 is tried again.
        if (
          error instanceof APIError &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 408 &&
          error.status !== 429
        ) {
          if (rejectedCurrent) pendingCreate = undefined;
        }
        if (makingVersion !== panelVersion) throw new ListEmptied();
        if (
          retryDraftConflict &&
          rejectedCurrent &&
          error instanceof APIError &&
          error.status === 409 &&
          error.code === "conflict"
        ) {
          telemetry?.replaceDraft(attempt.id);
          return makeProject(folderName, false);
        }
        throw error;
      }
    } else {
      project = await (folderName
        ? api.create(draft.map(local), undefined, undefined, folderName)
        : api.create(draft.map(local))
      ).catch((error: unknown) => {
        if (makingVersion !== panelVersion) throw new ListEmptied();
        throw error;
      });
    }
    const kept = new Set(entries.filter((e) => !e.projectId).map((e) => e.key));
    if (makingVersion !== panelVersion || kept.size === 0) {
      // Every file was taken off (×) meanwhile: no project is wanted. One
      // left behind is dropped two minutes later, or shows on the start
      // page to be deleted.
      await api.delete(project.id).catch(() => undefined);
      throw new ListEmptied();
    }
    answered(project);
    const making = creating.get(makingVersion);
    if (making) making.bound = true;
    for (const file of project.files)
      if (!kept.has(projectFileKey(file))) dropping.push({ projectId: project.id, fileId: file.id });
    const listed = new Map(project.files.map((file) => [projectFileKey(file), file]));
    entries = entries.map((entry) => {
      if (entry.projectId) return entry;
      return {
        ...entry,
        projectId: project.id,
        ...bind(entry.id, listed.get(entry.key), sentRead.has(entry.key)),
      };
    });
    telemetry?.closeDraft(importDraftId);
    batches.set(project.id, { keys: [...kept], since: Date.now() });
    panel = project.id;
    // Files added meanwhile are not in the server's list: it would call the
    // project read without them, and generate it (#878).
    const late = entries.filter((entry) => entry.projectId === project.id && !listed.has(entry.key));
    for (const { id } of late) holding.add(id);
    changed();
    for (const entry of entries) {
      if (entry.projectId === project.id && !entry.told && !unread(entry)) void tell(entry.id);
    }
    const trims = dropping.some((removal) => removal.projectId === project.id);
    if (late.length === 0 && !trims) return project;
    let last: Project | undefined;
    // Before the others are taken out: the last one out deletes the project.
    if (late.length > 0) {
      last = await join(project.id, late).catch((error: unknown) => {
        if (isGone(error)) lost(project.id);
        else refuse(project.id, late, error);
        return undefined;
      });
    }
    if (trims) last = (await drop(project.id)) ?? last;
    if (panel !== project.id) {
      // Closing the panel keeps its files. Clearing them abandons the draft.
      if (!entries.some((entry) => entry.projectId === project.id)) {
        await api.delete(project.id).catch(() => undefined);
      }
      throw new ListEmptied();
    }
    return last ?? project;
  }

  // join adds taken, held until now, to the project's list all at once, not
  // read. Refused, it rejects and none is in it: they stay held until the
  // caller lets them go. The ones read meanwhile are told once it answers.
  async function join(projectId: string, taken: Entry[]): Promise<Project> {
    sending.set(projectId, (sending.get(projectId) ?? 0) + taken.length);
    let project: Project;
    try {
      project = answered(await api.add(projectId, taken.map(local)));
    } finally {
      const left = (sending.get(projectId) ?? 0) - taken.length;
      if (left > 0) sending.set(projectId, left);
      else sending.delete(projectId);
    }
    for (const entry of taken) {
      holding.delete(entry.id);
      if (!byId(entry.id)?.told) void tell(entry.id);
    }
    return project;
  }

  function resumeMissing(project: Project, chosen: File[]): string[] {
    const keys = new Set(chosen.map(fileKey));
    return project.files.filter(isUnsent).flatMap((file) => {
      const key = projectFileKey(file);
      const entry = find(key, project.id);
      const available = entry ? entry.state !== "failed" : file.read && keys.has(key);
      return available ? [] : [file.id];
    });
  }

  return {
    getSnapshot: () => snapshot,
    beginRetry(projectId: string, keys: string[]) {
      batches.set(projectId, { keys, since: Date.now() });
      changed();
    },
    pause(projectId: string, stop: boolean) {
      const batch = batches.get(projectId);
      if (!batch || Boolean(batch.paused) === stop) return;
      const now = Date.now();
      batches.set(projectId, {
        ...batch,
        paused: stop ? now : undefined,
        since: batch.since + (batch.paused ? now - batch.paused : 0),
      });
      changed();
      if (stop) return;
      for (const entry of entries) {
        if (entry.projectId !== projectId || !batch.keys.includes(entry.key)) continue;
        const done = parked.get(entry.id);
        if (done) {
          parked.delete(entry.id);
          update(entry.id, done);
          void tell(entry.id);
        } else if (entry.state === "waiting") void read(entry.id);
      }
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Projects the server answered with, for the window's cache. */
    onProject(listener: (project: Project) => void) {
      projectListeners.add(listener);
      return () => {
        projectListeners.delete(listener);
      };
    },

    /**
     * Files dropped on the start page (导入, 继续选择): on its list until
     * 下一步 makes a project of them, then added to that project.
     */
    async addToPanel(files: File[], fileCount?: number): Promise<Added> {
      if (panel) return this.addToProject(panel, files, fileCount);
      return take(files, undefined, MAX_FILES - entries.filter((e) => !e.projectId).length).added;
    },

    /**
     * Files added to a project (添加素材, 继续选择): the server has them in
     * its list at once, not read, so generating waits for them; each is
     * told again once read. fileCount is the project's count as last read,
     * which takes in files another tab added; without it, this tab's own.
     */
    async addToProject(projectId: string, files: File[], fileCount?: number): Promise<Added> {
      const own = entries.filter((e) => e.projectId === projectId).length;
      const used = fileCount === undefined ? own : fileCount + (sending.get(projectId) ?? 0);
      // The estimate before: files the server did not take leave it as it was.
      const before = reading.get(projectId);
      const kept = before && { ...before };
      const { added, taken } = take(files, projectId, Math.max(0, MAX_FILES - used), true);
      if (taken.length === 0) return added;
      batches.set(projectId, { keys: added.keys, since: Date.now() });
      changed();
      try {
        await join(projectId, taken);
      } catch (error) {
        // By id: their reading has changed the entries since.
        const gone = new Set(taken.map((e) => e.id));
        telemetry?.discard([...gone]);
        entries = entries.filter((e) => !gone.has(e.id));
        for (const id of gone) holding.delete(id);
        if (kept) reading.set(projectId, kept);
        changed();
        throw error;
      }
      return added;
    },

    // A lost POST response may already have created this work. Replay only
    // the exact same import. Never mix its files into a later selection.
    beginWork(files: File[], folderName?: string) {
      const draft = entries.filter((entry) => !entry.projectId);
      const replay =
        pendingCreate &&
        pendingCreate.id === telemetry?.draftId &&
        pendingCreate.folderName === folderName &&
        draft.length === files.length &&
        draft.every((entry, i) => entry.key === fileKey(files[i]));
      if (!replay) {
        for (const entry of draft) this.forget(entry.key);
        if (!take(files, undefined, MAX_FILES).taken.length) return;
      }
      const version = panelVersion;
      return this.create(folderName).catch((error: unknown) => {
        if (version === panelVersion && !pendingCreate) {
          for (const entry of entries) if (!entry.projectId) this.forget(entry.key);
        }
        throw error;
      });
    },

    /** 下一步: the project of the start page's list, with what is read of it so far. */
    create(folderName?: string): Promise<Project> {
      const version = panelVersion;
      const pending = creating.get(version);
      if (pending) return pending.project;
      const abandoned = [...creating.values()].filter((making) => !making.bound).map((making) => making.project);
      const project = makeProject(folderName)
        .catch(async (error: unknown) => {
          if (!isTooManyProjects(error) || abandoned.length === 0) throw error;
          // An older request may still occupy a quota slot until its project is deleted.
          await Promise.allSettled(abandoned);
          if (version !== panelVersion) throw new ListEmptied();
          return makeProject(folderName);
        })
        .finally(() => {
          creating.delete(version);
          changed();
        });
      creating.set(version, { project, bound: false });
      changed();
      return project;
    },

    /** Frees the start page's list when it is closed or its project starts generating. */
    leavePanel(projectId: string) {
      if (panel !== projectId) return;
      resetPanel();
      changed();
    },

    /** Takes a file off the start page's list before 下一步. */
    forget(key: string) {
      const discarded = find(key, undefined);
      if (!discarded) return;
      telemetry?.discard([discarded.id]);
      entries = entries.filter((e) => e.projectId || e.key !== key);
      if (!entries.some((entry) => !entry.projectId)) {
        telemetry?.closeDraft();
        pendingCreate = undefined;
        // Keep a plain empty list available to its pending folder scan.
        if (creating.has(panelVersion)) resetPanel();
      }
      changed();
    },

    /** 重试: reads a file whose reading failed again; once read it is selected again. It answers whether it read. */
    async retry(key: string, projectId: string | undefined): Promise<boolean> {
      const entry = find(key, projectId);
      if (!entry) return false;
      const going = retrying.get(entry.id);
      if (going) return going;
      if (entry.state === "read" && entry.retried && !entry.told) {
        // The browser decoded the file but the last retry never reached
        // the NAS. Resend the result without decoding the same file again.
        const done = tell(entry.id)
          .then(() => Boolean(byId(entry.id)?.told))
          .finally(() => retrying.delete(entry.id));
        retrying.set(entry.id, done);
        return done;
      }
      if (entry.state !== "failed") return entry.state === "read";
      telemetry?.begin([entry.id], projectId);
      update(entry.id, { state: "waiting", retried: true, told: false });
      const done = read(entry.id).finally(() => retrying.delete(entry.id));
      retrying.set(entry.id, done);
      return done;
    },

    // The dialog pauses new reads. Settle already-sent reports before
    // cancelling, so they cannot recreate files after a successful stop.
    async cancelBatch(projectId: string, files: Project["files"]) {
      const keys = new Set(files.map(projectFileKey));
      const batch = entries.filter((entry) => entry.projectId === projectId && keys.has(entry.key));
      await Promise.all(batch.map((entry) => telling.get(entry.id)));
      const left = await cancelImport(
        projectId,
        files.map((file) => file.id),
      );
      if (!left) {
        lost(projectId);
        return;
      }
      // Invalidate even an in-flight local decode when another tab read
      // the file successfully. A late failure must not overwrite its result.
      const cancelled = new Set(batch.map((e) => e.id));
      const kept = new Map(left.files.map((file) => [file.id, file]));
      for (const id of cancelled) parked.delete(id);
      telemetry?.discard([...cancelled]);
      entries = entries.flatMap((entry): Entry[] => {
        if (!cancelled.has(entry.id)) return [entry];
        const file = entry.fileId && kept.get(entry.fileId);
        if (!file || !file.read || file.readFailed) return [];
        return [
          {
            ...entry,
            id: ++ids,
            state: "read",
            metadata: serverMetadata(file),
            told: true,
            retried: false,
            thumbnailSent: file.hasThumbnail,
          },
        ];
      });
      changed();
      return answered(left);
    },

    /**
     * Ignoring failures keeps an empty draft for replacement files.
     * Skipping the last non-failed file still deletes the project.
     */
    async skip(projectId: string, fileId: string, key: string, ignoreAllFailed = false): Promise<Project | undefined> {
      const removed = ignoreAllFailed ? await api.remove(projectId, fileId, true) : await api.remove(projectId, fileId);
      if (!removed) {
        lost(projectId);
        return undefined;
      }
      const project = answered(removed);
      const retained = ignoreAllFailed ? new Set(project.files.map(projectFileKey)) : undefined;
      entries = entries.filter((e) => {
        if (e.projectId !== projectId) return true;
        const discarded = retained && (e.state === "failed" || e.retried) && !retained.has(e.key);
        if (e.key !== key && !discarded) return true;
        parked.delete(e.id);
        return false;
      });
      changed();
      return project;
    },

    /**
     * 重新选择文件 after a reload: the files the project's list has are taken
     * back by name, size and modification time; the others are not its own
     * and are left. Those the server has not read yet are read again, and
     * those whose reading failed are selected again once they read.
     * matched counts the files taken back now, left those not in the list;
     * a file this tab has already is neither.
     */
    rechoose(project: Project, files: File[]): { matched: number; left: number } {
      const listed = new Map(project.files.filter((f) => !f.nasAssetId).map((f) => [projectFileKey(f), f]));
      const matched: { id: number; known?: Metadata }[] = [];
      let left = 0;
      for (const file of files) {
        const key = fileKey(file);
        const known = listed.get(key);
        if (!known) {
          left += 1;
          continue;
        }
        if (find(key, project.id)) continue;
        const entry: Entry = {
          id: ++ids,
          key,
          file,
          state: "waiting",
          projectId: project.id,
          fileId: known.id,
          thumbnailSent: known.hasThumbnail,
          told: false,
          // Its reading failed before: once read it is selected again, as
          // a 重试 is (重试成功自动勾回).
          retried: Boolean(known.readFailed),
        };
        entries = [...entries, entry];
        matched.push({ id: entry.id, known: known.read && !known.readFailed ? serverMetadata(known) : undefined });
      }
      telemetry?.begin(
        matched.map(({ id }) => id),
        project.id,
      );
      changed();
      // Already read files need only their local preview restored and any
      // first frame that was never saved by the server.
      for (const { id, known } of matched) void read(id, known);
      return { matched: matched.length, left };
    },

    // A File reference can outlive a moved/deleted original or revoked
    // permission. Probe one byte after waking before reusing the entry.
    async resumeMissing(project: Project, chosen: File[]) {
      const stale = new Set<number>();
      for (const file of project.files.filter(isUnsent)) {
        const entry = find(projectFileKey(file), project.id);
        if (!entry || !entry.file.arrayBuffer) continue;
        try {
          await entry.file.slice(0, 1).arrayBuffer();
        } catch {
          stale.add(entry.id);
        }
      }
      if (stale.size) {
        for (const id of stale) parked.delete(id);
        telemetry?.discard([...stale]);
        entries = entries.filter((entry) => !stale.has(entry.id));
        changed();
      }
      return resumeMissing(project, chosen);
    },

    /** Reconcile reselected files and locally read extras with the same resume request. */
    async resumeWithFiles(
      project: Project,
      chosen: File[],
      confirmedMissing: readonly string[],
      resume: (files: ResumeFiles) => Promise<Project>,
    ) {
      const waiting = project.files.filter(isUnsent);
      const previouslyRead = project.files.filter((file) => file.read && !file.readFailed && !file.missingOnResume);
      this.rechoose({ ...project, files: previouslyRead }, chosen);
      const missingFileIds = resumeMissing(project, []);
      if (
        missingFileIds.some(
          (id) => !confirmedMissing.includes(id) || waiting.some((file) => file.id === id && file.starred),
        )
      ) {
        throw new ResumeSelectionChanged();
      }
      const availableFileIds = waiting.filter((file) => !missingFileIds.includes(file.id)).map((file) => file.id);
      const originalKeys = new Set(project.files.map(projectFileKey));
      const extras = chosen.filter((file) => !originalKeys.has(fileKey(file)));
      // Send even when no original is available here. An outstanding video
      // may have arrived on the NAS while the chooser was open.

      const { added, taken, reading } = take(extras, project.id, Math.max(0, MAX_FILES - project.fileCount), true);
      const staged = new Set(taken.map((entry) => entry.id));
      try {
        await Promise.all(reading);
        const ready = entries.filter((entry) => staged.has(entry.id) && entry.state === "read");
        const resumed = await resume({
          uploadAttempt: project.uploadAttempt ?? 0,
          availableFileIds,
          missingFileIds,
          additionalFiles: ready.map(local),
        });
        const listed = new Map(resumed.files.map((file) => [projectFileKey(file), file]));
        for (const entry of ready) {
          const file = listed.get(entry.key);
          if (!file) continue;
          update(entry.id, bind(entry.id, file));
        }
        return {
          project: resumed,
          added,
          failed: taken.length - ready.length,
          skipped: resumed.files.filter((file) => file.missingOnResume && missingFileIds.includes(file.id)).length,
        };
      } finally {
        for (const id of staged) holding.delete(id);
        entries = entries.filter((entry) => !staged.has(entry.id) || entry.told);
        changed();
      }
    },

    /** Forgets every file, as a reload does. */
    clear() {
      telemetry?.clear();
      pendingCreate = undefined;
      batches.clear();
      refused.clear();
      parked.clear();
      entries = [];
      dropping = [];
      resetPanel();
      changed();
    },

    /** Forgets a deleted project's files. */
    dropProject: lost,

    /** The page said which files of the project the server refused, and the member let them go. */
    dismissRefused(projectId: string) {
      if (refused.delete(projectId)) changed();
    },

    tick,
  };
}

// serverMetadata is what the server read of a file, as this tab reads it.
function serverMetadata(file: Project["files"][number]): Metadata {
  const metadata: Metadata = { duration: file.duration ?? 0, width: file.width ?? 0, height: file.height ?? 0 };
  if (file.takenAt) metadata.takenAt = file.takenAt;
  return metadata;
}

function confirmLeaving(event: BeforeUnloadEvent) {
  event.preventDefault();
  // Older browsers (Chrome before 119) ask only when returnValue is set.
  event.returnValue = "";
}

export type LocalImport = ReturnType<typeof createLocalImport>;

/** The desktop's files read in the browser: one for the tab (桌面级). */
export const localImport = createLocalImport({ telemetry: createImportTracking() });

/**
 * The files of a project's list this tab cannot read: not read yet, and
 * not among the files chosen here (没找到文件). Another tab may be reading
 * them, so they are not dropped; 跳过 takes one out.
 */
export function missingFiles(project: Project, entries: readonly LocalEntry[]) {
  const here = new Set(entries.filter((e) => e.projectId === project.id).map((e) => e.key));
  return project.files.filter((file) => !file.read && !here.has(projectFileKey(file)));
}

/** A draft needs all selected originals back after reload, except those
 * already uploaded. Count across all orientations, even in a filtered view. */
export function missingSelectedCount(project: Project, entries: readonly LocalEntry[]) {
  const here = new Set(entries.filter((e) => e.projectId === project.id).map((e) => e.key));
  return project.files.filter((file) => file.read && isUnsent(file) && !file.assetId && !here.has(projectFileKey(file)))
    .length;
}

/** The file chosen in this tab for a project's file, if it was. */
export function localFileOf(entries: readonly LocalEntry[], projectId: string, file: Project["files"][number]) {
  const key = projectFileKey(file);
  return entries.find((entry) => entry.projectId === projectId && entry.key === key)?.file;
}
