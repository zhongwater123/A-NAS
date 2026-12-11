// Venus's upload (#780; docs/architecture/venus-start-prepare.md, Venus 的上传):
// once 开始生成 is asked for, the selected files go to the member's photo
// library and each video to the project. It lives with the desktop
// (桌面级), so closing the VideoCut window does not stop it: videos the
// library has already are given at once, the others are uploaded one after
// another in order of when they were shot, and each is given once the
// library made it. While a project has files left it reports for it
// (报到) every 30 seconds; when the network is back and the project was
// interrupted, it resumes it. A failure that trying again cannot mend (a
// refusal, an upload the member canceled) stops the upload and its reports:
// the server interrupts the project and the member goes on from the prepare
// page (继续上传 or 重新选择文件继续, ImportStatus.tsx). The photo library's
// part (Album) is album.ts, on #779's endpoints; the tests set a stand-in.
import { APIError } from "../../api/client";
import { requestKey } from "../../api/requestKey";
import { getProject, giveVideo, isPastImport, isUploadBusy, type Project, report, resumeUpload } from "../api/client";
import { isUnsent, waitsForUploadSlot } from "../lib/pages";
import { type LocalEntry, localFileOf, localImport } from "./localImport";

const REPORT_EVERY = 30_000;
const TRY_AGAIN = 5_000;

/**
 * A failure of the photo library's part that trying again would not mend:
 * the member canceled the upload, or the library refused or failed it.
 */
export class UploadStopped extends Error {}

// lasting says whether trying again would fail the same way: a refusal
// (4xx but an ended session, a timeout or too many requests), or
// UploadStopped. A network error or the server's own failure is tried
// again, and so is an ended session: the member signs in again in this tab
// and the transfer queue goes on (transferStore holds for it).
const lasting = (error: unknown) =>
  error instanceof UploadStopped ||
  (error instanceof APIError && error.status >= 400 && error.status < 500 && ![401, 408, 429].includes(error.status));

// gone says whether the project went on or went away, so that this tab has
// nothing more to give it. A file given another video (conflict) is not:
// give takes it as given.
const gone = (error: unknown) =>
  error instanceof APIError &&
  (error.status === 404 || (error.status === 409 && ["project_state", "grant_revoked"].includes(error.code)));

// fromAlbum keeps the photo library's refusals apart from the project's:
// its 404 or 409 says nothing of the project, and trying again would not
// mend it.
const fromAlbum = (error: unknown) =>
  error instanceof APIError && (error.status === 404 || error.status === 409)
    ? new UploadStopped(error.message)
    : error;

// shotAt orders files by when they were shot, those without a time last;
// takenAt keeps each file's own offset, so strings do not compare.
const shotAt = (file: Project["files"][number]) => {
  const at = Date.parse(file.takenAt ?? "");
  return Number.isNaN(at) ? Number.POSITIVE_INFINITY : at;
};

/** The photo library's uploads, as Venus needs them. */
export interface Album {
  /** The videos the library has already of files, by index: undefined for one it has not. */
  known(files: File[]): Promise<(string | undefined)[]>;
  /**
   * Uploads files as one batch of the transfer queue, so the desktop says
   * once that they were uploaded; each promise resolves with its file's
   * video once the library made it, UploadStopped when it will not.
   */
  upload(files: File[]): Promise<string>[];
  /**
   * Cancels the uploads of files still on their way, as when their project
   * went away: their promises reject with UploadStopped.
   */
  cancel(files: File[]): void;
}

export interface UploadAPI {
  give(projectId: string, fileId: string, assetId: string, key: string): Promise<unknown>;
  report(projectId: string): Promise<unknown>;
  get(projectId: string): Promise<Project>;
  resume(projectId: string): Promise<Project>;
}

/** Where a project's upload stands in this tab. */
export interface UploadState {
  // The selected files this tab has to give, and how many it gave.
  files: number;
  given: number;
  // Selected files this tab does not have (chosen again after a reload).
  missing: number;
  // Why the last try failed, until one succeeds.
  failure?: string;
  // The upload stopped on that failure: resume starts it again.
  stopped?: boolean;
}

interface Job {
  project: Project;
  left: Map<string, File>;
  keys: Map<string, string>;
  state: UploadState;
  timer?: ReturnType<typeof setInterval>;
  running: boolean;
}

export function createVenusUpload({
  api = { give: giveVideo, report, get: getProject, resume: resumeUpload },
  entries = () => localImport.getSnapshot().entries,
  every = REPORT_EVERY,
  again = TRY_AGAIN,
}: {
  api?: UploadAPI;
  entries?: () => readonly LocalEntry[];
  every?: number;
  again?: number;
} = {}) {
  let album: Album | undefined;
  const jobs = new Map<string, Job>();
  // The uploads by file, until the file is given its video: a job started
  // again, or tried again after one file failed, waits for the same upload
  // instead of queuing the file a second time. A failed one is forgotten,
  // and queued again on the next try.
  const sending = new Map<File, Promise<string>>();
  const send = (to: Album, files: File[]) => {
    const fresh = files.filter((file) => !sending.has(file));
    if (fresh.length) {
      const sent = to.upload(fresh);
      fresh.forEach((file, i) => {
        sending.set(file, sent[i]);
        sent[i].catch(() => {
          if (sending.get(file) === sent[i]) sending.delete(file);
        });
      });
    }
    return new Map(files.map((file) => [file, sending.get(file) ?? Promise.reject(new UploadStopped("not queued"))]));
  };
  let snapshot: Readonly<Record<string, UploadState>> = {};
  const listeners = new Set<() => void>();
  const changed = () => {
    snapshot = Object.fromEntries([...jobs].map(([id, job]) => [id, { ...job.state }]));
    for (const listener of listeners) listener();
  };

  // current says whether job is still this tab's upload of its project: a
  // job that finished or stopped does nothing more, even from a try that
  // was under way.
  const current = (job: Job) => jobs.get(job.project.id) === job && !job.state.stopped;

  // The projects whose upload this tab ended: ensure leaves them be, so a
  // read from before the last give does not start it over.
  const ended = new Set<string>();

  const finish = (job: Job) => {
    clearInterval(job.timer);
    if (jobs.get(job.project.id) === job) jobs.delete(job.project.id);
    ended.add(job.project.id);
    changed();
  };

  // abandon finishes a job whose project went away or went on without this
  // tab: the uploads of its files still on their way are canceled, so the
  // queue does not go on sending videos no project will be given. A file
  // another job of this tab still waits for keeps its upload.
  const abandon = (job: Job) => {
    const wanted = new Set(
      [...jobs.values()].filter((other) => other !== job).flatMap((other) => [...other.left.values()]),
    );
    const files = [...job.left.values()].filter((file) => sending.has(file) && !wanted.has(file));
    for (const file of files) sending.delete(file);
    finish(job);
    if (files.length) album?.cancel(files);
  };

  const fail = (job: Job, error: unknown) => {
    if (!current(job)) return;
    job.state.failure = error instanceof Error ? error.message : String(error);
    // A project that went on or went away needs nothing more from this tab.
    if (gone(error)) return abandon(job);
    if (lasting(error)) {
      // No more tries and no more reports: two minutes on, the server
      // interrupts the project, and resume starts the upload again.
      clearInterval(job.timer);
      job.state.stopped = true;
    }
    changed();
  };

  async function give(job: Job, fileId: string, assetId: string) {
    let key = job.keys.get(fileId);
    if (!key) {
      key = requestKey();
      job.keys.set(fileId, key);
    }
    try {
      await api.give(job.project.id, fileId, assetId, key);
    } catch (error) {
      // The file was given a video already, as from another tab: it is done.
      if (!(error instanceof APIError && error.status === 409 && error.code === "conflict")) throw error;
    }
    job.left.delete(fileId);
    job.state.given += 1;
    job.state.failure = undefined;
    changed();
  }

  async function run(job: Job) {
    const to = album;
    if (job.running || !to || !current(job) || job.project.state !== "uploading") return;
    job.running = true;
    try {
      const files = [...job.left];
      const known = await to.known(files.map(([, file]) => file)).catch((error: unknown) => {
        throw fromAlbum(error);
      });
      if (!current(job) || job.project.state !== "uploading") return;
      for (const [i, [fileId]] of files.entries()) {
        const assetId = known[i];
        if (assetId && current(job)) await give(job, fileId, assetId);
      }
      // Gone or stopped while the library was asked: nothing is queued.
      if (!current(job) || job.project.state !== "uploading") return;
      // One batch for what is left; given in order, shot first first.
      const sent = send(to, [...job.left.values()]);
      for (const [fileId, file] of job.left) {
        if (!current(job)) return;
        const assetId = await (sent.get(file) as Promise<string>).catch((error: unknown) => {
          throw fromAlbum(error);
        });
        if (!current(job)) return;
        await give(job, fileId, assetId);
        sending.delete(file);
      }
      if (job.left.size === 0) {
        // Videos given while interrupted wait for resume to move it on.
        await check(job);
        if (current(job)) finish(job);
      }
    } catch (error) {
      fail(job, error);
      if (current(job)) setTimeout(() => void run(job), again);
    } finally {
      job.running = false;
    }
  }

  // check looks at the project and resumes it when it was interrupted
  // while this tab still has its files and is online (不用重新选择文件).
  async function check(job: Job) {
    const before = job.project;
    const project = await api.get(before.id);
    if (!current(job) || job.project !== before) return;
    job.project = project;
    if (project.state === "uploading") return;
    if (project.state !== "upload_interrupted") return abandon(job);
    if (!navigator.onLine || waitsForUploadSlot(project)) return;
    let resumed: Project;
    try {
      resumed = await api.resume(project.id);
    } catch (error) {
      // Resumed meanwhile by the member, another tab or a second check: it
      // is no longer interrupted, which says nothing of it having gone on.
      // Where it stands now decides, as the next give does.
      if (isUploadBusy(error)) return;
      if (!isPastImport(error)) throw error;
      resumed = await api.get(project.id);
    }
    if (!current(job) || job.project !== project) return;
    job.project = resumed;
    if (resumed.state !== "uploading" && resumed.state !== "upload_interrupted") abandon(job);
  }

  // A report every 30 seconds while files are left, which also finds an
  // interruption; a resume the assistant could not register yet (503) is
  // tried again at the next.
  const tick = (job: Job) =>
    api
      .report(job.project.id)
      .then(() => check(job))
      .then(() => run(job))
      .catch((error: unknown) => fail(job, error));

  const onOnline = () => {
    for (const job of jobs.values()) if (current(job)) void tick(job);
  };
  if (typeof window !== "undefined") window.addEventListener("online", onOnline);

  return {
    getSnapshot: () => snapshot,
    /** The files of a project this tab still has to give it, shot first first. */
    left: (projectId: string): File[] => [...(jobs.get(projectId)?.left.values() ?? [])],
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** The photo library's part: until it is set, uploads wait. */
    setAlbum(next: Album) {
      album = next;
      for (const job of jobs.values()) void run(job);
    },
    /**
     * Uploads project's selected files that have no video yet, those this
     * tab has, shot first first, and reports for it while any is left. An
     * upload that stopped on a failure starts again.
     */
    start(project: Project) {
      const before = jobs.get(project.id);
      if (before && !before.state.stopped) {
        before.project = project;
        if (project.state === "uploading" || project.state === "upload_interrupted") void run(before);
        else abandon(before);
        return;
      }
      if (before) finish(before);
      ended.delete(project.id);
      const here = entries();
      const wanted = project.files.filter(isUnsent).sort((a, b) => shotAt(a) - shotAt(b) || 0);
      const left = new Map<string, File>();
      for (const file of wanted) {
        const local = localFileOf(here, project.id, file);
        if (local) left.set(file.id, local);
      }
      if (left.size === 0) return;
      const job: Job = {
        project,
        left,
        keys: new Map(),
        running: false,
        state: { files: left.size, given: 0, missing: wanted.length - left.size },
      };
      job.timer = setInterval(() => void tick(job), every);
      jobs.set(project.id, job);
      changed();
      void run(job);
    },
    /**
     * Starts the upload of a project read as uploading that this tab has
     * files of and no upload for, as when the answer to 开始生成 was lost
     * or another tab asked for it. One this tab ran or stopped is left as
     * it is: start (resume) takes it on again.
     */
    ensure(project: Project) {
      if (project.state !== "uploading" || jobs.has(project.id) || ended.has(project.id)) return;
      this.start(project);
    },
    /**
     * Stops a project's upload once it is deleted (its work stops): the
     * uploads of its files still on their way are canceled.
     */
    stop(projectId: string) {
      const job = jobs.get(projectId);
      if (job) abandon(job);
    },
    /** Stops everything; for the tests. */
    clear() {
      for (const job of jobs.values()) finish(job);
      album = undefined;
    },
  };
}

export type VenusUpload = ReturnType<typeof createVenusUpload>;

/** The desktop's Venus upload: one for the tab (桌面级). The photo library's part is set by album.ts. */
export const venusUpload = createVenusUpload();
