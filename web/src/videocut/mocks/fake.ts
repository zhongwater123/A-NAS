// VenusFake is VideoCut as the contract describes it (api/paths/videocut.yaml),
// kept in memory, for the MSW stand-ins (handlers.ts) that answer the Web
// until VideoCut serves Venus (#694). It follows the project state machine of
// docs/specs/venus.md: a read of a project in a state that moves by itself
// (uploading, queued, generating, exporting) moves it one step, so a page that
// polls goes through them. 报到 is kept by the fake's own clock: elapse()
// moves it and sweeps as the server would every 30 seconds. Nothing here is
// a product rule to copy: films are made of made-up beats.
import type {
  VideoCutAssistantReply,
  VideoCutCandidate,
  VideoCutCandidates,
  VideoCutCatalog,
  VideoCutEdit,
  VideoCutFailure,
  VideoCutLocalFile,
  VideoCutPart,
  VideoCutProject,
  VideoCutProjectAsset,
  VideoCutProjectFile,
  VideoCutProjectList,
  VideoCutProjectSong,
  VideoCutProjectSummary,
  VideoCutShot,
  VideoCutSongStructure,
  VideoCutTimeline,
} from "../../api.generated";
import { formatDate } from "../../lib/time";

// FakeError is an answer other than success: its status and error code.
export class FakeError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 422 | 503,
    readonly code: string,
  ) {
    super(code);
  }
}

export const SAMPLE_ID = "sample";
const MAX_FILES = 200;
const MAX_STARS = 5;
// A member keeps this many projects at most, the sample aside.
const MAX_PROJECTS = 999;
const MAX_RETRIES = 3;
const CANDIDATES = 6;
// Two minutes without a 报到 (docs/specs/venus.md#网页报到).
const REPORT_MS = 2 * 60 * 1000;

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
    { id: "smart", label: "智能推荐" },
    { id: "people", label: "人物优先" },
    { id: "scenery", label: "风景优先" },
    { id: "chronological", label: "时间顺序" },
  ],
  defaults: { song: "builtin:summer", aspect: "16:9", style: "smart" },
};

// The film every song makes here: four parts of 2-second slots, 30 seconds.
const SECTIONS: [label: string, slots: number][] = [
  ["前奏", 2],
  ["主歌", 5],
  ["副歌", 6],
  ["尾奏", 2],
];
const SLOT_SECONDS = 2;

function partsOfSong(): VideoCutPart[] {
  const parts: VideoCutPart[] = [];
  let slot = 1;
  let at = 0;
  SECTIONS.forEach(([label, count], i) => {
    const start = at;
    const slots = Array.from({ length: count }, () => {
      const span = { slot: slot++, start: at, end: at + SLOT_SECONDS };
      at += SLOT_SECONDS;
      return span;
    });
    parts.push({ index: i + 1, label, start, end: at, slots });
  });
  return parts;
}

const filmSeconds = () => partsOfSong().at(-1)?.end ?? 0;

interface Stored {
  project: VideoCutProject;
  requestKeys: Map<string, string>;
  timeline?: VideoCutTimeline;
  undo?: VideoCutTimeline;
  assets: VideoCutProjectAsset[];
  // The beats replace took out of each slot, latest first: candidates again.
  replaced?: Map<number, VideoCutCandidate[]>;
  // replaced as it was before the last edit, for its undo.
  undoReplaced?: Map<number, VideoCutCandidate[]>;
  // Retries made since the project last failed, kept once the failure clears.
  retries?: number;
  // The fake's clock at the last 报到, or at a request that counts as one.
  reportedAt: number;
}

// CUSTOM is the style of 自定义, which the catalog does not list.
export const CUSTOM_STYLE = "custom";

const sameFile = (a: VideoCutLocalFile, b: VideoCutLocalFile) =>
  a.name === b.name && a.size === b.size && Date.parse(a.modifiedAt) === Date.parse(b.modifiedAt);

const isRead = (files: VideoCutProjectFile[]) => files.every((file) => file.read);

// The settings, but the song, are the snapshot's from uploading on; the song
// may still change while it is unusable, until the film is arranged.
function songChangeable(project: VideoCutProject): boolean {
  if (project.settings.song?.status !== "unusable") return false;
  switch (project.state) {
    case "uploading":
    case "queued":
      return true;
    case "generating":
      return project.progress.percent === 0;
    case "failed":
      return project.failure?.reason === "song_unusable";
    default:
      return false;
  }
}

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

export class VenusFake {
  private readonly stored = new Map<string, Stored>();
  private clock = Date.parse("2026-12-01T09:00:00Z");
  private ids = 0;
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
    return { source: "builtin", id: song.id, title: song.title, duration: song.duration, status: "ready" };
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
      film: { duration: filmSeconds() },
      coverAssetId: "sample-asset:1",
      coverAt: 0,
      settings: {
        song: this.builtinSong(catalog.defaults.song),
        aspect: "16:9",
        aspectMode: "auto",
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
      .map((s) => s.project)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const sample = this.stored.get(SAMPLE_ID)?.project;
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

  private inState(stored: Stored, ...states: VideoCutProject["state"][]) {
    if (!states.includes(stored.project.state)) throw new FakeError(409, "project_state");
  }

  project(id: string): VideoCutProject {
    const stored = this.find(id);
    if (this.options.advanceOnRead) this.advance(stored);
    return stored.project;
  }

  // step moves a project one step on, as time would.
  step(id: string): VideoCutProject {
    const stored = this.find(id);
    this.advance(stored);
    return stored.project;
  }

  // made creates a project from files and steps it until its film is made.
  made(requestKey: string, files: VideoCutLocalFile[]): VideoCutProject {
    const { project } = this.create(requestKey, files);
    // A key is one request's: generating takes its own.
    this.generate(project.id, `${requestKey}:generate`);
    for (let i = 0; i < 20 && project.state !== "ready"; i++) this.step(project.id);
    if (project.state !== "ready") throw new Error(`fake: ${project.id} stopped at ${project.state}`);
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
        // Arranging the film waits for its song, and fails without one.
        if (progress.percent === 0 && project.settings.song?.status === "unusable") {
          this.failSong(stored);
          break;
        }
        progress.percent = Math.min(100, progress.percent + 50);
        progress.remainingSeconds = progress.percent >= 100 ? undefined : 30;
        if (progress.percent >= 100) {
          stored.timeline = this.makeTimeline(stored);
          project.state = "ready";
          project.film = { duration: stored.timeline.duration };
          project.coverAssetId = stored.timeline.shots[0]?.assetId;
          project.coverAt = stored.timeline.shots[0]?.from ?? 0;
        }
        break;
      case "exporting":
        project.state = "exported";
        project.film = { duration: stored.timeline?.duration ?? 0, exportedAt: this.now(), size: 48_000_000 };
        break;
      default:
        return;
    }
  }

  private busy(stored: Stored): boolean {
    return [...this.stored.values()].some((s) => s !== stored && s.project.state === "generating");
  }

  // startMaking is where every selected file has arrived and been analysed:
  // the film is arranged now, or once the project generating ends; without a
  // song it can use, the project fails and leaves the place to others.
  private startMaking(stored: Stored) {
    const { project } = stored;
    const progress = project.progress;
    progress.uploaded = progress.files;
    progress.analysed = progress.files;
    // Nothing of the film is arranged yet, whatever an earlier try got to.
    progress.percent = 0;
    if (project.settings.song?.status === "unusable") {
      this.failSong(stored);
      return;
    }
    project.state = this.busy(stored) ? "queued" : "generating";
    progress.remainingSeconds = 60;
  }

  private failSong(stored: Stored) {
    stored.project.state = "failed";
    stored.project.failure = { step: "generate", reason: "song_unusable", retries: stored.retries ?? 0 };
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

  // sweep: two minutes without a 报到, an importing project is dropped, a
  // pending one loses the files not read yet, and an uploading one is
  // interrupted.
  sweep() {
    for (const [id, stored] of this.stored) {
      if (this.clock - stored.reportedAt < REPORT_MS) continue;
      const project = stored.project;
      switch (project.state) {
        case "importing":
          this.stored.delete(id);
          continue;
        case "pending": {
          const read = project.files.filter((file) => file.read);
          if (read.length === project.files.length) continue;
          project.files = read;
          project.fileCount = read.length;
          project.filesRead = read.length;
          this.followSelection(project);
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

  create(requestKey: string, files: VideoCutLocalFile[]): { project: VideoCutProject; created: boolean } {
    const request = createRequest(files);
    const made = this.taken(requestKey, request);
    if (made) return { project: made.project, created: false };
    const own = [...this.stored.values()].filter((stored) => !stored.project.sample).length;
    if (own >= MAX_PROJECTS) throw new FakeError(422, "too_many_projects");
    const at = this.now();
    const project: VideoCutProject = {
      id: this.nextId("project"),
      name: formatDate(at, { month: "long", day: "numeric" }),
      sample: false,
      state: "importing",
      createdAt: at,
      updatedAt: at,
      fileCount: 0,
      filesRead: 0,
      progress: { files: 0, uploaded: 0, analysed: 0, skipped: 0, percent: 0, slow: false },
      settings: {
        song: this.builtinSong(catalog.defaults.song),
        aspect: catalog.defaults.aspect,
        aspectMode: "auto",
        style: catalog.defaults.style,
        filmDuration: filmSeconds(),
      },
      files: [],
    };
    const stored: Stored = {
      project,
      requestKeys: new Map([[requestKey, request]]),
      assets: [],
      reportedAt: this.clock,
    };
    this.putFiles(stored, files);
    this.stored.set(project.id, stored);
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
        Object.assign(known, local, { read, readFailed });
        if (readFailed) Object.assign(known, { selected: false, starred: false });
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
        upload: "none",
        analysis: "none",
      });
    }
    project.files = next;
    project.fileCount = next.length;
    project.filesRead = next.filter((file) => file.read).length;
    if (project.state === "importing" && isRead(next)) project.state = "pending";
    this.followSelection(project);
  }

  // followSelection works out again what the selected files decide while
  // importing or pending: the aspect, while automatic, and the name.
  private followSelection(project: VideoCutProject) {
    this.autoAspect(project);
    this.rename(project);
  }

  // rename names the project by its selected files' days: 11-02至11-07·6天,
  // with the years once they differ, and a number after a name another of
  // the projects has. Without a day to go by it keeps its name. A stand-in
  // for the server's rule (docs/specs/venus-start-prepare.md, 名称): the
  // number's form is the fake's own.
  private rename(project: VideoCutProject) {
    // takenAt's own offset is the day the phone's album shows.
    const days = project.files
      .filter((file) => file.selected && file.takenAt)
      .map((file) => file.takenAt!.slice(0, 10))
      .sort();
    if (days.length === 0) return;
    const first = days[0];
    const last = days[days.length - 1];
    const span = Math.round((Date.parse(last) - Date.parse(first)) / 86_400_000) + 1;
    const day = (date: string) => (first.slice(0, 4) === last.slice(0, 4) ? date.slice(5) : date);
    const base = `${day(first)}${first === last ? "" : `至${day(last)}`}·${span}天`;
    const taken = new Set(
      [...this.stored.values()].filter((s) => s.project.id !== project.id).map((s) => s.project.name),
    );
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base}（${n}）`;
    project.name = name;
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

  // removeFile is 跳过; taking out the last file deletes the project, and
  // it answers undefined then.
  removeFile(id: string, fileId: string): VideoCutProject | undefined {
    const stored = this.writable(id);
    this.inState(stored, "importing", "pending");
    const files = stored.project.files.filter((file) => file.id !== fileId);
    if (files.length === stored.project.files.length) throw new FakeError(404, "not_found");
    if (files.length === 0) {
      this.stored.delete(id);
      return undefined;
    }
    stored.project.files = files;
    stored.project.fileCount = files.length;
    stored.project.filesRead = files.filter((file) => file.read).length;
    if (stored.project.state === "importing" && isRead(files)) stored.project.state = "pending";
    this.followSelection(stored.project);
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
      if (file.readFailed && (change.selected || change.starred)) throw new FakeError(400, "validation_failed");
      if (change.starred && change.selected === false) throw new FakeError(400, "validation_failed");
      if (change.selected !== undefined) file.selected = change.selected;
      if (change.starred !== undefined) file.starred = change.starred;
      // A star is within 勾选: starring selects, leaving out unstars.
      if (change.starred) file.selected = true;
      if (change.selected === false) file.starred = false;
    }
    if (next.filter((file) => file.starred).length > MAX_STARS) throw new FakeError(422, "too_many_stars");
    stored.project.files = next;
    this.followSelection(stored.project);
    this.touch(stored);
    return stored.project;
  }

  settings(
    id: string,
    change: {
      aspect?: string;
      aspectMode?: "auto" | "manual";
      style?: string;
      styleText?: string;
      builtinSong?: string;
    },
  ): VideoCutProject {
    const stored = this.writable(id);
    const project = stored.project;
    if (songChangeable(project)) {
      // Only the snapshot's song, while it is unusable.
      const { builtinSong, ...rest } = change;
      if (builtinSong === undefined || Object.keys(rest).length > 0) throw new FakeError(409, "project_state");
      project.settings.song = this.builtinSong(builtinSong);
      this.touch(stored);
      return project;
    }
    this.inState(stored, "importing", "pending");
    // Every change is checked before any is made: a refused request changes nothing.
    if (change.aspect !== undefined && !catalog.aspects.some((a) => a.id === change.aspect)) {
      throw new FakeError(400, "validation_failed");
    }
    // Choosing an aspect is manual: with auto too, the request says both.
    if (change.aspect !== undefined && change.aspectMode === "auto") throw new FakeError(400, "validation_failed");
    if (
      change.style !== undefined &&
      change.style !== CUSTOM_STYLE &&
      !catalog.styles.some((s) => s.id === change.style)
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
    this.autoAspect(project);
    if (change.style !== undefined) settings.style = change.style;
    if (change.styleText !== undefined) settings.styleText = change.styleText;
    if (song) settings.song = song;
    this.touch(stored);
    return project;
  }

  // chooseSong is an imported song: before generating, or for the snapshot
  // while its song is unusable.
  chooseSong(id: string, song: Omit<VideoCutProjectSong, "status">): VideoCutProject {
    const stored = this.writable(id);
    if (!songChangeable(stored.project)) this.inState(stored, "importing", "pending");
    stored.project.settings.song = { ...song, status: "ready" };
    this.touch(stored);
    return stored.project;
  }

  // songUnusable is what the song's analysis finds in the background: no
  // beats in it. Only the song is marked; the project goes on.
  songUnusable(id: string): VideoCutProject {
    const { project } = this.find(id);
    if (!project.settings.song) throw new FakeError(404, "not_found");
    project.settings.song.status = "unusable";
    return project;
  }

  songStructure(id: string): VideoCutSongStructure {
    const song = this.find(id).project.settings.song;
    if (!song || song.status !== "ready") throw new FakeError(409, "song_not_ready");
    return { song, from: 0, to: filmSeconds(), parts: partsOfSong() };
  }

  heartbeat(id: string) {
    this.report(this.find(id));
  }

  generate(id: string, requestKey: string): VideoCutProject {
    const stored = this.writable(id);
    const request = `generate:${id}`;
    if (this.taken(requestKey, request)) return stored.project;
    this.inState(stored, "pending");
    // Files added while pending: generating waits until they are read.
    if (!isRead(stored.project.files)) throw new FakeError(409, "files_unread");
    const chosen = stored.project.files.filter((file) => file.selected).length;
    if (chosen === 0) throw new FakeError(422, "nothing_selected");
    if (stored.project.settings.song?.status === "unusable") throw new FakeError(422, "song_unusable");
    stored.requestKeys.set(requestKey, request);
    stored.project.state = "uploading";
    stored.project.progress = { files: chosen, uploaded: 0, analysed: 0, skipped: 0, percent: 0, slow: false };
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
  resume(id: string): VideoCutProject {
    const stored = this.writable(id);
    this.inState(stored, "upload_interrupted");
    if (stored.project.files.every((file) => !file.selected || file.upload === "done")) this.startMaking(stored);
    else stored.project.state = "uploading";
    this.report(stored);
    this.touch(stored);
    return stored.project;
  }

  // fail makes a project fail at a step, as the server would.
  fail(id: string, step: VideoCutFailure["step"], reason: VideoCutFailure["reason"]): VideoCutProject {
    const stored = this.find(id);
    stored.project.state = "failed";
    stored.project.failure = { step, reason, retries: stored.retries ?? 0 };
    return stored.project;
  }

  retry(id: string): VideoCutProject {
    const stored = this.writable(id);
    this.inState(stored, "failed");
    const failure = stored.project.failure;
    if (failure?.reason === "song_unusable") {
      // With another song, the film is arranged: nothing is uploaded or
      // analysed again, and it is not counted as a retry.
      if (stored.project.settings.song?.status === "unusable") throw new FakeError(422, "song_unusable");
      stored.project.failure = undefined;
      this.startMaking(stored);
      this.touch(stored);
      return stored.project;
    }
    if (!failure || failure.retries >= MAX_RETRIES) throw new FakeError(409, "too_many_retries");
    stored.retries = failure.retries + 1;
    // Back to the step that failed; generating starts over and waits its
    // turn like any other, and fails again on a song found unusable since.
    stored.project.failure = undefined;
    if (failure.step === "upload") stored.project.state = "uploading";
    else this.startMaking(stored);
    // Back to uploading, it is a 报到 too: the last was before it failed.
    this.report(stored);
    this.touch(stored);
    return stored.project;
  }

  // --- Videos

  assetsOf(id: string): VideoCutProjectAsset[] {
    const stored = this.find(id);
    // An added video's analysis ends by the next look.
    const listed = stored.assets.map((asset) => ({ ...asset }));
    for (const asset of stored.assets) if (asset.analysis === "running") asset.analysis = "done";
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
    const asset: VideoCutProjectAsset = {
      assetId,
      analysis,
      addedAt: this.now(),
      duration: 12,
      width: 1920,
      height: 1080,
    };
    if (fileId) asset.fileId = fileId;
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

  // songAudio says whether the project has a song to play.
  songAudio(id: string) {
    if (!this.find(id).project.settings.song) throw new FakeError(404, "not_found");
  }

  // --- The film page

  private makeTimeline(stored: Stored): VideoCutTimeline {
    const assets = stored.project.files.flatMap((file) => (file.selected && file.assetId ? [file.assetId] : []));
    const pool = assets.length > 0 ? assets : ["asset:none"];
    const parts = partsOfSong();
    const shots: VideoCutShot[] = parts.flatMap((part) =>
      part.slots.map((span) => {
        const assetId = pool[(span.slot - 1) % pool.length];
        return {
          slot: span.slot,
          part: part.index,
          start: span.start,
          end: span.end,
          musicBeats: part.label === "副歌" ? 1 : 2,
          beat: `${assetId}/${span.slot}`,
          assetId,
          from: 0,
          to: SLOT_SECONDS,
          speed: 1,
          anchor: false,
          fitted: false,
        };
      }),
    );
    return { revision: 1, duration: filmSeconds(), parts, shots, canUndo: false };
  }

  timeline(id: string): VideoCutTimeline {
    const stored = this.find(id);
    if (!stored.timeline || !["ready", "exporting", "exported"].includes(stored.project.state)) {
      throw new FakeError(409, "project_state");
    }
    return stored.timeline;
  }

  candidates(id: string, slot: number): VideoCutCandidates {
    const timeline = this.timeline(id);
    const shot = timeline.shots.find((s) => s.slot === slot);
    if (!shot) throw new FakeError(404, "not_found");
    const used = new Set(timeline.shots.map((s) => s.beat));
    // The beats taken out, latest first, then new ones: six at most, as the contract says.
    const items: VideoCutCandidate[] = (this.find(id).replaced?.get(slot) ?? [])
      .filter((c) => !used.has(c.beat))
      .slice(0, CANDIDATES);
    for (let k = 1; items.length < CANDIDATES && k <= CANDIDATES * 2; k++) {
      const beat = `${shot.assetId}/${slot}-${k}`;
      if (used.has(beat) || items.some((c) => c.beat === beat)) continue;
      items.push({ beat, assetId: shot.assetId, from: k, to: k + SLOT_SECONDS, duration: SLOT_SECONDS, fitted: false });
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
    const replacedBefore = new Map(stored.replaced);
    let changed: number[];
    switch (edit.kind) {
      case "replace": {
        const shot = at(edit.slot);
        // The candidate's piece, as 取段规则 picked it; a search result's from its start.
        const picked = this.candidates(id, edit.slot).items.find((c) => c.beat === edit.beat);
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
          from: picked?.from ?? 0,
          to: picked?.to ?? SLOT_SECONDS,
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
        const { beat, assetId, from, to, fitted } = next;
        Object.assign(at(edit.slot), { beat, assetId, from, to, fitted });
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
        if (!stored.assets.some((a) => a.assetId === edit.assetId && a.analysis === "done")) {
          throw new FakeError(422, "edit_refused");
        }
        Object.assign(at(edit.slot), {
          beat: `${edit.assetId}/placed`,
          assetId: edit.assetId,
          from: 0,
          to: SLOT_SECONDS,
          anchor: true,
        });
        changed = [edit.slot];
        break;
      }
      case "reorder_parts":
        changed = reorder(before.parts, shots, edit.from, edit.to);
        // The shots moved to other slots: what each slot gave up is no longer its own.
        stored.replaced = undefined;
        break;
    }
    stored.undo = before;
    stored.undoReplaced = replacedBefore;
    stored.timeline = { ...before, revision: before.revision + 1, shots, canUndo: true, changedSlots: changed };
    if (stored.project.state === "exported") stored.project.state = "ready";
    this.touch(stored);
    return stored.timeline;
  }

  undo(id: string, baseRevision: number): VideoCutTimeline {
    const stored = this.writable(id);
    this.inState(stored, "ready", "exported");
    const now = this.timeline(id);
    if (baseRevision !== now.revision) throw new FakeError(409, "timeline_conflict");
    if (!stored.undo) throw new FakeError(409, "nothing_to_undo");
    const changed = now.changedSlots;
    stored.timeline = { ...stored.undo, revision: now.revision + 1, canUndo: false, changedSlots: changed };
    stored.undo = undefined;
    stored.replaced = stored.undoReplaced;
    stored.undoReplaced = undefined;
    // Changed again after an export: 已完成, as an edit leaves it.
    if (stored.project.state === "exported") stored.project.state = "ready";
    this.touch(stored);
    return stored.timeline;
  }

  ask(id: string, text: string, slot?: number): VideoCutAssistantReply {
    const timeline = this.timeline(id);
    const target = slot ?? timeline.shots[0]?.slot ?? 1;
    const items = this.candidates(id, target).items;
    return {
      text: `找到 ${items.length} 段和“${text}”相近的画面`,
      groups: [{ title: text, slot: target, items }],
    };
  }

  export(id: string, requestKey: string): VideoCutProject {
    const stored = this.writable(id);
    const request = `export:${id}`;
    if (this.taken(requestKey, request)) return stored.project;
    this.inState(stored, "ready", "exported");
    stored.requestKeys.set(requestKey, request);
    stored.project.state = "exporting";
    stored.project.exportFailure = undefined;
    this.touch(stored);
    return stored.project;
  }

  // film says whether the project has an exported film to download.
  film(id: string) {
    if (this.find(id).project.film?.exportedAt === undefined) throw new FakeError(404, "not_found");
  }

  remove(id: string) {
    this.writable(id);
    this.stored.delete(id);
  }
}

// reorder moves part from's shots to part to's place; the slots stay, and
// the shots of the parts between move along. Each part takes as many shots
// as it has slots: ones short are made up, ones over are dropped.
function reorder(parts: VideoCutPart[], shots: VideoCutShot[], from: number, to: number): number[] {
  if (from === to || !parts.some((p) => p.index === from) || !parts.some((p) => p.index === to)) {
    throw new FakeError(422, "edit_refused");
  }
  const contents = parts.map((part) => shots.filter((shot) => shot.part === part.index).map((shot) => ({ ...shot })));
  const [moved] = contents.splice(from - 1, 1);
  contents.splice(to - 1, 0, moved);
  const changed: number[] = [];
  parts.forEach((part, i) => {
    const content = contents[i];
    part.slots.forEach((span, k) => {
      const shot = shots.find((s) => s.slot === span.slot);
      const source = content[k] ?? content[content.length - 1];
      if (!shot || !source) return;
      if (shot.beat !== source.beat) changed.push(span.slot);
      Object.assign(shot, {
        beat: source.beat,
        assetId: source.assetId,
        from: source.from,
        to: source.to,
        anchor: source.anchor,
      });
    });
  });
  return changed;
}

function summaryOf(project: VideoCutProject): VideoCutProjectSummary {
  const { id, name, sample, state, createdAt, updatedAt, fileCount, filesRead, progress, failure, film } = project;
  const { coverAssetId, coverAt } = project;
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
    coverAssetId,
    coverAt,
  };
}
