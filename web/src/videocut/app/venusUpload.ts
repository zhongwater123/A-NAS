// Venus's upload (#780; docs/architecture/venus-start-prepare.md, Venus 的上传):
// once 开始生成 is asked for, the selected files go to the member's photo
// library and each video to the project. It lives with the desktop
// (桌面级), so closing the VideoCut window does not stop it: videos the
// library has already are given at once, the others are uploaded one after
// another in order of when they were shot, and each is given once the
// library made it. While a project has files left it reports for it
// (报到) every 15 seconds. Closing or reloading the browser relinquishes the
// current attempt. After a network outage the tab reacquires the upload slot
// before sending more bytes. A refusal or cancellation stops the attempt:
// the member goes on from the prepare page (继续上传 or 重新选择文件继续).
// The photo library's
// part (Album) is album.ts, on #779's endpoints; the tests set a stand-in.
import { APIError } from "../../api/client";
import { requestKey } from "../../api/requestKey";
import { getProject, giveVideo, isPastImport, isUploadBusy, type Project, report, resumeUpload } from "../api/client";
import { type LocalEntry, localFileOf, localImport } from "./localImport";

const REPORT_EVERY = 15_000;
// Do not wake a queued transfer without a recent heartbeat. The server
// expires a slot after 75 seconds, so allow time for the last report to arrive.
const CONFIRMED_FOR = 70_000;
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
  upload(files: File[], scope?: { resumeKey: string; mayStart: () => boolean }): Promise<string>[];
  /**
   * Cancels the uploads of files still on their way, as when their project
   * went away: their promises reject with UploadStopped.
   */
  cancel(files: File[], scope?: string): void;
  detach(files: File[], scope: string): void;
  pause?(files: File[], scope: string): void;
  resume?(files: File[], scope: string): void;
}

export interface UploadAPI {
  give(projectId: string, fileId: string, assetId: string, key: string): Promise<unknown>;
  report(projectId: string, attempt?: number, leaving?: boolean): Promise<unknown>;
  get(projectId: string): Promise<Project>;
  resume(projectId: string, requestKey?: string, uploadAttempt?: number): Promise<Project>;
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
  sending: Map<File, Promise<string>>;
  state: UploadState;
  timer?: ReturnType<typeof setInterval>;
  running: boolean;
  checking?: Promise<void>;
  suspended: boolean;
  confirmedAt?: number;
  resumeKey?: string;
  leaving?: Promise<unknown>;
  departedAttempt?: number;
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
  const manualResumes = new Map<string, number>();
  // Repeat a transfer within its project. The same File may also be
  // selected for another project with its own upload slot and tus offset.
  const send = (to: Album, job: Job) => {
    const { sending } = job;
    const files = [...job.left.values()];
    const fresh = files.filter((file) => !sending.has(file));
    if (fresh.length) {
      const id = job.project.id;
      const sent = to.upload(fresh, {
        resumeKey: id,
        mayStart: () => {
          const active = jobs.get(id);
          return Boolean(active && canRun(active));
        },
      });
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
  let away = false;
  let keepingPage = false;
  let pauseEpoch = 0;
  let listening = false;
  const canRun = (job: Job) =>
    current(job) &&
    !away &&
    !job.suspended &&
    job.project.state === "uploading" &&
    navigator.onLine &&
    job.confirmedAt !== undefined &&
    Date.now() >= job.confirmedAt &&
    Date.now() - job.confirmedAt < CONFIRMED_FOR;

  const pause = (job: Job) => {
    job.suspended = true;
    job.confirmedAt = undefined;
    album?.pause?.([...job.left.values()], job.project.id);
  };

  const leaveAttempt = (job: Job) => {
    const { id, state, uploadAttempt } = job.project;
    if (state !== "uploading" || !uploadAttempt || job.departedAttempt === uploadAttempt) return;
    job.departedAttempt = uploadAttempt;
    job.leaving = api.report(id, uploadAttempt, true).catch(() => undefined);
  };

  // The projects whose upload this tab ended: ensure leaves them be, so a
  // read from before the last give does not start it over.
  const ended = new Map<string, number>();

  const finish = (job: Job, observedAttempt = job.project.uploadAttempt ?? 0) => {
    clearInterval(job.timer);
    if (jobs.get(job.project.id) === job) jobs.delete(job.project.id);
    ended.set(job.project.id, Math.max(observedAttempt, job.project.uploadAttempt ?? 0));
    changed();
  };

  // Drop this tab's transfers if the work advanced elsewhere. Its upload
  // URLs may still be used by the tab that resumed the project.
  const abandon = (job: Job, cancel = false, observedAttempt?: number) => {
    const files = [...job.sending.keys()];
    job.sending.clear();
    finish(job, observedAttempt);
    if (!files.length) return;
    if (cancel) album?.cancel(files, job.project.id);
    else album?.detach(files, job.project.id);
  };

  const fail = (job: Job, error: unknown) => {
    if (!current(job)) return;
    job.state.failure = error instanceof Error ? error.message : String(error);
    // A project that went on or went away needs nothing more from this tab.
    if (gone(error)) return abandon(job, error instanceof APIError && error.status === 404);
    if (lasting(error)) {
      clearInterval(job.timer);
      pause(job);
      leaveAttempt(job);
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
    if (!current(job)) return;
    job.left.delete(fileId);
    job.state.given += 1;
    job.state.failure = undefined;
    changed();
  }

  async function run(job: Job) {
    const to = album;
    if (job.running || !to || !canRun(job)) return;
    job.running = true;
    try {
      const files = [...job.left];
      const known = await to.known(files.map(([, file]) => file)).catch((error: unknown) => {
        throw fromAlbum(error);
      });
      for (const [i, [fileId, file]] of files.entries()) {
        const assetId = known[i];
        if (assetId && current(job)) {
          await give(job, fileId, assetId);
          if (current(job) && job.sending.delete(file)) to.detach([file], job.project.id);
        }
      }
      // Gone or stopped while the library was asked: nothing is queued.
      if (!canRun(job)) return;
      // One batch for what is left; given in order, shot first first.
      const sent = send(to, job);
      for (const [fileId, file] of job.left) {
        if (!current(job)) return;
        const assetId = await (sent.get(file) as Promise<string>).catch((error: unknown) => {
          throw fromAlbum(error);
        });
        if (!current(job)) return;
        await give(job, fileId, assetId);
        if (current(job)) job.sending.delete(file);
      }
      if (job.left.size === 0) {
        // Videos given while interrupted wait for resume to move it on.
        await tick(job);
      }
    } catch (error) {
      fail(job, error);
      if (current(job)) setTimeout(() => void run(job), again);
    } finally {
      job.running = false;
    }
  }

  // Find the active attempt, or recover one this tab's resume acquired
  // without a response. A project read alone never confirms the lease.
  async function check(job: Job, epoch: number) {
    await job.leaving;
    const active = () =>
      current(job) && !away && navigator.onLine && epoch === pauseEpoch && !manualResumes.has(job.project.id);
    if (!active()) return;
    const project = await api.get(job.project.id);
    if (!active()) return;
    if (project.state !== "uploading" && project.state !== "upload_interrupted") {
      abandon(job);
      return;
    }
    const otherAttempt = project.uploadAttempt !== job.project.uploadAttempt;
    if (otherAttempt && !job.resumeKey) {
      abandon(job, false, project.uploadAttempt);
      return;
    }
    if (project.state === "upload_interrupted" || job.resumeKey) {
      pause(job);
      if (
        project.state === "upload_interrupted" &&
        project.files.some((file) => file.selected && !file.readFailed && file.upload !== "done")
      ) {
        if (job.left.size === 0) {
          abandon(job);
          return;
        }
        if (project.uploadBlocked && !otherAttempt) return;
      }
      job.resumeKey ??= requestKey();
      try {
        const resumed = await api.resume(project.id, job.resumeKey, job.project.uploadAttempt ?? 0);
        if (!current(job)) return;
        job.project = resumed;
        job.resumeKey = undefined;
        if (away && !keepingPage) leaveAttempt(job);
      } catch (error) {
        if (isUploadBusy(error)) return;
        if (!isPastImport(error)) throw error;
        job.resumeKey = undefined;
        if (active() && otherAttempt) abandon(job, false, project.uploadAttempt);
        return;
      }
    } else {
      job.project = project;
    }
    if (!active()) return;
    if (job.project.state !== "uploading") {
      if (job.project.state !== "upload_interrupted") abandon(job);
      return;
    }
    const attempt = job.project.uploadAttempt;
    if (!attempt || attempt === job.departedAttempt) return;
    const requestedAt = Date.now();
    try {
      await api.report(project.id, attempt);
    } catch (error) {
      if (!(error instanceof APIError && error.code === "upload_inactive")) throw error;
      if (active()) pause(job);
      return;
    }
    if (!active() || Date.now() - requestedAt >= CONFIRMED_FOR) return;
    job.confirmedAt = requestedAt;
    job.suspended = false;
    album?.resume?.([...job.left.values()], project.id);
    if (job.left.size === 0) {
      finish(job);
    } else {
      void run(job);
    }
  }

  // Only one recovery check at a time, even when a heartbeat and the online
  // event coincide. A short outage leaves the current attempt intact.
  function tick(job: Job) {
    if (!current(job) || away || !navigator.onLine) return;
    const epoch = pauseEpoch;
    job.checking ??= check(job, epoch)
      .catch((error: unknown) => {
        if (!current(job) || away || epoch !== pauseEpoch) return;
        pause(job);
        fail(job, error);
      })
      .finally(() => {
        job.checking = undefined;
        if (epoch !== pauseEpoch) void tick(job);
      });
    return job.checking;
  }

  const onOnline = () => {
    for (const job of jobs.values()) void tick(job);
  };
  const onOffline = () => {
    pauseEpoch += 1;
    for (const job of jobs.values()) pause(job);
  };
  const onPageHide = (event: PageTransitionEvent) => {
    away = true;
    keepingPage = event.persisted;
    pauseEpoch += 1;
    for (const job of jobs.values()) {
      pause(job);
      if (!keepingPage && current(job)) leaveAttempt(job);
    }
  };
  const onPageShow = () => {
    away = false;
    onOnline();
  };
  const listen = () => {
    if (listening) return;
    listening = true;
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
  };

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
      const sameAttempt = before?.project.uploadAttempt === project.uploadAttempt;
      if (before && !before.state.stopped && sameAttempt) return;
      if (before) {
        pause(before);
        finish(before);
      }
      ended.delete(project.id);
      const here = entries();
      const wanted = project.files
        .filter((file) => file.selected && !file.readFailed && file.upload !== "done")
        .sort((a, b) => shotAt(a) - shotAt(b) || 0);
      const left = new Map<string, File>();
      for (const file of wanted) {
        const local = localFileOf(here, project.id, file);
        if (local) left.set(file.id, local);
      }
      const sending = before?.sending ?? new Map<File, Promise<string>>();
      const wantedHere = new Set(left.values());
      const removed = [...sending.keys()].filter((file) => !wantedHere.has(file));
      for (const file of removed) sending.delete(file);
      if (removed.length) album?.detach(removed, project.id);
      if (left.size === 0) return;
      listen();
      const job: Job = {
        project,
        left,
        keys: new Map(),
        sending,
        running: false,
        suspended: true,
        leaving: sameAttempt ? before?.leaving : undefined,
        departedAttempt: sameAttempt ? before?.departedAttempt : undefined,
        state: { files: left.size, given: 0, missing: wanted.length - left.size },
      };
      job.timer = setInterval(() => void tick(job), every);
      jobs.set(project.id, job);
      changed();
      if (away && !keepingPage) leaveAttempt(job);
      else void tick(job);
    },
    /** Keep the page's poll from starting a manual admission before its keyed answer is recovered. */
    async withManualResume<T>(projectId: string, resume: () => Promise<T>): Promise<T> {
      listen();
      manualResumes.set(projectId, (manualResumes.get(projectId) ?? 0) + 1);
      try {
        return await resume();
      } finally {
        const remaining = (manualResumes.get(projectId) ?? 1) - 1;
        if (remaining) manualResumes.set(projectId, remaining);
        else manualResumes.delete(projectId);
      }
    },
    /**
     * Starts the upload of a project read as uploading that this tab has
     * files of and no upload for, as when the answer to 开始生成 was lost
     * or another tab asked for it. One this tab ran or stopped is left as
     * it is: start (resume) takes it on again.
     */
    ensure(project: Project) {
      if (
        project.state !== "uploading" ||
        jobs.has(project.id) ||
        manualResumes.has(project.id) ||
        (ended.get(project.id) ?? -1) >= (project.uploadAttempt ?? 0)
      )
        return;
      this.start(project);
    },
    /**
     * Stops a project's upload once it is deleted (its work stops): the
     * uploads of its files still on their way are canceled.
     */
    stop(projectId: string) {
      const job = jobs.get(projectId);
      if (job) abandon(job, true);
    },
    /** Stops everything; for the tests. */
    clear() {
      for (const job of jobs.values()) finish(job);
      ended.clear();
      manualResumes.clear();
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      listening = away = keepingPage = false;
      album = undefined;
    },
  };
}

export type VenusUpload = ReturnType<typeof createVenusUpload>;

/** The desktop's Venus upload: one for the tab (桌面级). The photo library's part is set by album.ts. */
export const venusUpload = createVenusUpload();
