// The files read in the browser (docs/architecture/venus-start-prepare.md,
// 本机导入; docs/specs/venus.md#本机文件), a desktop-level resource
// (资源分级): the files themselves, what was read of them and their first
// frames live here, outside React, so closing VideoCut's window keeps them;
// a reload loses them. Files are read 4 at a time (importPool); each one
// read, or failed, is told to the server at once once its project exists,
// and the project is reported (报到) every 30 seconds while some of its
// files are still waiting to be read.
import { useCallback } from "react";

import {
  addFiles,
  createProject,
  type LocalFile,
  type Project,
  removeFile,
  report,
  updateSelection,
} from "../api/client";
import { type Metadata, readFirstFrame, readMetadata, refusal } from "../lib/localRead";
import { importPool } from "./resources";

export const MAX_FILES = 200;
const REPORT_EVERY = 30_000;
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
  taken: number;
  format: number;
  tooLarge: number;
  // Past the 200 a project takes (已取前200段).
  overLimit: number;
}

export interface Reader {
  metadata(file: File): Promise<Metadata>;
  frame(file: File): Promise<Blob>;
}

export interface ImportAPI {
  create(files: LocalFile[]): Promise<Project>;
  add(projectId: string, files: LocalFile[]): Promise<Project>;
  remove(projectId: string, fileId: string): Promise<Project>;
  report(projectId: string): Promise<unknown>;
  select(projectId: string, files: { fileId: string; selected: boolean }[]): Promise<Project>;
}

/** A file's key: its name, size and modification time, as the server tells files apart. */
export const keyOf = (file: { name: string; size: number }, modified: number) =>
  `${file.name}\u0000${file.size}\u0000${modified}`;
const fileKey = (file: File) => keyOf(file, file.lastModified);
const projectFileKey = (file: Project["files"][number]) => keyOf(file, Date.parse(file.modifiedAt));

interface Entry extends LocalEntry {
  // Its own for as long as it lives: a project made of the start page's
  // list gives its entries a projectId while they are being read.
  id: number;
  // The server has the entry as it is now.
  told: boolean;
  // Read again after it failed: selected again once it reads (重试成功自动勾回).
  retried: boolean;
}

interface Snapshot {
  entries: readonly LocalEntry[];
  // About how many minutes the files a project has still waiting here take
  // (M3-1): from how fast this tab read them so far, rounded up, at least
  // one, and never growing while they are read.
  minutesLeft: Readonly<Record<string, number>>;
  // The project the start page's list became (下一步): 继续选择 adds to it
  // until it is generated.
  panel?: string;
}

export function createLocalImport({
  reader = { metadata: readMetadata, frame: readFirstFrame },
  api = {
    create: createProject,
    add: addFiles,
    remove: removeFile,
    report,
    select: updateSelection,
  },
  run = importPool,
}: {
  reader?: Reader;
  api?: ImportAPI;
  run?: <T>(task: () => Promise<T>) => Promise<T>;
} = {}) {
  let entries: Entry[] = [];
  let panel: string | undefined;
  let snapshot: Snapshot = { entries, minutesLeft: {} };
  // When this tab started reading each project's waiting files, how many
  // it had read then, and how many files it had: more (添加素材) start it again.
  const reading = new Map<string, { since: number; from: number; files: number; minutes?: number }>();
  // The 重试 in flight, by entry: asked again, 重试 answers the same.
  const retrying = new Map<number, Promise<boolean>>();
  const listeners = new Set<() => void>();
  const projectListeners = new Set<(project: Project) => void>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let ids = 0;

  const unread = (entry: Entry) => entry.state === "waiting" || entry.state === "reading";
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
    snapshot = { entries, panel, minutesLeft: estimate() };
    for (const listener of listeners) listener();
    keepReporting();
  };
  const update = (id: number, change: Partial<Entry>) => {
    entries = entries.map((entry) => (entry.id === id ? { ...entry, ...change } : entry));
    changed();
  };
  const byId = (id: number) => entries.find((entry) => entry.id === id);
  const find = (key: string, projectId: string | undefined) =>
    entries.find((entry) => entry.key === key && entry.projectId === projectId);
  const answered = (project: Project) => {
    for (const listener of projectListeners) listener(project);
    return project;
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

  // tell sends what was read of an entry to its project; one the server
  // did not take is told again with the next 报到.
  async function tell(id: number) {
    const entry = byId(id);
    const projectId = entry?.projectId;
    if (!entry || !projectId || unread(entry)) return;
    try {
      const project = answered(await api.add(projectId, [local(entry)]));
      update(id, { told: true });
      if (entry.retried && entry.state === "read") {
        const file = project.files.find((f) => projectFileKey(f) === entry.key);
        if (file && !file.selected) answered(await api.select(projectId, [{ fileId: file.id, selected: true }]));
        update(id, { retried: false });
      }
    } catch {
      // Told again on the next tick.
    }
  }

  // read reads an entry; told says the server needs nothing of it, as for
  // a file chosen again that it has read already.
  // It answers whether the file was read, once the server was told.
  function read(id: number, told = false): Promise<boolean> {
    return run(async () => {
      const entry = byId(id);
      if (!entry || entry.state !== "waiting") return;
      update(id, { state: "reading" });
      let metadata: Metadata;
      try {
        metadata = await reader.metadata(entry.file);
      } catch {
        update(id, { state: "failed", told });
        return;
      }
      // Without a frame the file still counts as read: its metadata is
      // what the server needs.
      const frame = await reader.frame(entry.file).catch(() => undefined);
      update(id, { state: "read", metadata, frame, told });
    }).then(async () => {
      if (!byId(id)?.told) await tell(id);
      return byId(id)?.state === "read";
    });
  }

  // tick is a 报到 for each project with files still waiting to be read in
  // this tab, and tells again what the server did not take.
  async function tick() {
    const waiting = new Set(entries.filter((e) => e.projectId && unread(e)).map((e) => e.projectId as string));
    await Promise.all([...waiting].map((id) => api.report(id).catch(() => undefined)));
    await Promise.all(entries.filter((e) => e.projectId && !e.told && !unread(e)).map((e) => tell(e.id)));
  }

  function keepReporting() {
    const needed = entries.some((e) => e.projectId && (unread(e) || !e.told));
    if (needed && !timer) timer = setInterval(() => void tick(), REPORT_EVERY);
    if (!needed && timer) {
      clearInterval(timer);
      timer = undefined;
    }
    // The browser asks before a reload or close loses files being read.
    const reading = entries.some(unread);
    if (typeof window === "undefined") return;
    if (reading) window.addEventListener("beforeunload", confirmLeaving);
    else window.removeEventListener("beforeunload", confirmLeaving);
  }

  // take adds files to the entries of projectId (undefined: the start
  // page's list), at most room of them, and starts reading them.
  function take(files: File[], projectId: string | undefined, room: number): { added: Added; taken: Entry[] } {
    const added: Added = { taken: 0, format: 0, tooLarge: 0, overLimit: 0 };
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
    added.taken = taken.length;
    entries = [...entries, ...taken];
    changed();
    for (const entry of taken) void read(entry.id);
    return { added, taken };
  }

  return {
    getSnapshot: () => snapshot,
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
    async addToPanel(files: File[]): Promise<Added> {
      if (panel)
        return this.addToProject(panel, files, MAX_FILES - entries.filter((e) => e.projectId === panel).length);
      return take(files, undefined, MAX_FILES - entries.filter((e) => !e.projectId).length).added;
    },

    /**
     * Files added to a project (添加素材, 继续选择): the server has them in
     * its list at once, not read, so generating waits for them; each is
     * told again once read. room is how many more the project takes.
     */
    async addToProject(projectId: string, files: File[], room: number): Promise<Added> {
      const { added, taken } = take(files, projectId, Math.max(0, room));
      if (taken.length > 0) {
        try {
          answered(
            await api.add(
              projectId,
              taken.map((entry) => local(entry)),
            ),
          );
        } catch (error) {
          entries = entries.filter((e) => !taken.includes(e));
          changed();
          throw error;
        }
      }
      return added;
    },

    /** 下一步: the project of the start page's list, with what is read of it so far. */
    async create(): Promise<Project> {
      const draft = entries.filter((e) => !e.projectId);
      if (draft.length === 0) throw new Error("no files to make a project of");
      // A file read while the project is being made was sent unread: it is
      // told after.
      const sentRead = new Set(draft.filter((e) => !unread(e)).map((e) => e.key));
      const project = answered(await api.create(draft.map(local)));
      entries = entries.map((e) => (e.projectId ? e : { ...e, projectId: project.id, told: sentRead.has(e.key) }));
      panel = project.id;
      changed();
      // Files that were read while the project was being made.
      for (const e of entries) if (e.projectId === project.id && !e.told && !unread(e)) void tell(e.id);
      return project;
    },

    /** The start page's list is empty again once its project is generated. */
    leavePanel(projectId: string) {
      if (panel !== projectId) return;
      panel = undefined;
      changed();
    },

    /** Takes a file off the start page's list before 下一步. */
    forget(key: string) {
      entries = entries.filter((e) => e.projectId || e.key !== key);
      changed();
    },

    /** 重试: reads a file whose reading failed again; once read it is selected again. It answers whether it read. */
    async retry(key: string, projectId: string | undefined): Promise<boolean> {
      const entry = find(key, projectId);
      if (!entry) return false;
      const going = retrying.get(entry.id);
      if (going) return going;
      if (entry.state !== "failed") return entry.state === "read";
      update(entry.id, { state: "waiting", retried: true, told: false });
      const done = read(entry.id).finally(() => retrying.delete(entry.id));
      retrying.set(entry.id, done);
      return done;
    },

    /** 跳过: takes a file out of the project's list. */
    async skip(projectId: string, fileId: string, key: string): Promise<Project> {
      const project = answered(await api.remove(projectId, fileId));
      entries = entries.filter((e) => !(e.projectId === projectId && e.key === key));
      changed();
      return project;
    },

    /**
     * 重新选择文件 after a reload: the files the project's list has are taken
     * back by name, size and modification time; the others are not its own
     * and are left. Those the server has not read yet are read again.
     */
    rechoose(project: Project, files: File[]): { matched: number; left: number } {
      const listed = new Map(project.files.map((f) => [projectFileKey(f), f]));
      const matched: { id: number; serverRead: boolean }[] = [];
      for (const file of files) {
        const key = fileKey(file);
        const known = listed.get(key);
        if (!known || find(key, project.id)) continue;
        const entry: Entry = {
          id: ++ids,
          key,
          file,
          state: "waiting",
          projectId: project.id,
          told: false,
          // One whose reading failed is read again as 重试 reads it: selected again once read.
          retried: Boolean(known.readFailed),
        };
        entries = [...entries, entry];
        // Read already, the frame is what is wanted here; the server needs nothing.
        matched.push({ id: entry.id, serverRead: known.read && !known.readFailed });
      }
      changed();
      for (const { id, serverRead } of matched) void read(id, serverRead);
      return { matched: matched.length, left: files.length - matched.length };
    },

    /** Forgets every file, as a reload does. */
    clear() {
      entries = [];
      panel = undefined;
      changed();
    },

    /** Forgets a deleted project's files. */
    dropProject(projectId: string) {
      entries = entries.filter((e) => e.projectId !== projectId);
      if (panel === projectId) panel = undefined;
      changed();
    },

    tick,
  };
}

function confirmLeaving(event: BeforeUnloadEvent) {
  event.preventDefault();
}

export type LocalImport = ReturnType<typeof createLocalImport>;

/** The desktop's files read in the browser: one for the tab (桌面级). */
export const localImport = createLocalImport();

/**
 * The files of a project's list this tab cannot read: not read yet, and
 * not among the files chosen here (没找到文件). Another tab may be reading
 * them, so they are not dropped; 跳过 takes one out.
 */
export function missingFiles(project: Project, entries: readonly LocalEntry[]) {
  const here = new Set(entries.filter((e) => e.projectId === project.id).map((e) => e.key));
  return project.files.filter((file) => !file.read && !here.has(projectFileKey(file)));
}

/** The file chosen in this tab for a project's file, if it was. */
export function localFileOf(entries: readonly LocalEntry[], projectId: string, file: Project["files"][number]) {
  const key = projectFileKey(file);
  return entries.find((entry) => entry.projectId === projectId && entry.key === key)?.file;
}

/** The local entry of a project's file, for its frame and its state here. */
export function useEntryOf(entries: readonly LocalEntry[], projectId: string) {
  return useCallback(
    (file: Project["files"][number]) =>
      entries.find((entry) => entry.projectId === projectId && entry.key === projectFileKey(file)),
    [entries, projectId],
  );
}
