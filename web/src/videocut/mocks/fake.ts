// VenusFake is VideoCut as the contract describes it (api/paths/videocut.yaml),
// kept in memory, for the MSW stand-ins (handlers.ts) that answer the Web
// until VideoCut serves Venus (#694). It follows the project state machine of
// docs/specs/venus.md: a read of a project in a state that moves by itself
// (uploading, queued, generating, exporting) moves it one step, so a page that
// polls goes through them. 报到 is kept by the fake's own clock: elapse()
// moves it and sweeps as the server would every 30 seconds. Nothing here is
// a product rule to copy: films are made of made-up beats.
import type {
  VideoCutAssistantRating,
  VideoCutAssistantReply,
  VideoCutCandidate,
  VideoCutCandidates,
  VideoCutCatalog,
  VideoCutEdit,
  VideoCutEvent,
  VideoCutExportFailure,
  VideoCutFailure,
  VideoCutLocalFile,
  VideoCutPart,
  VideoCutProject,
  VideoCutProjectAsset,
  VideoCutProjectFile,
  VideoCutProjectList,
  VideoCutProjectSong,
  VideoCutProjectSummary,
  VideoCutResumeFiles,
  VideoCutShot,
  VideoCutSongStructure,
  VideoCutTags,
  VideoCutTimeline,
} from "../../api.generated";
import { draftCoverFile } from "../lib/cover";
import { dayOf } from "../lib/days";
import { isUnsent } from "../lib/pages";
import { tagNamed } from "../lib/tags";

// FakeError is an answer other than success: its status and error code,
// and the message the server writes, which is the code where the page has
// its own words for it; edit_refused's is the reason to show.
export class FakeError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 422 | 503,
    readonly code: string,
    message = code,
  ) {
    super(message);
  }
}

export const SAMPLE_ID = "sample";
const MAX_FILES = 200;
const MAX_STARS = 5;
// 自定义's words at most (MaxVenusStyleText), counted in characters as the server does.
const MAX_STYLE_TEXT = 100;
// A member keeps this many projects at most, the sample aside.
const MAX_PROJECTS = 999;
const CANDIDATES = 6;
// Two minutes without a 报到 (docs/specs/venus.md#网页报到).
const REPORT_MS = 2 * 60 * 1000;
const UPLOAD_REPORT_MS = 75 * 1000;

export const catalog: VideoCutCatalog = {
  songs: [
    { id: "builtin:summer", title: "夏日", duration: 96, mood: "欢快", highlightStart: 42, pinned: true },
    { id: "builtin:road", title: "在路上", duration: 120, mood: "轻松", highlightStart: 58, pinned: true },
    { id: "builtin:home", title: "回家", duration: 88, mood: "静谧", highlightStart: 36, pinned: true },
    { id: "builtin:waves", title: "海浪", duration: 104, mood: "自然", highlightStart: 47, pinned: false },
    { id: "builtin:dusk", title: "黄昏", duration: 132, mood: "动感", highlightStart: 64, pinned: false },
    { id: "builtin:snow", title: "初雪", duration: 110, mood: "静谧", highlightStart: 51, pinned: false },
  ],
  aspects: [
    { id: "16:9", label: "横屏 16:9" },
    { id: "9:16", label: "竖屏 9:16" },
  ],
  styles: [
    { id: "smart", label: "智能推荐", open: true },
    { id: "people", label: "人物优先", open: false },
    { id: "scenery", label: "风景优先", open: false },
    { id: "chronological", label: "时间顺序", open: false },
  ],
  defaults: { song: "builtin:summer", aspect: "16:9", style: "smart" },
};

// The film every song makes here: four parts of 2-second slots, 30 seconds.
// Their names stand in for the content words the server finds (段落名).
const SECTIONS: [label: string, section: VideoCutPart["section"], slots: number][] = [
  ["前奏", "intro", 2],
  ["主歌", "verse", 5],
  ["副歌", "chorus", 6],
  ["尾奏", "outro", 2],
];
const SLOT_SECONDS = 2;
// The song's beats here: 120 a minute, a beat every half second of the film.
const BEAT_SECONDS = 0.5;
// The whole videos the fake's shots come from, as addAsset tells them.
const SOURCE_SECONDS = 12;
// The project's {标签} once its film is made: not 海, the server's fallback,
// so a page shows it took the project's own.
export const FAKE_TAG = "沙滩";

function partsOfSong(): VideoCutPart[] {
  const parts: VideoCutPart[] = [];
  let slot = 1;
  let at = 0;
  SECTIONS.forEach(([label, section, count], i) => {
    const start = at;
    const slots = Array.from({ length: count }, () => {
      const span = { slot: slot++, start: at, end: at + SLOT_SECONDS };
      at += SLOT_SECONDS;
      return span;
    });
    parts.push({ index: i + 1, label, section, start, end: at, slots });
  });
  return parts;
}

/**
 * A shot's piece of its video, put in a slot from start to end, as the
 * server's into: kept where it lasts the slot at its speed, else taken again
 * around its middle, slowed where the video is shorter (#963 review).
 */
export function fitInto<T extends Pick<VideoCutShot, "sourceDuration" | "from" | "to" | "speed">>(
  slot: { start: number; end: number },
  content: T,
): T {
  const length = slot.end - slot.start;
  const { sourceDuration, from, to, speed } = content;
  if (speed > 0 && to > from && Math.abs((to - from) / speed - length) <= 0.01) return content;
  const round = (t: number) => Math.round(t * 1000) / 1000;
  if (sourceDuration <= length) {
    const end = round(sourceDuration);
    return { ...content, from: 0, to: end, speed: Math.min(end / length, 1) };
  }
  const start = Math.min(Math.max((from + to) / 2 - length / 2, 0), sourceDuration - length);
  return { ...content, from: round(start), to: round(start + length), speed: 1 };
}

const filmSeconds = () => partsOfSong().at(-1)?.end ?? 0;

// The lengths every song has here. The film made is the shortest whatever is
// chosen: a fake song has only the parts above.
const LENGTHS: [length: NonNullable<VideoCutProject["settings"]["length"]>, seconds: number][] = [
  ["short", filmSeconds()],
  ["middle", 46],
  ["full", 72],
];

// The length for the videos chosen, as the server recommends it.
const recommendedLength = (files: VideoCutProjectFile[]) => {
  const chosen = files.filter((file) => file.selected && file.read && !file.readFailed);
  const seconds = chosen.reduce((sum, file) => sum + (file.duration ?? 0), 0);
  if (chosen.length < 30 || seconds < 20 * 60) return "short";
  return chosen.length <= 120 ? "middle" : "full";
};

// The song's loudness, one sample a beat: quiet in 前奏 and 尾奏, loudest in 副歌.
function energyOf(parts: VideoCutPart[]): number[] {
  const samples = Math.round(filmSeconds() / BEAT_SECONDS) + 1;
  const level = { intro: 0.25, verse: 0.5, chorus: 0.9, outro: 0.3 };
  return Array.from({ length: samples }, (_, i) => {
    const t = i * BEAT_SECONDS;
    const part = parts.find((p) => t < p.end) ?? parts[parts.length - 1];
    // A little up and down within the part, so the area is not flat.
    return Math.round((level[part.section] + (i % 2 === 0 ? 0.05 : -0.05)) * 100) / 100;
  });
}

const beatsOf = () => Array.from({ length: Math.round(filmSeconds() / BEAT_SECONDS) + 1 }, (_, i) => i * BEAT_SECONDS);

// The assistant's replies, by the words the fake looks for; the server's rules
// (M8-6) are its own, and only the kinds are the contract's.
const UNSUPPORTED: [RegExp, VideoCutAssistantReply["category"], VideoCutAssistantReply["effect"]?][] = [
  [/合并|合成一个|占两个小节/, "merge"],
  [/在哪|哪里拍|什么地方/, "location"],
  [/是谁|谁拍的/, "identity"],
  [/多少段|哪几天|一共|整个作品/, "project_stats"],
  [/字幕/, "effect", "subtitle"],
  [/转场/, "effect", "transition"],
  [/调色/, "effect", "color"],
  [/滤镜/, "effect", "filter"],
  [/配音/, "effect", "voiceover"],
  [/稳|抖|亮|暗|清晰|远|近/, "quality"],
  [/节奏|换首歌|短一点|竖屏|开场/, "overall"],
];
const GUIDES: [RegExp, VideoCutAssistantReply["category"]][] = [
  [/删/, "delete"],
  [/入点/, "in_point"],
  [/换顺序|换序/, "reorder"],
  [/撤销/, "undo"],
  [/添加素材/, "add_footage"],
];

// Step is what an undo or a redo puts back: the timeline with each slot's
// candidates and blacklist as they were.
interface Step {
  changed?: number[];
  timeline: VideoCutTimeline;
  replaced?: Map<number, VideoCutCandidate[]>;
  blacklist?: Map<number, Set<string>>;
}

interface Stored {
  uploadAttempt?: number;
  project: VideoCutProject;
  requestKeys: Map<string, string>;
  timeline?: VideoCutTimeline;
  // Previous and next snapshots follow the service’s 32-step limit.
  undo?: Step[];
  redo?: Step[];
  assets: VideoCutProjectAsset[];
  thumbnails?: Map<string, ArrayBuffer>;
  // What a pending proxy becomes, by video, and after how many more reads
  // of the video list; one not here stays pending.
  proxyTurns?: Map<string, ProxyTurn>;
  // The beats replace and place took out of each slot, latest first: candidates again.
  replaced?: Map<number, VideoCutCandidate[]>;
  // The beats deleted from each slot, never offered to it again (PRD 3.1).
  blacklist?: Map<number, Set<string>>;
  // The page's events, in the order taken (PRD 3.6), and the batches taken.
  events?: VideoCutEvent[];
  eventBatches?: Set<string>;
  // Retries made since the project last failed, kept once the failure clears.
  retries?: number;
  // The failed project is back in preparation until it starts again.
  recovering?: boolean;
  // Exports failed in a row, for the next exportFailure.
  exportFailures?: number;
  // The assistant's replies, by id, and the latest rating of each (M8-7).
  replies?: Map<string, VideoCutAssistantRating | undefined>;
  // The fake's clock at the last 报到, or at a request that counts as one.
  reportedAt: number;
  // The catalog's song chosen before a song was imported: it takes the
  // imported song's place when that is found unusable after generating.
  before?: string;
}

// CUSTOM is the style of 自定义, which the catalog does not list.
export const CUSTOM_STYLE = "custom";

const sameFile = (a: VideoCutLocalFile, b: VideoCutLocalFile) =>
  a.name === b.name && a.size === b.size && Date.parse(a.modifiedAt) === Date.parse(b.modifiedAt);

const isRead = (files: VideoCutProjectFile[]) => files.every((file) => file.read);

// The states an imported song found unusable is replaced in: from asking
// to generate until the film is made (PRD v0.5 3.4).
const replaceable: VideoCutProject["state"][] = ["uploading", "upload_interrupted", "queued", "generating", "failed"];

// What a create asks for, by its files as the browser tells them: the same
// key with other files is another request.
const createRequest = (files: VideoCutLocalFile[]) =>
  `create:${JSON.stringify(files.map((file) => [file.name, file.size, Date.parse(file.modifiedAt)]))}`;

export interface FakeOptions {
  // A read of a project moves it one step; off, only step() does.
  advanceOnRead?: boolean;
  // Uploading needs nothing from the page: every selected file arrives at the next step.
  uploadsArrive?: boolean;
}

// ProxyTurn is a pending proxy made, or failed, after looks more reads of
// the project's video list, as the server would in its own time.
export interface ProxyTurn {
  to: "ready" | "failed";
  looks: number;
}

export class VenusFake {
  private readonly stored = new Map<string, Stored>();
  // The projects to be named by their videos' days once these are read.
  private readonly naming = new Set<string>();
  private readonly importDrafts = new Map<
    string,
    { projectId?: string; events?: VideoCutEvent[]; eventBatches?: Set<string> }
  >();
  private clock = Date.parse("2026-12-01T09:00:00Z");
  private ids = 0;
  // The member deleted the sample: it is every member's, so it only leaves their list.
  private sampleHidden = false;
  readonly options: Required<FakeOptions>;

  constructor(options: FakeOptions = {}) {
    this.options = { advanceOnRead: true, uploadsArrive: true, ...options };
    this.stored.set(SAMPLE_ID, this.makeSample());
  }

  // now ticks a millisecond, so every change has a time of its own without
  // moving the clock 报到 is kept by.
  private now(): string {
    this.clock += 1;
    return new Date(this.clock).toISOString();
  }

  private nextId(prefix: string): string {
    this.ids += 1;
    return `${prefix}:${this.ids}`;
  }

  private builtinSong(id: string): VideoCutProjectSong {
    const song = catalog.songs.find((s) => s.id === id);
    if (!song) throw new FakeError(400, "validation_failed");
    return {
      source: "builtin",
      id: song.id,
      title: song.title,
      duration: song.duration,
      status: "ready",
      highlightStart: song.highlightStart,
    };
  }

  private makeSample(): Stored {
    const at = new Date(this.clock).toISOString();
    const files: VideoCutProjectFile[] = Array.from({ length: 8 }, (_, i) => ({
      id: `sample-file:${i + 1}`,
      name: `山景-${i + 1}.mp4`,
      size: 20_000_000,
      modifiedAt: at,
      read: true,
      duration: 12,
      width: 1920,
      height: 1080,
      takenAt: at,
      readFailed: false,
      selected: true,
      starred: false,
      upload: "done",
      assetId: `sample-asset:${i + 1}`,
      analysis: "done",
    }));
    const project: VideoCutProject = {
      id: SAMPLE_ID,
      name: "示例",
      sample: true,
      state: "ready",
      createdAt: at,
      updatedAt: at,
      fileCount: files.length,
      filesRead: files.length,
      progress: { files: 8, uploaded: 8, analysed: 8, skipped: 0, percent: 100, slow: false },
      // Rendered in advance, so 导出 downloads it at once; the sample stays 已完成.
      film: { duration: filmSeconds(), exportedAt: at, size: 48_000_000 },
      tag: FAKE_TAG,
      coverAssetId: "sample-asset:1",
      coverAt: 0,
      settings: {
        song: this.builtinSong(catalog.defaults.song),
        aspect: "16:9",
        aspectMode: "auto",
        lengthMode: "auto",
        style: catalog.defaults.style,
        filmDuration: 30,
      },
      files,
    };
    const stored: Stored = { project, requestKeys: new Map(), assets: [], reportedAt: this.clock };
    stored.timeline = this.makeTimeline(stored);
    return stored;
  }

  // --- Reading

  // list moves on, as a read of each would, the projects whose work goes on
  // by itself: the start page polls the list, not each project. The most
  // recently changed come first.
  list(): VideoCutProjectList {
    if (this.options.advanceOnRead) for (const stored of this.stored.values()) this.advance(stored);
    const own = [...this.stored.values()]
      .filter((s) => !s.project.sample)
      .sort((a, b) => b.project.updatedAt.localeCompare(a.project.updatedAt));
    const sample = this.sampleHidden ? undefined : this.stored.get(SAMPLE_ID);
    return { items: [...own, ...(sample ? [sample] : [])].map(summaryOf) };
  }

  private find(id: string): Stored {
    const stored = this.stored.get(id);
    if (!stored) throw new FakeError(404, "not_found");
    return stored;
  }

  private writable(id: string): Stored {
    const stored = this.find(id);
    if (stored.project.sample) throw new FakeError(403, "sample_read_only");
    return stored;
  }

  // taken is the project that took requestKey for this very request, which
  // repeats it; the key taken for another request, on any project, is a
  // conflict, and a key nobody took is undefined.
  private taken(requestKey: string, request: string): Stored | undefined {
    for (const stored of this.stored.values()) {
      const made = stored.requestKeys.get(requestKey);
      if (made === undefined) continue;
      if (made === request) return stored;
      throw new FakeError(409, "conflict");
    }
    return undefined;
  }

  // admission is the request record of an upload admitted as its current
  // attempt, as the server keeps it.
  private admission(stored: Stored, prefix: string) {
    return `${prefix}${stored.uploadAttempt ?? 0}`;
  }

  // replayed is whether requestKey already admitted this request on stored;
  // one that admitted an earlier attempt is refused (409).
  private replayed(stored: Stored, requestKey: string, prefix: string) {
    const made = stored.requestKeys.get(requestKey);
    if (!made?.startsWith(prefix)) return false;
    if (made !== this.admission(stored, prefix)) throw new FakeError(409, "project_state");
    return true;
  }

  private inState(stored: Stored, ...states: VideoCutProject["state"][]) {
    if (!states.includes(stored.project.state)) throw new FakeError(409, "project_state");
  }

  private uploadBlocked(id: string) {
    return [...this.stored.values()].some(({ project }) => project.id !== id && project.state === "uploading");
  }

  private hasUploadsLeft(project: VideoCutProject) {
    return project.files.some(isUnsent);
  }

  project(id: string): VideoCutProject {
    const stored = this.find(id);
    if (this.options.advanceOnRead) this.advance(stored);
    const project = stored.project;
    if ((project.state === "pending" || project.state === "upload_interrupted") && this.uploadBlocked(id)) {
      return { ...project, uploadBlocked: true };
    }
    return project;
  }

  // step moves a project one step on, as time would.
  step(id: string): VideoCutProject {
    const stored = this.find(id);
    this.advance(stored);
    return stored.project;
  }

  // made creates a project from files and steps it until its film is made,
  // and its videos' proxies with it.
  made(requestKey: string, files: VideoCutLocalFile[]): VideoCutProject {
    const { project } = this.create(requestKey, files);
    // A key is one request's: generating takes its own.
    this.generate(project.id, `${requestKey}:generate`);
    for (let i = 0; i < 20 && project.state !== "ready"; i++) this.step(project.id);
    if (project.state !== "ready") throw new Error(`fake: ${project.id} stopped at ${project.state}`);
    for (const asset of this.find(project.id).assets) this.setProxy(project.id, asset.assetId, "ready");
    return project;
  }

  // touch is a change the member made: updatedAt, which the list goes by,
  // moves only with those. What the server goes on with by itself (advance,
  // sweep, interrupt, fail) leaves it, so the cards keep their places.
  private touch(stored: Stored) {
    stored.project.updatedAt = this.now();
  }

  private advance(stored: Stored) {
    const project = stored.project;
    const progress = project.progress;
    // An imported song's analysis is done by the next step.
    if (project.settings.song?.status === "analysing") this.songReady(project.id);
    switch (project.state) {
      case "uploading": {
        if (this.options.uploadsArrive) {
          for (const file of project.files) {
            if (!file.selected || file.upload === "done") continue;
            file.upload = "done";
            file.assetId ??= `asset:${file.id}`;
            file.analysis = "done";
            this.addAsset(stored, file.assetId, file.id, "done");
          }
        }
        // Without them the page uploads each file (addVideo); the project
        // goes on once every selected one has arrived.
        if (project.files.some((file) => file.selected && file.upload !== "done")) return;
        this.startMaking(stored);
        break;
      }
      case "queued":
        if (this.busy(stored)) return;
        this.startMaking(stored);
        break;
      case "generating":
        progress.percent = Math.min(100, (progress.percent ?? 0) + 50);
        progress.remainingSeconds = progress.percent >= 100 ? undefined : 30;
        if (progress.percent >= 100) {
          stored.timeline = this.makeTimeline(stored);
          project.state = "ready";
          // A film made keeps its own length and offers no other.
          delete project.settings.lengths;
          project.settings.filmDuration = filmSeconds();
          project.film = { duration: stored.timeline.duration };
          // {标签}: the noun the server finds most in the film's plan; the
          // fake's beats are all of a beach, as its answers say (ask).
          project.tag = FAKE_TAG;
          project.coverAssetId = stored.timeline.shots[0]?.assetId;
          project.coverAt = stored.timeline.shots[0]?.from ?? 0;
        }
        break;
      case "exporting": {
        // Waiting for another project's export: it starts, at 0, once none renders.
        if (project.exportProgress?.queued) {
          if (!this.exportingOther(stored)) project.exportProgress = { percent: 0 };
          break;
        }
        // Half the shots a look: 0 when asked, 50, then exported.
        const percent = (project.exportProgress?.percent ?? 0) + 50;
        if (percent < 100) {
          project.exportProgress = { percent, remainingSeconds: 30 };
          break;
        }
        project.state = "exported";
        project.exportProgress = undefined;
        stored.exportFailures = 0;
        project.film = { duration: stored.timeline?.duration ?? 0, exportedAt: this.now(), size: 48_000_000 };
        break;
      }
      default:
        return;
    }
  }

  private busy(stored: Stored): boolean {
    return [...this.stored.values()].some((s) => s !== stored && s.project.state === "generating");
  }

  // exportingOther is whether another project's export is rendering: exports
  // go one at a time (PRD 3.4), the rest wait queued.
  private exportingOther(stored: Stored): boolean {
    return [...this.stored.values()].some(
      (s) => s !== stored && s.project.state === "exporting" && !s.project.exportProgress?.queued,
    );
  }

  // startMaking is where every selected file has arrived and been analysed:
  // the film is arranged now, or once the project generating ends.
  private startMaking(stored: Stored) {
    delete stored.project.uploadAttempt;
    const { project } = stored;
    const progress = project.progress;
    progress.uploaded = progress.files;
    progress.analysed = progress.files;
    // Nothing of the film is arranged yet, whatever an earlier try got to:
    // no percent until arranging starts (the page shows —).
    delete progress.percent;
    project.state = this.busy(stored) ? "queued" : "generating";
    progress.remainingSeconds = 60;
  }

  // --- 报到

  private report(stored: Stored) {
    stored.reportedAt = this.clock;
  }

  // elapse moves the fake's clock on, as time would, and does what the
  // server's sweep does (docs/specs/venus.md#网页报到).
  elapse(seconds: number) {
    this.clock += seconds * 1000;
    this.sweep();
  }

  // Local reading expires after two minutes. An upload expires earlier.
  sweep() {
    for (const [id, stored] of this.stored) {
      const project = stored.project;
      const timeout = project.state === "uploading" ? UPLOAD_REPORT_MS : REPORT_MS;
      if (this.clock - stored.reportedAt < timeout) continue;
      switch (project.state) {
        case "importing":
        case "pending": {
          if (project.state === "importing") {
            if (!project.files.some((file) => file.read && !file.readFailed)) {
              this.stored.delete(id);
              continue;
            }
            project.state = "pending";
          }
          const read = project.files.filter((file) => file.read);
          if (read.length === project.files.length) continue;
          project.files = read;
          project.fileCount = read.length;
          project.filesRead = read.length;
          this.settle(project);
          break;
        }
        case "uploading":
          project.state = "upload_interrupted";
          break;
        default:
          continue;
      }
    }
  }

  // --- The start and prepare pages

  create(
    requestKey: string,
    files: VideoCutLocalFile[],
    importDraftId?: string,
    folderName?: string,
  ): { project: VideoCutProject; created: boolean } {
    const request = JSON.stringify([createRequest(files), importDraftId, folderName]);
    const made = this.taken(requestKey, request);
    if (made) return { project: made.project, created: false };
    if (importDraftId && this.importDrafts.get(importDraftId)?.projectId) throw new FakeError(409, "conflict");
    const own = [...this.stored.values()].filter((stored) => !stored.project.sample).length;
    if (own >= MAX_PROJECTS) throw new FakeError(422, "too_many_projects");
    const at = this.now();
    const project: VideoCutProject = {
      id: this.nextId("project"),
      name: this.projectName(folderName),
      sample: false,
      state: "importing",
      createdAt: at,
      updatedAt: at,
      fileCount: 0,
      filesRead: 0,
      progress: { files: 0, uploaded: 0, analysed: 0, skipped: 0, slow: false },
      settings: {
        song: this.builtinSong(catalog.defaults.song),
        aspect: catalog.defaults.aspect,
        aspectMode: "manual",
        lengthMode: "auto",
        style: catalog.defaults.style,
      },
      files: [],
    };
    const stored: Stored = {
      project,
      requestKeys: new Map([[requestKey, request]]),
      assets: [],
      reportedAt: this.clock,
    };
    if (folderName === undefined) this.naming.add(project.id);
    this.putFiles(stored, files);
    this.stored.set(project.id, stored);
    if (importDraftId) {
      const draft = this.importDrafts.get(importDraftId);
      stored.events = draft?.events;
      stored.eventBatches = draft?.eventBatches;
      this.importDrafts.set(importDraftId, { projectId: project.id });
    }
    return { project, created: true };
  }

  addFiles(id: string, files: VideoCutLocalFile[]): VideoCutProject {
    const stored = this.writable(id);
    this.inState(stored, "importing", "pending");
    this.putFiles(stored, files);
    this.report(stored);
    this.touch(stored);
    return stored.project;
  }

  // putFiles takes the whole list or, refusing it, changes nothing. A file
  // whose reading failed is read, and loses its 勾选 and 星标; read again, it
  // stays unselected until the page selects it. A pending project stays
  // pending whatever is added: generating waits for the new files instead.
  private putFiles(stored: Stored, files: VideoCutLocalFile[]) {
    const project = stored.project;
    const next = project.files.map((file) => ({ ...file }));
    for (const local of files) {
      if (local.size > 4 * 1024 ** 3) throw new FakeError(422, "file_too_large");
      const readFailed = local.readFailed ?? false;
      const read = local.read || readFailed;
      const known = next.find((file) => sameFile(file, local));
      if (known) {
        // Told again before it is read, as 继续选择 may: what was read stays.
        if (known.read && !read) continue;
        if (known.missingOnResume && read) Object.assign(known, { missingOnResume: undefined, selected: !readFailed });
        if (local.nasAssetId && known.readFailed) known.selected = true;
        Object.assign(known, local, { read, readFailed });
        if (local.nasAssetId) Object.assign(known, { assetId: local.nasAssetId, upload: "done" });
        if (readFailed) known.selected = false;
        continue;
      }
      if (next.length >= MAX_FILES) throw new FakeError(422, "too_many_files");
      next.push({
        ...local,
        read,
        readFailed,
        id: this.nextId("file"),
        selected: !readFailed,
        starred: false,
        upload: local.nasAssetId ? "done" : "none",
        ...(local.nasAssetId ? { assetId: local.nasAssetId } : {}),
        analysis: "none",
      });
    }
    project.files = next;
    project.fileCount = next.length;
    project.filesRead = next.filter((file) => file.read).length;
    if (project.state === "importing" && isRead(next)) project.state = "pending";
    if (project.state === "importing" || project.state === "pending") this.settle(project);
    if (project.state !== "importing" && this.naming.delete(project.id)) this.nameByDays(project);
  }

  // nameByDays names a project by its videos' days, as the server does once
  // its list is read (domain.VenusShotName).
  private nameByDays(project: VideoCutProject) {
    const now = this.clock;
    const read = project.files.filter((file) => !file.readFailed && file.takenAt);
    const days = read
      .filter((file) => Date.parse(file.takenAt ?? "") <= now + 86_400_000)
      .flatMap((file) => dayOf(file.takenAt) ?? [])
      .filter((day) => Number(day.slice(0, 4)) > 2000);
    const order = [...new Set(days)].sort();
    if (!order.length) return;
    const [first, last] = [order[0], order[order.length - 1]].map((day) => day.split("-").map(Number));
    const date = ([year, month, day]: number[], long: boolean) => `${long ? `${year}年` : ""}${month}月${day}日`;
    const years = first[0] !== last[0];
    const from = date(first, years || first[0] !== new Date(now).getFullYear());
    const to = !years && first[1] === last[1] ? `${last[2]}日` : date(last, years);
    project.name = this.projectName(order.length === 1 ? from : `${from}至${to}·${order.length}天`);
  }

  private projectName(folder?: string) {
    if (folder !== undefined && (!folder.trim() || [...folder].length > 255 || /[/\\\r\n\0]/.test(folder))) {
      throw new FakeError(400, "validation_failed");
    }
    const names = [...this.stored.values()].filter((s) => !s.project.sample).map((s) => s.project.name);
    const base = [...(folder?.trim() ?? "新的旅行")].slice(0, 60).join("").trimEnd();
    if (folder && !names.includes(base)) return base;
    let highest = folder ? 1n : 0n;
    const fit = (size: number) => [...base].slice(0, Math.max(0, 60 - size)).join("");
    for (const name of names) {
      const match = /^(.+) ([0-9]+)$/.exec(name);
      if (match && match[1] === fit(match[2].length + 1)) {
        const number = BigInt(match[2]);
        if (number > highest) highest = number;
      }
    }
    const suffix = " " + String(highest + 1n);
    return fit(suffix.length) + suffix;
  }

  // settle sets what follows the selected files and the song.
  private settle(project: VideoCutProject) {
    this.autoAspect(project);
    this.autoLength(project);
  }

  // autoLength sets the length by the selected files while it is automatic,
  // and the lengths of the song, which has none until it is analysed.
  private autoLength({ settings, files }: VideoCutProject) {
    const recommended = recommendedLength(files);
    if (settings.lengthMode === "auto") settings.length = recommended;
    delete settings.lengths;
    delete settings.filmDuration;
    if (settings.song?.status !== "ready") return;
    settings.lengths = LENGTHS.map(([length, seconds]) => ({ length, seconds, recommended: length === recommended }));
    settings.filmDuration = settings.lengths.find((l) => l.length === settings.length)?.seconds;
  }

  // autoAspect sets the aspect by the selected files while it is automatic:
  // landscape or portrait, whichever more are, landscape when as many.
  private autoAspect(project: VideoCutProject) {
    if (project.settings.aspectMode !== "auto") return;
    let landscape = 0;
    let portrait = 0;
    for (const file of project.files) {
      if (!file.selected || !file.width || !file.height) continue;
      if (file.height > file.width) portrait += 1;
      else landscape += 1;
    }
    if (landscape + portrait === 0) return;
    project.settings.aspect = portrait > landscape ? "9:16" : "16:9";
  }

  cancelImport(id: string, fileIds: string[]): VideoCutProject | undefined {
    const requested = new Set(fileIds);
    if (!requested.size || requested.size > MAX_FILES || requested.size !== fileIds.length || requested.has(""))
      throw new FakeError(400, "validation_failed");
    const stored = this.writable(id);
    this.inState(stored, "importing", "pending");
    const { project } = stored;
    const cancelled = project.files.filter(
      (file) => requested.has(file.id) && !file.starred && (!file.read || file.readFailed),
    );
    if (!cancelled.length) return project;
    if (cancelled.length === project.files.length) {
      this.stored.delete(id);
      return undefined;
    }
    for (const file of cancelled) this.removeFile(id, file.id);
    return project;
  }

  putThumbnail(id: string, fileId: string, jpeg: ArrayBuffer) {
    const stored = this.writable(id);
    const file = stored.project.files.find((item) => item.id === fileId && item.read && !item.readFailed);
    if (!file) throw new FakeError(404, "not_found");
    const thumbnails = (stored.thumbnails ??= new Map());
    if (!thumbnails.has(fileId)) thumbnails.set(fileId, jpeg);
    file.hasThumbnail = true;
  }

  thumbnail(id: string, fileId: string): ArrayBuffer {
    const stored = this.find(id);
    const jpeg = stored.project.files.some((file) => file.id === fileId) && stored.thumbnails?.get(fileId);
    if (!jpeg) throw new FakeError(404, "not_found");
    return jpeg;
  }

  // A failed import may return to preparation with no usable files.
  // Skipping the last non-failed file still deletes the project.
  removeFile(id: string, fileId: string, ignoreAllFailed = false): VideoCutProject | undefined {
    const stored = this.writable(id);
    this.inState(stored, "importing", "pending");
    const target = stored.project.files.find((file) => file.id === fileId);
    if (!target) throw new FakeError(404, "not_found");
    if (ignoreAllFailed && !target.readFailed) throw new FakeError(409, "project_state");
    const files = stored.project.files.filter((file) =>
      ignoreAllFailed ? !file.readFailed || file.starred : file.id !== fileId,
    );
    if (files.length === 0 && !target.readFailed) {
      this.stored.delete(id);
      return undefined;
    }
    for (const file of stored.project.files)
      if (ignoreAllFailed ? file.readFailed && !file.starred : file.id === fileId) stored.thumbnails?.delete(file.id);
    stored.project.files = files;
    stored.project.fileCount = files.length;
    stored.project.filesRead = files.filter((file) => file.read).length;
    if (stored.project.state === "importing" && isRead(files)) stored.project.state = "pending";
    this.settle(stored.project);
    this.touch(stored);
    return stored.project;
  }

  select(id: string, changes: { fileId: string; selected?: boolean; starred?: boolean }[]): VideoCutProject {
    const stored = this.writable(id);
    this.inState(stored, "importing", "pending");
    const next = stored.project.files.map((file) => ({ ...file }));
    for (const change of changes) {
      const file = next.find((f) => f.id === change.fileId);
      if (!file) throw new FakeError(404, "not_found");
      // A file the browser could not read is never chosen.
      if ((file.readFailed || file.missingOnResume) && (change.selected || change.starred))
        throw new FakeError(400, "validation_failed");
      if (change.selected !== undefined) file.selected = change.selected;
      if (change.starred !== undefined) file.starred = change.starred;
    }
    if (next.filter((file) => file.starred).length > MAX_STARS) throw new FakeError(422, "too_many_stars");
    stored.project.files = next;
    this.settle(stored.project);
    this.touch(stored);
    return stored.project;
  }

  settings(
    id: string,
    change: {
      name?: string;
      aspect?: string;
      aspectMode?: "auto" | "manual";
      length?: "short" | "middle" | "full";
      lengthMode?: "auto" | "manual";
      style?: string;
      styleText?: string;
      builtinSong?: string;
    },
  ): VideoCutProject {
    const stored = this.writable(id);
    const project = stored.project;
    if (change.name !== undefined) {
      const name = change.name.trim();
      if (Object.keys(change).length !== 1 || !name || [...change.name].length > 60 || /[\r\n\0]/.test(change.name)) {
        throw new FakeError(400, "validation_failed");
      }
      if (this.naming.delete(id) || project.name !== name) {
        project.name = name;
        this.touch(stored);
      }
      return project;
    }
    this.inState(stored, "importing", "pending");
    // Every change is checked before any is made: a refused request changes nothing.
    if (change.aspect !== undefined && !catalog.aspects.some((a) => a.id === change.aspect)) {
      throw new FakeError(400, "validation_failed");
    }
    // Choosing an aspect is manual: with auto too, the request says both.
    if (change.aspect !== undefined && change.aspectMode === "auto") throw new FakeError(400, "validation_failed");
    // And so is choosing a length.
    if (change.length !== undefined && change.lengthMode === "auto") throw new FakeError(400, "validation_failed");
    if (
      change.style !== undefined &&
      change.style !== CUSTOM_STYLE &&
      !catalog.styles.some((s) => s.open && s.id === change.style)
    ) {
      throw new FakeError(400, "validation_failed");
    }
    if (
      change.styleText !== undefined &&
      ([...change.styleText].length > MAX_STYLE_TEXT || change.styleText.includes("\0"))
    ) {
      throw new FakeError(400, "validation_failed");
    }
    const song = change.builtinSong === undefined ? undefined : this.builtinSong(change.builtinSong);
    const settings = project.settings;
    if (change.aspect !== undefined) {
      settings.aspect = change.aspect;
      settings.aspectMode = "manual";
    }
    if (change.aspectMode !== undefined) settings.aspectMode = change.aspectMode;
    if (change.length !== undefined) {
      settings.length = change.length;
      settings.lengthMode = "manual";
    }
    if (change.lengthMode !== undefined) settings.lengthMode = change.lengthMode;
    if (change.style !== undefined) settings.style = change.style;
    if (change.styleText !== undefined) settings.styleText = change.styleText;
    if (song) {
      settings.song = song;
      stored.before = undefined;
    }
    this.settle(project);
    this.touch(stored);
    return project;
  }

  // chooseSong is an imported song, before generating. As on the server, it
  // is analysed first: songReady or songUnusable says what the analysis
  // found, and the next step finds it ready. The catalog's song before is
  // remembered, over imports one after another; its default without one.
  chooseSong(id: string, song: Omit<VideoCutProjectSong, "status">): VideoCutProject {
    const stored = this.writable(id);
    this.inState(stored, "importing", "pending");
    const before = stored.project.settings.song;
    if (before?.source === "builtin") stored.before = before.id;
    else stored.before ??= catalog.defaults.song;
    stored.project.settings.song = { ...song, status: "analysing" };
    this.settle(stored.project);
    this.touch(stored);
    return stored.project;
  }

  // songReady is what the song's analysis finds in the background: a verse
  // and chorus to cut to, and the highlight 试听 starts at (allin1).
  songReady(id: string): VideoCutProject {
    const { project } = this.find(id);
    if (!project.settings.song) throw new FakeError(404, "not_found");
    project.settings.song.status = "ready";
    project.settings.song.highlightStart ??= 20;
    this.autoLength(project);
    return project;
  }

  // songUnusable is what the song's analysis finds in the background: no
  // beats in it. Before generating only the song is marked: the page goes
  // back itself. After, an imported song is replaced by the catalog's song
  // before it, or the default when the catalog has no such song, and the
  // project goes on (PRD v0.5 3.4).
  songUnusable(id: string): VideoCutProject {
    const stored = this.find(id);
    const { project } = stored;
    const song = project.settings.song;
    if (!song) throw new FakeError(404, "not_found");
    song.status = "unusable";
    delete song.highlightStart;
    if (song.source === "imported" && replaceable.includes(project.state)) {
      const before = catalog.songs.some((s) => s.id === stored.before) ? stored.before : undefined;
      project.settings.song = {
        ...this.builtinSong(before ?? catalog.defaults.song),
        replaced: { title: song.title },
      };
      stored.before = undefined;
    }
    this.autoLength(project);
    return project;
  }

  songStructure(id: string): VideoCutSongStructure {
    const song = this.find(id).project.settings.song;
    if (!song || song.status !== "ready") throw new FakeError(409, "song_not_ready");
    const parts = partsOfSong();
    return {
      song,
      from: 0,
      to: filmSeconds(),
      parts,
      energy: energyOf(parts),
      energyStep: BEAT_SECONDS,
      beats: beatsOf(),
    };
  }

  heartbeat(id: string, attempt?: number, leaving = false) {
    this.sweep();
    const stored = this.find(id);
    if (attempt !== undefined && (stored.project.state !== "uploading" || stored.uploadAttempt !== attempt)) {
      if (!leaving) throw new FakeError(409, "upload_inactive");
      return;
    }
    if (leaving) {
      this.interrupt(id);
      return;
    }
    this.report(stored);
  }

  private beginUpload(stored: Stored) {
    stored.uploadAttempt = (stored.uploadAttempt ?? 0) + 1;
    stored.project.uploadAttempt = stored.uploadAttempt;
    stored.project.state = "uploading";
  }

  generate(id: string, requestKey: string): VideoCutProject {
    const stored = this.writable(id);
    const prefix = `generate:${id}:`;
    if (this.replayed(stored, requestKey, prefix)) return stored.project;
    this.taken(requestKey, prefix);
    this.inState(stored, "pending");
    // Files added while pending: generating waits until they are read.
    if (!isRead(stored.project.files)) throw new FakeError(409, "files_unread");
    const chosen = stored.project.files.filter((file) => file.selected).length;
    if (chosen === 0) throw new FakeError(422, "nothing_selected");
    if (stored.project.files.some((file) => file.starred && !file.selected))
      throw new FakeError(400, "validation_failed");
    if (stored.project.settings.song?.status === "unusable") throw new FakeError(422, "song_unusable");
    if (this.hasUploadsLeft(stored.project) && this.uploadBlocked(id)) throw new FakeError(409, "upload_busy");
    stored.recovering = false;
    if (this.hasUploadsLeft(stored.project)) this.beginUpload(stored);
    else stored.project.state = "uploading";
    stored.requestKeys.set(requestKey, this.admission(stored, prefix));
    const received = stored.project.files.filter((file) => file.selected && file.upload === "done");
    const skipped = received.filter((file) => file.analysis === "skipped").length;
    const analysed = received.filter((file) => file.analysis === "done").length + skipped;
    stored.project.progress = { files: chosen, uploaded: received.length, analysed, skipped, slow: false };
    if (!this.hasUploadsLeft(stored.project)) this.startMaking(stored);
    this.report(stored);
    this.touch(stored);
    return stored.project;
  }

  // interrupt is what the server decides when the page stops reporting.
  interrupt(id: string): VideoCutProject {
    const stored = this.find(id);
    this.inState(stored, "uploading");
    stored.project.state = "upload_interrupted";
    return stored.project;
  }

  // resume is the only way back from upload_interrupted. Files given to the
  // project while interrupted were kept: with every selected one there, it
  // goes straight on.
  resume(id: string, requestKey?: string, uploadAttempt?: number, selection?: VideoCutResumeFiles): VideoCutProject {
    const stored = this.writable(id);
    const prefix = `resume:${id}:${JSON.stringify({ uploadAttempt, selection })}:`;
    if (requestKey) {
      if (this.replayed(stored, requestKey, prefix)) return stored.project;
      this.taken(requestKey, this.admission(stored, prefix));
    }
    this.inState(stored, "upload_interrupted");
    if (uploadAttempt !== undefined && uploadAttempt !== (stored.uploadAttempt ?? 0))
      throw new FakeError(409, "project_state");
    const next = selection ? this.reconcileResume(stored, selection) : stored.project;
    const needsUpload = this.hasUploadsLeft(next);
    if (needsUpload && this.uploadBlocked(id)) throw new FakeError(409, "upload_busy");
    Object.assign(stored.project, next);
    if (needsUpload) {
      this.beginUpload(stored);
    } else {
      this.startMaking(stored);
    }
    if (requestKey) stored.requestKeys.set(requestKey, this.admission(stored, prefix));
    this.report(stored);
    this.touch(stored);
    return stored.project;
  }

  private reconcileResume(stored: Stored, selection: VideoCutResumeFiles): VideoCutProject {
    if (selection.uploadAttempt === undefined || selection.uploadAttempt === null)
      throw new FakeError(400, "validation_failed");
    if (selection.uploadAttempt !== (stored.uploadAttempt ?? 0)) throw new FakeError(409, "project_state");
    const { availableFileIds, missingFileIds, additionalFiles = [] } = selection;
    if (!Array.isArray(availableFileIds) || !Array.isArray(missingFileIds)) throw new FakeError(400, "invalid_request");
    const ids = [...availableFileIds, ...missingFileIds];
    if (new Set(ids).size !== ids.length || ids.length > MAX_FILES) throw new FakeError(400, "validation_failed");
    const next = { ...stored.project, files: stored.project.files.map((file) => ({ ...file })) };
    const accounted = new Set(ids);
    const missing = new Set(missingFileIds);
    for (const file of next.files.filter((file) => file.selected && !file.readFailed)) {
      const reported = accounted.delete(file.id);
      if (file.upload === "done") continue;
      if (!reported) throw new FakeError(409, "project_state");
      if (missing.has(file.id) && file.starred) throw new FakeError(400, "validation_failed");
      if (missing.has(file.id)) Object.assign(file, { selected: false, starred: false, missingOnResume: true });
    }
    if (accounted.size) throw new FakeError(409, "project_state");
    if (!next.files.some((file) => file.selected)) throw new FakeError(422, "nothing_selected");
    if (
      additionalFiles.some(
        (local) => !local.read || local.readFailed || next.files.some((file) => sameFile(file, local)),
      )
    )
      throw new FakeError(400, "validation_failed");
    this.putFiles({ ...stored, project: next }, additionalFiles);
    next.progress = { ...next.progress, files: next.files.filter((file) => file.selected).length };
    return next;
  }

  // fail makes a project fail at a step, as the server would; cause says
  // more of the reason (service_down for a key DeepSeek refused, #952).
  fail(
    id: string,
    step: VideoCutFailure["step"],
    reason: VideoCutFailure["reason"],
    cause?: VideoCutFailure["cause"],
  ): VideoCutProject {
    const stored = this.find(id);
    stored.project.state = "failed";
    stored.project.failure = { step, reason, retries: stored.retries ?? 0, ...(cause && { cause }) };
    return stored.project;
  }

  prepareFailed(id: string): VideoCutProject {
    const stored = this.writable(id);
    if (stored.project.state === "pending" && stored.recovering) return stored.project;
    this.inState(stored, "failed", "upload_interrupted");
    stored.recovering = true;
    stored.project.state = "pending";
    stored.project.failure = undefined;
    this.report(stored);
    this.touch(stored);
    return stored.project;
  }

  retry(id: string): VideoCutProject {
    const stored = this.writable(id);
    this.inState(stored, "failed");
    const failure = stored.project.failure;
    // As many retries as asked (M5-3); the page counts them to say 联系我们.
    if (!failure) throw new FakeError(409, "project_state");
    stored.retries = failure.retries + 1;
    // Back to the step that failed, analysis or generating (an upload never
    // fails a project); generating starts over and waits its turn like any
    // other.
    stored.project.failure = undefined;
    this.startMaking(stored);
    // It is a 报到 too, as the contract has it: the last was before it failed.
    this.report(stored);
    this.touch(stored);
    return stored.project;
  }

  // --- Videos

  assetsOf(id: string): VideoCutProjectAsset[] {
    const stored = this.find(id);
    // An added video's analysis ends by the next look; a pending proxy turns
    // when its turn says.
    const listed = stored.assets.map((asset) => ({ ...asset }));
    for (const asset of stored.assets) {
      if (asset.analysis === "running") asset.analysis = "done";
      const turn = stored.proxyTurns?.get(asset.assetId);
      if (asset.proxy !== "pending" || !turn) continue;
      turn.looks -= 1;
      if (turn.looks > 0) continue;
      asset.proxy = turn.to;
      stored.proxyTurns?.delete(asset.assetId);
    }
    return listed;
  }

  private addAsset(
    stored: Stored,
    assetId: string,
    fileId: string | undefined,
    analysis: VideoCutProjectAsset["analysis"],
  ) {
    const known = stored.assets.find((asset) => asset.assetId === assetId);
    if (known) return known;
    // Every video given waits for its proxy, as on the server: pending, and
    // made by the next look at the list (made() has them made with the film).
    const asset: VideoCutProjectAsset = {
      assetId,
      analysis,
      proxy: "pending",
      addedAt: this.now(),
      duration: 12,
      width: 1920,
      height: 1080,
    };
    (stored.proxyTurns ??= new Map()).set(assetId, { to: "ready", looks: 1 });
    if (fileId) asset.fileId = fileId;
    // When it was shot, as its file says: 已导入素材 lists the videos by day (M7-4).
    const takenAt = fileId && stored.project.files.find((file) => file.id === fileId)?.takenAt;
    if (takenAt) asset.takenAt = takenAt;
    stored.assets.push(asset);
    // Until the film is made, the card shows the first video uploaded.
    if (fileId && stored.project.coverAssetId === undefined) {
      stored.project.coverAssetId = assetId;
      stored.project.coverAt = 0;
    }
    return asset;
  }

  addVideo(id: string, requestKey: string, assetId: string, fileId?: string): VideoCutProjectAsset {
    const stored = this.writable(id);
    // The same key again repeats the same request and nothing more; with
    // another request, or on another project, it is a conflict.
    const request = `asset:${id}:${assetId}:${fileId ?? ""}`;
    const repeated = this.taken(requestKey, request) && stored.assets.find((a) => a.assetId === assetId);
    if (repeated) return repeated;
    if (fileId) {
      // While interrupted the video is kept; the state waits for resume.
      this.inState(stored, "uploading", "upload_interrupted");
      this.report(stored);
      const file = stored.project.files.find((f) => f.id === fileId);
      if (!file) throw new FakeError(404, "not_found");
      // A file has one video: the same again is the one given, another a conflict.
      const given = file.assetId && stored.assets.find((a) => a.fileId === fileId);
      if (given) {
        if (file.assetId !== assetId) throw new FakeError(409, "conflict");
        return given;
      }
      file.upload = "done";
      file.assetId = assetId;
      file.analysis = "done";
      const progress = stored.project.progress;
      progress.uploaded = stored.project.files.filter((f) => f.selected && f.upload === "done").length;
      progress.analysed = progress.uploaded;
      stored.requestKeys.set(requestKey, request);
      return this.addAsset(stored, assetId, fileId, "done");
    }
    this.inState(stored, "ready", "exported");
    stored.requestKeys.set(requestKey, request);
    return this.addAsset(stored, assetId, undefined, "running");
  }

  // media says whether a video is the project's, to serve its proxy and
  // frames; another project's, or none, is not_found.
  media(id: string, assetId: string) {
    const stored = this.find(id);
    const own =
      stored.project.files.some((file) => file.assetId === assetId) ||
      stored.assets.some((asset) => asset.assetId === assetId) ||
      (stored.timeline?.shots.some((shot) => shot.assetId === assetId) ?? false);
    if (!own) throw new FakeError(404, "not_found");
  }

  // proxy says whether a video's proxy can be played: not made yet is
  // proxy_not_ready, never made proxy_failed (409). A shot's video the fake
  // has no asset for, as the sample's, has its proxy.
  proxy(id: string, assetId: string) {
    this.media(id, assetId);
    const asset = this.find(id).assets.find((a) => a.assetId === assetId);
    if (asset?.proxy === "pending") throw new FakeError(409, "proxy_not_ready");
    if (asset?.proxy === "failed") throw new FakeError(409, "proxy_failed");
  }

  // setProxy is the server finishing, or failing, a proxy, for the tests.
  // Set pending, it stays so until set again, or, given a turn, until that
  // many more reads of the video list.
  setProxy(id: string, assetId: string, proxy: VideoCutProjectAsset["proxy"], turn?: ProxyTurn) {
    const stored = this.find(id);
    const asset = stored.assets.find((a) => a.assetId === assetId);
    if (!asset) throw new FakeError(404, "not_found");
    asset.proxy = proxy;
    if (proxy === "pending" && turn) (stored.proxyTurns ??= new Map()).set(assetId, { ...turn });
    else stored.proxyTurns?.delete(assetId);
  }

  // songAudio says whether the project has a song to play.
  songAudio(id: string) {
    if (!this.find(id).project.settings.song) throw new FakeError(404, "not_found");
  }

  // --- The film page

  private makeTimeline(stored: Stored): VideoCutTimeline {
    const assets = stored.project.files.flatMap((file) => (file.selected && file.assetId ? [file.assetId] : []));
    const pool = assets.length > 0 ? assets : ["asset:none"];
    // The planning's sentence on each part, as the server keeps it (VideoCutPart.summary).
    const parts = partsOfSong().map((part) => ({ ...part, summary: `${part.label}这一段的画面` }));
    const shots: VideoCutShot[] = parts.flatMap((part) =>
      part.slots.map((span) => {
        const assetId = pool[(span.slot - 1) % pool.length];
        return {
          slot: span.slot,
          part: part.index,
          start: span.start,
          end: span.end,
          // A 2-second slot at 120 beats a minute is one bar of four.
          bars: 1,
          beat: `${assetId}/${span.slot}`,
          assetId,
          sourceDuration: SOURCE_SECONDS,
          from: 0,
          to: SLOT_SECONDS,
          speed: 1,
          anchor: false,
          fitted: false,
        };
      }),
    );
    return { revision: 1, duration: filmSeconds(), parts, shots, canUndo: false, canRedo: false };
  }

  timeline(id: string): VideoCutTimeline {
    const stored = this.find(id);
    if (!stored.timeline || !["ready", "exporting", "exported"].includes(stored.project.state)) {
      throw new FakeError(409, "project_state");
    }
    return stored.timeline;
  }

  // tagged are the videos that have each tag, by its name, in the order they
  // are offered; a test sets them. tagging says they are still being made.
  tagged: Record<string, string[]> = {};
  tagging = false;

  // tags lists 精选 at once and the others once they are made, those most
  // videos have first: the first five show before 更多.
  tags(id: string): VideoCutTags {
    this.timeline(id);
    const best = Object.keys(this.tagged).filter((name) => name === "精选");
    const others = Object.keys(this.tagged)
      .filter((name) => name !== "精选")
      .sort((a, b) => this.tagged[b].length - this.tagged[a].length);
    const names = this.tagging ? best : [...best, ...others];
    return {
      pending: this.tagging,
      items: names.map((name, i) => ({ name, count: this.tagged[name].length, first: i < best.length + 4 })),
    };
  }

  candidates(id: string, slot: number, distinctAssets = false, tag?: string): VideoCutCandidates {
    const timeline = this.timeline(id);
    const shot = timeline.shots.find((s) => s.slot === slot);
    if (!shot) throw new FakeError(404, "not_found");
    if (tag !== undefined) {
      const items = (this.tagged[tag] ?? [])
        .filter((assetId) => assetId !== shot.assetId)
        .map((assetId) => ({
          assetId,
          beat: `${assetId}/${tag}`,
          from: 1,
          to: 1 + SLOT_SECONDS,
          duration: SLOT_SECONDS,
          fitted: false,
          at: 1 + SLOT_SECONDS / 2,
        }));
      return { slot, items };
    }
    // In the film, or deleted from this slot: not offered.
    const used = new Set([...timeline.shots.map((s) => s.beat), ...(this.find(id).blacklist?.get(slot) ?? [])]);
    if (distinctAssets) {
      const ids = new Set(timeline.shots.map((s) => s.assetId));
      ids.delete(shot.assetId);
      const items = [...ids].slice(0, CANDIDATES).map((assetId, i) => ({
        assetId,
        beat: assetId + "/alternate-" + slot,
        from: i,
        to: i + SLOT_SECONDS,
        duration: SLOT_SECONDS,
        fitted: false,
      }));
      return { slot, items };
    }
    // The beats taken out, latest first, then new ones: six at most, as the contract says.
    const items: VideoCutCandidate[] = (this.find(id).replaced?.get(slot) ?? [])
      .filter((c) => !used.has(c.beat))
      .slice(0, CANDIDATES);
    for (let k = 1; items.length < CANDIDATES && k <= CANDIDATES * 2; k++) {
      const beat = `${shot.assetId}/${slot}-${k}`;
      if (used.has(beat) || items.some((c) => c.beat === beat)) continue;
      const from = k % (SOURCE_SECONDS - SLOT_SECONDS);
      items.push({ beat, assetId: shot.assetId, from, to: from + SLOT_SECONDS, duration: SLOT_SECONDS, fitted: false });
    }
    return { slot, items };
  }

  edit(id: string, baseRevision: number, edit: VideoCutEdit): VideoCutTimeline {
    const stored = this.writable(id);
    this.inState(stored, "ready", "exported");
    const before = this.timeline(id);
    if (baseRevision !== before.revision) throw new FakeError(409, "timeline_conflict");
    const shots = before.shots.map((shot) => ({ ...shot }));
    const at = (slot: number) => {
      const shot = shots.find((s) => s.slot === slot);
      if (!shot) throw new FakeError(422, "edit_refused");
      return shot;
    };
    const stepBefore = this.stepOf(stored);
    let changed: number[];
    let parts = before.parts;
    let unfilled: number[] = [];
    let droppedAnchors = 0;
    switch (edit.kind) {
      case "replace": {
        const shot = at(edit.slot);
        // The candidate's piece, as 取段规则 picked it; a search result's around
        // its hit frame (at), else from its start.
        const length = shot.end - shot.start;
        const around =
          edit.at === undefined
            ? undefined
            : Math.min(Math.max(0, edit.at - length / 2), Math.max(0, SOURCE_SECONDS - length));
        const picked =
          around === undefined
            ? this.candidates(id, edit.slot, edit.beat.includes("/alternate-")).items.find((c) => c.beat === edit.beat)
            : { assetId: edit.beat.split("/")[0], from: around, to: around + length, fitted: false };
        const { beat, assetId, from, to, fitted } = shot;
        const out = { beat, assetId, from, to, fitted, duration: to - from };
        stored.replaced ??= new Map();
        stored.replaced.set(edit.slot, [
          out,
          ...(stored.replaced.get(edit.slot) ?? []).filter((c) => c.beat !== out.beat),
        ]);
        Object.assign(shot, {
          beat: edit.beat,
          assetId: picked?.assetId ?? edit.beat.split("/")[0],
          from: edit.from ?? picked?.from ?? 0,
          to: edit.from === undefined ? (picked?.to ?? SLOT_SECONDS) : edit.from + length,
          fitted: picked?.fitted ?? false,
          anchor: true,
        });
        changed = [edit.slot];
        break;
      }
      case "remove": {
        // The slot takes the next candidate (venus.md, 删除镜头): right after a
        // replace, the beat it took out, which leads the list. The beat removed
        // was not wanted, so unlike replace's it is not put first.
        const next = this.candidates(id, edit.slot).items[0];
        if (!next) throw new FakeError(422, "edit_refused");
        const shot = at(edit.slot);
        // The beat deleted goes on the slot's blacklist, and the slot is an
        // anchor (PRD 3.1).
        stored.blacklist = new Map(stored.blacklist);
        stored.blacklist.set(edit.slot, new Set([...(stored.blacklist.get(edit.slot) ?? []), shot.beat]));
        const { beat, assetId, from, to, fitted } = next;
        Object.assign(shot, { beat, assetId, from, to, fitted, anchor: true });
        changed = [edit.slot];
        break;
      }
      case "set_in_point": {
        const shot = at(edit.slot);
        Object.assign(shot, { from: edit.from, to: edit.from + (shot.end - shot.start), anchor: true });
        changed = [edit.slot];
        break;
      }
      case "place": {
        const asset = stored.assets.find((a) => a.assetId === edit.assetId && a.analysis === "done");
        if (!asset) throw new FakeError(422, "edit_refused");
        const shot = at(edit.slot);
        // The video's middle in another shot is refused, as the server
        // refuses the beat a place takes (domain.VenusBeatInFilm); the
        // slot's own moves to the middle.
        const middle = (asset.duration ?? 0) / 2;
        const taken = (s: (typeof shots)[number]) => s.assetId === edit.assetId && s.from <= middle && middle <= s.to;
        if (shots.some((s) => s.slot !== edit.slot && taken(s))) {
          throw new FakeError(422, "edit_refused", "这段素材已经在成片里了");
        }
        // The beat taken out leads the slot's candidates, as with replace (PRD 3.1).
        const { beat, assetId, from, to, fitted } = shot;
        stored.replaced = new Map(stored.replaced);
        stored.replaced.set(edit.slot, [
          { beat, assetId, from, to, fitted, duration: to - from },
          ...(stored.replaced.get(edit.slot) ?? []).filter((c) => c.beat !== beat),
        ]);
        // From the middle of the video (PRD 3.1).
        const length = shot.end - shot.start;
        const start = Math.max(0, ((asset.duration ?? length) - length) / 2);
        Object.assign(shot, {
          beat: `${edit.assetId}/placed`,
          assetId: edit.assetId,
          sourceDuration: asset.duration ?? length,
          from: start,
          to: start + length,
          fitted: false,
          anchor: true,
        });
        changed = [edit.slot];
        break;
      }
      case "move_shot": {
        // The dragged card's shot takes the slot it is let go on, the shots
        // between moving up one; each keeps its content and length.
        const from = at(edit.slot);
        const to = at(edit.to);
        if (from.slot === to.slot) throw new FakeError(400, "validation_failed");
        const lo = Math.min(from.slot, to.slot);
        const hi = Math.max(from.slot, to.slot);
        const range = shots.filter((s) => s.slot >= lo && s.slot <= hi);
        // The shots in their new order; each one's candidates and blacklist
        // go with it, as the server's do (#963 review).
        const order = range.map(
          ({ slot, beat, assetId, sourceDuration, from, to, speed, anchor, fitted, start, end }) => ({
            slot,
            length: end - start,
            content: { beat, assetId, sourceDuration, from, to, speed, anchor, fitted },
          }),
        );
        const [moved] = order.splice(edit.slot - lo, 1);
        order.splice(edit.to - lo, 0, moved);
        const carry = <T>(kept: Map<number, T> | undefined): Map<number, T> | undefined => {
          if (!kept) return kept;
          const next = new Map(kept);
          for (const shot of range) next.delete(shot.slot);
          range.forEach((shot, k) => {
            const value = kept.get(order[k].slot);
            if (value !== undefined) next.set(shot.slot, value);
          });
          return next;
        };
        let cursor = range[0].start;
        range.forEach((shot, k) => {
          Object.assign(shot, order[k].content, { start: cursor, end: cursor + order[k].length });
          cursor = shot.end;
        });
        changed = range.map((s) => s.slot);
        stored.replaced = carry(stored.replaced);
        stored.blacklist = carry(stored.blacklist);
        break;
      }
      case "reorder_parts": {
        const swapped = swap(before.parts, shots, edit.from, edit.to);
        changed = swapped.changed;
        parts = swapped.parts;
        unfilled = swapped.unfilled;
        droppedAnchors = swapped.droppedAnchors;
        // The shots moved to other slots. The server moves their candidates and
        // blacklists with them; the fake keeps none across a swap.
        stored.replaced = undefined;
        stored.blacklist = undefined;
        break;
      }
    }
    // One step back is to before this edit; the step a last undo took back is gone.
    stored.undo = [...(stored.undo ?? []), { ...stepBefore, changed }].slice(-32);
    stored.redo = undefined;
    stored.timeline = {
      ...before,
      parts,
      revision: before.revision + 1,
      shots,
      canUndo: true,
      canRedo: false,
      changedSlots: changed,
    };
    if (unfilled.length > 0) stored.timeline.unfilledSlots = unfilled;
    else delete stored.timeline.unfilledSlots;
    if (droppedAnchors > 0) stored.timeline.droppedAnchors = droppedAnchors;
    else delete stored.timeline.droppedAnchors;
    if (stored.project.state === "exported") stored.project.state = "ready";
    this.touch(stored);
    return stored.timeline;
  }

  // stepOf is the project's timeline, candidates and blacklists as they are now.
  private stepOf(stored: Stored): Step {
    if (!stored.timeline) throw new FakeError(409, "project_state");
    return {
      timeline: stored.timeline,
      replaced: stored.replaced && new Map(stored.replaced),
      blacklist: stored.blacklist && new Map([...stored.blacklist].map(([slot, beats]) => [slot, new Set(beats)])),
    };
  }

  // goTo puts a step back as the project's, a new revision, and keeps where
  // it came from for the opposite move: undo keeps it to redo, redo to undo.
  private goTo(stored: Stored, baseRevision: number, step: Step, back: boolean): VideoCutTimeline {
    const now = this.timeline(stored.project.id);
    if (baseRevision !== now.revision) throw new FakeError(409, "timeline_conflict");
    const left = this.stepOf(stored);
    // An undo replays from what the edit changed; a redo from what it changes again.
    const changed = step.changed;
    const past = back ? "undo" : "redo",
      future = back ? "redo" : "undo";
    stored[past]?.pop();
    stored[future] = [...(stored[future] ?? []), { ...left, changed }].slice(-32);
    stored.timeline = {
      ...step.timeline,
      revision: now.revision + 1,
      canUndo: !!stored.undo?.length,
      canRedo: !!stored.redo?.length,
      changedSlots: changed,
    };
    // unfilledSlots tells of the swap just made: an undo answers none, even
    // back to a timeline a swap made.
    if (back) delete stored.timeline.unfilledSlots;
    delete stored.timeline.droppedAnchors;
    stored.replaced = step.replaced;
    stored.blacklist = step.blacklist;
    // Changed again after an export: 已完成, as an edit leaves it.
    if (stored.project.state === "exported") stored.project.state = "ready";
    this.touch(stored);
    return stored.timeline;
  }

  undo(id: string, baseRevision: number): VideoCutTimeline {
    const stored = this.writable(id);
    this.inState(stored, "ready", "exported");
    if (baseRevision !== this.timeline(id).revision) throw new FakeError(409, "timeline_conflict");
    const step = stored.undo?.at(-1);
    if (!step) throw new FakeError(409, "nothing_to_undo");
    return this.goTo(stored, baseRevision, step, true);
  }

  // redo puts back the step the last undo took back (M6-5); one step at a time.
  redo(id: string, baseRevision: number): VideoCutTimeline {
    const stored = this.writable(id);
    this.inState(stored, "ready", "exported");
    if (baseRevision !== this.timeline(id).revision) throw new FakeError(409, "timeline_conflict");
    const step = stored.redo?.at(-1);
    if (!step) throw new FakeError(409, "nothing_to_redo");
    return this.goTo(stored, baseRevision, step, false);
  }

  // reportEvents keeps the page's events (PRD 3.6); the same batch again keeps nothing more.
  reportEvents(id: string, requestKey: string, events: VideoCutEvent[]) {
    let stored: Pick<Stored, "events" | "eventBatches">;
    if (id.startsWith("import:")) {
      if (events.some(({ name }) => name !== "import.start" && name !== "import.done")) {
        throw new FakeError(400, "validation_failed");
      }
      const draft = this.importDrafts.get(id) ?? {};
      this.importDrafts.set(id, draft);
      stored = draft.projectId ? this.find(draft.projectId) : draft;
    } else {
      stored = this.find(id);
    }
    stored.eventBatches ??= new Set();
    if (stored.eventBatches.has(requestKey)) return;
    stored.eventBatches.add(requestKey);
    stored.events = [...(stored.events ?? []), ...events];
  }

  // eventsOf is what reportEvents kept, for the tests.
  eventsOf(id: string): VideoCutEvent[] {
    return this.find(id).events ?? [];
  }

  // search says whether searching the member's videos works now (M8-1);
  // setSearch turns it off, as when the vector search is down.
  search = true;

  setSearch(on: boolean) {
    this.search = on;
  }

  // ask sorts a sentence by the words the fake looks for (UNSUPPORTED,
  // GUIDES): 找 searches, 哪天 and 什么 ask about the shot, anything else is
  // not understood. 找 with 没有 in it finds nothing.
  ask(id: string, text: string, slot?: number, distinctAssets = false): VideoCutAssistantReply {
    const stored = this.find(id);
    const timeline = this.timeline(id);
    stored.replies ??= new Map();
    const reply = { id: `reply:${id}:${stored.replies.size + 1}` };
    stored.replies.set(reply.id, undefined);
    const target = slot ?? timeline.shots[0]?.slot ?? 1;
    if (distinctAssets) {
      if (!this.search) return { ...reply, kind: "search_unavailable" };
      const tag = tagNamed(text);
      const named = tag && !this.tagging ? this.candidates(id, target, true, tag).items : [];
      const items = named.length
        ? named
        : this.candidates(id, target, true).items.map((c) => ({ ...c, at: c.from + c.duration / 2 }));
      return !items.length || /没有/.test(text)
        ? { ...reply, kind: "none_found" }
        : { ...reply, kind: "results", group: { title: text, slot: target, ...(named.length && { tag }), items } };
    }
    for (const [words, category, effect] of UNSUPPORTED) {
      if (words.test(text)) return { ...reply, kind: "unsupported", category, ...(effect && { effect }) };
    }
    for (const [words, category] of GUIDES) {
      if (words.test(text)) return { ...reply, kind: "guide", category };
    }
    if (/找/.test(text)) {
      if (!this.search) return { ...reply, kind: "search_unavailable" };
      if (/没有/.test(text)) return { ...reply, kind: "none_found" };
      const title = text.replace(/^找(一段)?(有)?/, "").replace(/的$/, "") || text;
      const items = this.candidates(id, target).items.map((c) => ({ ...c, at: c.from + c.duration / 2 }));
      return { ...reply, kind: "results", group: { title, ...(slot !== undefined && { slot }), items } };
    }
    if (/哪天|什么|多长/.test(text)) {
      const shot = timeline.shots.find((s) => s.slot === target);
      if (!shot) throw new FakeError(404, "not_found");
      return {
        ...reply,
        kind: "answer",
        answer: {
          slot: shot.slot,
          takenAt: shot.takenAt ?? "2026-11-20T06:32:00Z",
          sourceDuration: shot.sourceDuration,
          width: 1920,
          height: 1080,
          description: "海边沙滩上的两个人",
        },
      };
    }
    return { ...reply, kind: "fallback" };
  }

  // leave is the page leaving an opening of the film page (决策 9): the
  // fake keeps no conversation, so only the project is looked for. left
  // lists the openings it was told of, for the tests.
  left: string[] = [];
  leave(id: string, conversation: string) {
    this.find(id);
    this.left.push(conversation);
  }

  // warm is the page reaching the member's model ahead for an opening; warmed
  // lists them, for the tests.
  warmed: string[] = [];
  warm(id: string, conversation: string) {
    this.find(id);
    this.warmed.push(conversation);
  }

  // rate keeps a reply's latest rating (M8-7); a reply it never gave is not_found.
  rate(id: string, messageId: string, rating: VideoCutAssistantRating) {
    const stored = this.find(id);
    if (!stored.replies?.has(messageId)) throw new FakeError(404, "not_found");
    stored.replies.set(messageId, rating.rating === "none" ? undefined : rating);
  }

  // ratingOf is what rate kept, for the tests.
  ratingOf(id: string, messageId: string): VideoCutAssistantRating | undefined {
    return this.find(id).replies?.get(messageId);
  }

  export(id: string, requestKey: string): VideoCutProject {
    // The sample's film is rendered in advance: nothing to render, queue or
    // lock; the page downloads it at once.
    if (id === SAMPLE_ID) return this.find(id).project;
    const stored = this.writable(id);
    const request = `export:${id}`;
    if (this.taken(requestKey, request)) return stored.project;
    this.inState(stored, "ready", "exported");
    // Exported and not changed since: its film is the timeline's already,
    // and is answered as it is, not rendered again (the user's decision of 12-11).
    // The key is kept, as the server keeps it: made again after an edit, it
    // repeats this answer and renders nothing (#1088 review).
    stored.requestKeys.set(requestKey, request);
    if (stored.project.state === "exported") return stored.project;
    stored.project.state = "exporting";
    stored.project.exportFailure = undefined;
    stored.project.exportProgress = this.exportingOther(stored) ? { percent: 0, queued: true } : { percent: 0 };
    this.touch(stored);
    return stored.project;
  }

  // failExport makes an export fail, as the server would: 已完成 again, with
  // its reason and how many failed in a row before it, without limit (M9-4).
  failExport(id: string, reason: VideoCutExportFailure["reason"]): VideoCutProject {
    const stored = this.find(id);
    this.inState(stored, "exporting");
    const retries = stored.exportFailures ?? 0;
    stored.exportFailures = retries + 1;
    stored.project.state = "ready";
    stored.project.exportProgress = undefined;
    stored.project.exportFailure = { reason, retries, at: this.now() };
    return stored.project;
  }

  // film says whether the project has an exported film to download.
  film(id: string) {
    if (this.find(id).project.film?.exportedAt === undefined) throw new FakeError(404, "not_found");
  }

  // remove deletes a project; the sample stays, out of the list.
  remove(id: string) {
    if (id === SAMPLE_ID) {
      this.sampleHidden = true;
      return;
    }
    this.writable(id);
    this.stored.delete(id);
  }
}

// swap swaps parts from's and to's shots (M6-3): each set is poured into the
// other's slots, which stay, and the part names go with the shots; the
// sections stay with the places. A slot more takes another part of an
// incoming shot's video and is unfilled (the server first tries their
// candidates, which the fake does not keep); a slot fewer drops shots from
// the end, anchors last.
function swap(
  parts: VideoCutPart[],
  shots: VideoCutShot[],
  from: number,
  to: number,
): { parts: VideoCutPart[]; changed: number[]; unfilled: number[]; droppedAnchors: number } {
  const a = parts.find((p) => p.index === from);
  const b = parts.find((p) => p.index === to);
  if (from === to || !a || !b) throw new FakeError(422, "edit_refused");
  const contentOf = (part: VideoCutPart) =>
    shots.filter((shot) => shot.part === part.index).map((shot) => ({ ...shot }));
  const [intoB, intoA] = [contentOf(a), contentOf(b)];
  const changed: number[] = [];
  const unfilled: number[] = [];
  let droppedAnchors = 0;
  const pour = (part: VideoCutPart, incoming: VideoCutShot[]) => {
    // Fewer slots: drop from the end, keeping anchors as long as can be.
    while (incoming.length > part.slots.length) {
      let drop = incoming.length - 1;
      while (drop > 0 && incoming[drop].anchor) drop--;
      if (incoming[drop].anchor) {
        drop = incoming.length - 1;
        droppedAnchors++;
      }
      incoming.splice(drop, 1);
    }
    part.slots.forEach((span, k) => {
      const shot = shots.find((s) => s.slot === span.slot);
      if (!shot) return;
      let source = incoming[k];
      if (!source) {
        const like = incoming[k % incoming.length];
        const length = span.end - span.start;
        const start = (like.to + length * k) % Math.max(length, SOURCE_SECONDS - length);
        source = { ...like, beat: `${like.assetId}/more-${span.slot}`, from: start, to: start + length, anchor: false };
        unfilled.push(span.slot);
      }
      if (shot.beat !== source.beat) changed.push(span.slot);
      const { beat, assetId, sourceDuration, anchor, fitted, takenAt } = source;
      // Cut to the slot as the server's into is (#963 review).
      const piece = fitInto(span, { sourceDuration, from: source.from, to: source.to, speed: source.speed });
      Object.assign(shot, {
        beat,
        assetId,
        sourceDuration,
        anchor,
        fitted,
        from: piece.from,
        to: piece.to,
        speed: piece.speed,
      });
      if (takenAt) shot.takenAt = takenAt;
      else delete shot.takenAt;
    });
  };
  pour(b, intoB);
  pour(a, intoA);
  const named = parts.map((part) => {
    // The planning's sentence on a part goes with its shots, as the server's
    // (#963 review); the name stays with the place.
    if (part.index === a.index) return { ...part, label: b.label, summary: b.summary };
    if (part.index === b.index) return { ...part, label: a.label, summary: a.summary };
    return part;
  });
  return {
    parts: named,
    changed: changed.sort((x, y) => x - y),
    unfilled: unfilled.sort((x, y) => x - y),
    droppedAnchors,
  };
}

function summaryOf({ project, timeline }: Stored): VideoCutProjectSummary {
  const { id, name, sample, state, createdAt, updatedAt, fileCount, filesRead, progress, failure, film } = project;
  // Cut-page imports are assets without a fileId. Like the server response,
  // project.files contains only imports from the start or prepare page.
  const first = draftCoverFile(project.files);
  const opening = timeline?.shots[0];
  const coverFileId = !opening && first?.hasThumbnail ? first.id : undefined;
  const coverAssetId = opening?.assetId ?? first?.assetId;
  const coverAt = opening?.from ?? (coverAssetId ? 0 : undefined);
  return {
    id,
    name,
    sample,
    state,
    createdAt,
    updatedAt,
    fileCount,
    filesRead,
    progress,
    failure,
    film,
    coverFileId,
    coverAssetId,
    coverAt,
  };
}
