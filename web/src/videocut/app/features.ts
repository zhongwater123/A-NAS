// The capabilities feature components get, each over the VideoCut API. The
// signatures are the skeleton's (#695); what is marked for a feature is
// filled in by that feature's issue without changing how pages call it.

import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useSyncExternalStore } from "react";

import { APIError } from "../../api/client";
import { requestKey } from "../../api/requestKey";
import { transferStore } from "../../transfers/store";
import {
  type AssistantRating,
  ask,
  exportFilm,
  generate,
  getCatalog,
  getSongStructure,
  getTimeline,
  importSong,
  isPastImport,
  isUploadBusy,
  leaveConversation,
  listCandidates,
  listImported,
  type Project,
  prepareFailed,
  type ResumeFiles,
  rateReply,
  resumeUpload,
  retry,
  type SettingsChange,
  updateSelection,
  updateSettings,
  warmConversation,
} from "../api/client";
import { heldUpload, photoAlbum, type UploadHold } from "./album";
import { failureOf, useAnnounce } from "./announce";
import { awaitingReply, type ChatEntry, noHistory, useCut, useCutStore, useLocked } from "./cutStore";
import {
  type LocalImport,
  localImport,
  missingFiles,
  noneHere,
  ResumeSelectionChanged,
  useEntryOf,
} from "./localImport";
import { downloadFilm } from "./media";
import { useNav } from "./nav";
import { usePageLeave } from "./resources";
import { useShown } from "./shown";
import { exportedKey, workTold } from "./told";
import { exportEnded, exportStarted, trackSearch, trackShot } from "./track";
import { setUploadLabel, type UploadFailure, venusUpload } from "./venusUpload";
import { keys, type SelectionChange, selected, selectionKey, useSetWork } from "./works";

// The desktop's Venus upload goes to the member's photo library (#780).
venusUpload.setAlbum(photoAlbum);

/**
 * The name Venus's uploads have in the transfer center, in the View's words:
 * the window gives it as it mounts, before any upload, which only a window
 * starts (docs/specs/videocut-web-layers.md, D1).
 */
export function useUploadLabel(label: string) {
  useEffect(() => setUploadLabel(label), [label]);
}

/** The songs, aspects and styles a film can take (M4). */
export const useCatalog = () =>
  useQuery({ queryKey: keys.catalog, queryFn: ({ signal }) => getCatalog(signal), staleTime: Infinity });

/** The film as it is, once made. */
export const useTimeline = (workId: string, enabled = true) =>
  useQuery({ queryKey: keys.timeline(workId), queryFn: ({ signal }) => getTimeline(workId, signal), enabled });

/** The parts and slots the song makes, before the timeline is (the tracks of 生成中). */
export const useSongStructure = (workId: string, enabled = true) =>
  useQuery({
    queryKey: keys.song(workId),
    queryFn: ({ signal }) => getSongStructure(workId, signal),
    retry: false,
    enabled,
  });

/** A slot's candidates, at most six (M7-1). */
export const useCandidates = (workId: string, slot: number | null) =>
  useQuery({
    queryKey: keys.candidates(workId, slot ?? 0),
    queryFn: ({ signal }) => listCandidates(workId, slot ?? 0, signal),
    enabled: slot !== null,
  });

/**
 * 添加素材 · 已导入素材 (M7-4): the project's uploaded and analysed videos,
 * each with whether its preview proxy is made. Read again every poll
 * milliseconds, if given: the player asks while the shot showing, or the
 * next, waits for its proxy (docs/architecture/venus-preview-proxy.md,
 * decision 7).
 */
export const useImported = (workId: string, poll: number | false = false) =>
  useQuery({
    queryKey: keys.imported(workId),
    queryFn: ({ signal }) => listImported(workId, signal),
    refetchInterval: poll,
  });

// useWorkMutation is an operation that answers with the project: the
// answer goes into the cache, so the shell moves on without the next read.
// scope, when given, runs the mutations that share it one after another.
function useWorkMutation<T = void>(call: (input: T) => Promise<Project>, scope?: { id: string }) {
  const setWork = useSetWork();
  return useMutation({ mutationFn: call, onSuccess: setWork, scope });
}

// A project's settings go in two queues, and 开始生成 waits for both, so a
// change still on its way, as words saved as the field is left, is kept
// before the settings become the snapshot. The song has its own: a song
// imported takes its time to upload, and a song of the catalog chosen
// after it must still land last, while the aspect and style need not wait
// for either.
const settingsScope = (workId: string) => ({ id: `settings:${workId}` });
const songScope = (workId: string) => ({ id: `song:${workId}` });

// preparationSettled waits for a pending song upload or selection edit
// before the server snapshots the inputs. Settings share the start's scope.
function preparationSettled(client: QueryClient, workId: string) {
  const cache = client.getMutationCache();
  const scopes = [songScope(workId).id, selectionKey(workId).join("/")];
  const busy = () =>
    cache.getAll().some((m) => m.state.status === "pending" && scopes.some((id) => id === m.options.scope?.id));
  if (!busy()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const unsubscribe = cache.subscribe(() => {
      if (busy()) return;
      unsubscribe();
      resolve();
    });
  });
}

/**
 * say runs a request the page fires and forgets: a refusal is said here (the
 * announcement failed, in api/errorMessages.ts's words), never thrown at the
 * page, which hears undefined for it. The same function while the page is.
 */
function useSay() {
  const announce = useAnnounce();
  return useCallback(
    <T>(run: Promise<T>): Promise<T | undefined> =>
      run.catch((error: unknown) => {
        announce({ kind: "failed", failure: failureOf(error) });
        return undefined;
      }),
    [announce],
  );
}

/**
 * 勾选 and 星标 (M3-3), saved as they change. The page shows a change at
 * once, and keeps showing it while it is saved (works.ts adds the changes
 * not answered yet to whatever the server answers), so a second click
 * reads the first. The changes go one after another, as they were made;
 * only the answer to the last goes into the cache, and a refusal reads the
 * project again for what the server has.
 */
export function useSelection(workId: string) {
  const say = useSay();
  const client = useQueryClient();
  const setWork = useSetWork();
  const mutationKey = selectionKey(workId);
  const work = { queryKey: keys.work(workId), exact: true };
  const mutation = useMutation({
    mutationKey,
    scope: { id: mutationKey.join("/") },
    mutationFn: (files: SelectionChange[]) => updateSelection(workId, files),
    onMutate: async (files) => {
      // A read in flight would put back what was there before the change.
      await client.cancelQueries(work);
      client.setQueryData<Project>(keys.work(workId), (now) => now && selected(now, files));
    },
    // The change answered is still counted while its answer is handled.
    onSuccess: async (answer) => {
      if (client.isMutating({ mutationKey }) > 1) return;
      // A read sent before the server took the change would put it back.
      await client.cancelQueries(work);
      setWork(answer);
    },
    // Not waited for: the refused change counts as pending until this
    // returns, and the read would put it back (works.ts).
    onError: () => {
      void client.invalidateQueries(work);
    },
  });
  return {
    select: (fileId: string, selected: boolean) => mutation.mutateAsync([{ fileId, selected }]),
    star: (fileId: string, starred: boolean) => mutation.mutateAsync([{ fileId, starred }]),
    // Several at once, all or none: a whole day, or a star that selects too.
    // A refusal, as a sixth star, is said here, never thrown at the page; it
    // answers the project as saved, or nothing where the server did not take
    // the change.
    change: (files: SelectionChange[]) => say(mutation.mutateAsync(files)),
    saving: mutation.isPending,
  };
}

/**
 * The song, aspect and style (M4), saved as they change: set answers
 * whether the server took it, and says a refusal here. importSong sends a
 * song file of the browser as the project's song.
 */
export function useSettings(workId: string) {
  const say = useSay();
  const mutation = useWorkMutation((change: SettingsChange) => updateSettings(workId, change), settingsScope(workId));
  const chosen = useWorkMutation((change: SettingsChange) => updateSettings(workId, change), songScope(workId));
  const imported = useWorkMutation((file: File) => importSong(workId, file), songScope(workId));
  const { mutateAsync: change } = mutation;
  const { mutateAsync: choose } = chosen;
  const { mutateAsync: send } = imported;
  // Whether the server took it. The same functions while the page is: an
  // effect may name them.
  const said = useCallback((run: Promise<unknown>) => say(run.then(() => true)).then(Boolean), [say]);
  // A song of the catalog queues with the songs imported.
  const set = useCallback(
    (to: SettingsChange) => said(to.builtinSong === undefined ? change(to) : choose(to)),
    [said, change, choose],
  );
  const importOne = useCallback((file: File) => said(send(file)), [said, send]);
  return { set, importSong: importOne, saving: mutation.isPending || chosen.isPending || imported.isPending };
}

/** 开始生成 (M4-5) and retrying a failed project (M5-3). */
export function useGenerate(workId: string) {
  const say = useSay();
  // Once generating was asked for, the desktop's Venus upload takes the
  // selected files to the photo library (#780).
  const client = useQueryClient();
  const start = useWorkMutation(
    () =>
      observeUploadSlot(
        client,
        workId,
        preparationSettled(client, workId)
          .then(() => repeatUploadAdmission((key) => generate(workId, key)))
          .then(uploadAfter),
      ),
    settingsScope(workId),
  );
  // A failure in the upload step is retried by uploading again (失败 · 上传).
  const again = useWorkMutation(() => retry(workId).then(uploadAfter));
  const prepare = useWorkMutation(() => prepareFailed(workId));
  // The page fires these and forgets them.
  return {
    start: () => say(start.mutateAsync()).then(() => undefined),
    retry: () => say(again.mutateAsync()).then(() => undefined),
    prepare: () => say(prepare.mutateAsync()).then(() => undefined),
    starting: start.isPending || again.isPending || prepare.isPending,
  };
}

// uploadAfter starts the desktop's Venus upload of a project that is
// uploading, and answers it.
function uploadAfter(project: Project) {
  if (project.state === "uploading") venusUpload.start(project);
  return project;
}

// An upload may have taken the slot after the last read. Keep the button
// blocked immediately on the refusal; the next project poll reopens it.
function observeUploadSlot(client: QueryClient, workId: string, request: Promise<Project>): Promise<Project> {
  return request.catch((error: unknown) => {
    if (isUploadBusy(error)) {
      client.setQueryData<Project>(keys.work(workId), (work) =>
        work && (work.state === "pending" || work.state === "upload_interrupted")
          ? { ...work, uploadBlocked: true }
          : work,
      );
    }
    throw error;
  });
}

/**
 * Whether this tab uploads a project's files and goes on by itself
 * (venusUpload.ts): not stopped on a failure the member must mend. Its
 * interruption then stays on the film page, unsaid (lib/pages.ts).
 */
export function useUploadingHere(workId: string) {
  return useSyncExternalStore(venusUpload.subscribe, () => {
    const here = venusUpload.getSnapshot()[workId];
    return Boolean(here && !here.stopped && !here.stalled);
  });
}

// Both stores a stalled upload is read from.
const subscribeUploads = (listener: () => void) => {
  const fromVenus = venusUpload.subscribe(listener);
  const fromQueue = transferStore.subscribe(listener);
  return () => {
    fromVenus();
    fromQueue();
  };
};

/** Why an upload does not move: what holds it, or the failure it keeps trying again after. */
export type UploadStall = { held: UploadHold } | { failure: UploadFailure };

// The last stall read, kept so that useSyncExternalStore sees the same
// object while it has not changed.
let lastStall: UploadStall | undefined;
const sameStall = (stall: UploadStall | undefined) => {
  if (
    stall &&
    lastStall &&
    ("held" in stall
      ? "held" in lastStall && lastStall.held === stall.held
      : "failure" in lastStall && lastStall.failure === stall.failure)
  ) {
    return lastStall;
  }
  lastStall = stall;
  return stall;
};

/**
 * Why this tab's upload of a project does not move: the transfer queue holds
 * it (a full or missing volume, no network, an ended session), the member
 * paused it, or the library or project keeps failing and it tries again.
 * Undefined while it moves, or once it stopped on a failure the member mends
 * from the prepare page (#719 review). It goes on reporting meanwhile: the
 * server leaves it uploading. The View says it (UploadStallBanner.tsx).
 */
export function useUploadStall(workId: string): UploadStall | undefined {
  return useSyncExternalStore(subscribeUploads, () => {
    const state = venusUpload.getSnapshot()[workId];
    if (!state || state.stopped) return undefined;
    const held = heldUpload(venusUpload.left(workId), workId);
    if (held) return sameStall({ held });
    return state.failure ? sameStall({ failure: state.failure }) : undefined;
  });
}

async function repeatUploadAdmission(admit: (key: string) => Promise<Project>) {
  venusUpload.watchAdmission();
  const key = requestKey();
  let delay = 500;
  let awaitingOutcome = false;
  for (;;) {
    try {
      return await admit(key);
    } catch (error) {
      // The selection may already be committed. Keep its file handles and
      // repeat the same request until the server can establish the outcome.
      const uncertain =
        error instanceof APIError &&
        (!["assistant_unavailable", "videocut_unavailable"].includes(error.code) || awaitingOutcome) &&
        (error.status === 0 || error.status === 408 || error.status >= 500);
      if (!uncertain) throw error;
      awaitingOutcome = true;
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 5000);
    }
  }
}

/**
 * The upload of the selected files, as the desktop's Venus upload has it
 * in this tab (venusUpload.ts): state is undefined where this tab uploads
 * nothing for the project. resume goes on after an interruption (继续上传,
 * 重新选择文件继续), and the upload with it, with the files this tab has.
 */
export function useUpload(work: Project) {
  const announce = useAnnounce();
  const uploads = useSyncExternalStore(venusUpload.subscribe, venusUpload.getSnapshot);
  const client = useQueryClient();
  const setWork = useSetWork();
  const resume = useMutation({
    mutationFn: ({ chosen, confirmedMissing }: { chosen: File[]; confirmedMissing: readonly string[] }) =>
      venusUpload.withManualResume(work.id, () =>
        localImport.resumeWithFiles(work, chosen, confirmedMissing, (files: ResumeFiles) =>
          observeUploadSlot(
            client,
            work.id,
            repeatUploadAdmission((key) => resumeUpload(work.id, key, undefined, files)),
          ),
        ),
      ),
    onError(error) {
      if (error instanceof ResumeSelectionChanged) return announce({ kind: "resumeSelectionChanged" });
      const failure = failureOf(error);
      announce(failure.code === "nothing_selected" ? { kind: "resumeNeedsOriginal" } : { kind: "failed", failure });
    },
    onSuccess({ project, added, failed, skipped }) {
      if (added.format || added.tooLarge || added.overLimit || failed || skipped) {
        announce({
          kind: "filesSkipped",
          format: added.format,
          tooLarge: added.tooLarge,
          overLimit: added.overLimit,
          unreadable: failed,
          skipped,
        });
      }
      setWork(uploadAfter(project));
    },
  });
  return {
    state: uploads[work.id],
    resumeMissing: (chosen: File[]) => localImport.resumeMissing(work, chosen),
    resume: (chosen: File[], confirmedMissing: readonly string[] = []) => resume.mutate({ chosen, confirmedMissing }),
    resuming: resume.isPending,
  };
}

/** The files of the start page's list and of projects, as they are read in this tab (localImport.ts). */
export function useLocalFiles(store: LocalImport = localImport) {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

/**
 * What the server answers this tab's reading of files goes to this
 * window's cache while it is open. The window mounts it once.
 */
export function useLocalAnswers(store: LocalImport = localImport) {
  const setWork = useSetWork();
  useEffect(() => store.onProject(setWork), [store, setWork]);
}

/**
 * The files dropped on the start page (M2), read in the browser 4 at a time
 * (localImport.ts, 桌面级): files are the list's, add takes more (导入,
 * 继续选择) and says what it left, create is 下一步. Once the project is
 * made, the list's files are its own, and 继续选择 adds to it.
 */
export function useLocalImport() {
  const { creating, entries, panel, panelVersion } = useLocalFiles();
  const announce = useAnnounce();
  const setWork = useSetWork();
  const client = useQueryClient();
  const afterSkip = useAfterSkip();
  const listed = entries.filter((entry) => entry.projectId === panel);
  // A picker, directory scan or 下一步 can finish after its list was closed.
  const isCurrent = () => localImport.getSnapshot().panelVersion === panelVersion;
  return {
    entries: listed,
    project: panel,
    add: async (more: File[]) => {
      if (!isCurrent()) return;
      // 下一步 may have bound this list to a project during the scan.
      const projectId = localImport.getSnapshot().panel;
      // The project's count as last read: another tab may have added to it.
      return localImport.addToPanel(
        more,
        projectId ? client.getQueryData<Project>(keys.work(projectId))?.fileCount : undefined,
      );
    },
    create: () => localImport.create().then((work) => (setWork(work), work)),
    creating,
    isCurrent,
    isActive: (workId: string) => isCurrent() && localImport.getSnapshot().panel === workId,
    retry: (key: string) => localImport.retry(key, panel),
    // ×: off the list before 下一步, out of the project's list after (by
    // its fileId; without one there is nothing to take out yet). A refusal
    // is said here, never thrown at the page: once the project is generated
    // nothing comes off it, and it is read again so the panel lets it go.
    // Skipping the last file deleted the project (useAfterSkip).
    remove: async (key: string, fileId?: string) => {
      if (!panel) return localImport.forget(key);
      if (!fileId) return;
      try {
        afterSkip(panel, await localImport.skip(panel, fileId, key));
      } catch (error) {
        const pastImport = isPastImport(error);
        if (isCurrent()) announce({ kind: "removeFailed", tooLate: pastImport });
        if (!pastImport) return;
        await client.invalidateQueries({ queryKey: keys.work(panel) });
      }
    },
  };
}

/** Generated, a project is no longer the start page's list: the panel is empty again. */
export const leavePanel = (workId: string) => localImport.leavePanel(workId);

/**
 * What 跳过 answered goes to the window's cache. Skipping the last file
 * deleted the project: if it is still open, the window returns to Start.
 */
function useAfterSkip() {
  const setWork = useSetWork();
  const client = useQueryClient();
  const { backFromWork } = useNav();
  return useCallback(
    (workId: string, work: Project | undefined) => {
      if (work) return void setWork(work);
      backFromWork(workId);
      void client.invalidateQueries({ queryKey: keys.works });
    },
    [setWork, client, backFromWork],
  );
}

/**
 * Whether this tab has none of the files a project would upload (noneHere
 * in localImport.ts), for a page that needs only that: it is drawn again
 * when the answer changes, not as each file is read.
 */
export function useNoneHere(work: Project, store: LocalImport = localImport) {
  return useSyncExternalStore(store.subscribe, () => noneHere(work, store.getSnapshot().entries));
}

/**
 * A project's files as this tab has them (M3): each file's local entry
 * (its first frame, its reading), the files not found here after a reload,
 * and 添加素材, 重试, 跳过 and 重新选择文件.
 */
export function useProjectFiles(work: Project) {
  const { entries, minutesLeft } = useLocalFiles();
  const afterSkip = useAfterSkip();
  const said = useSay();
  const entryOf = useEntryOf(entries, work.id);
  return {
    // This tab has none of the files to upload, as after a reload: they are
    // wanted again (重新选择文件继续).
    noneHere: noneHere(work, entries),
    minutesLeft: minutesLeft[work.id],
    entryOf,
    missing: missingFiles(work, entries),
    add: (files: File[]) => said(localImport.addToProject(work.id, files, work.fileCount)),
    // Whether it read; asked again while it reads, it answers the same.
    retry: (key: string) => localImport.retry(key, work.id),
    // Whether the file was taken out: "deleted" when it was the last and
    // the project went with it (useAfterSkip), so that the page says
    // nothing of skipping (#952); false when refused.
    skip: (fileId: string, key = "") =>
      said(
        localImport.skip(work.id, fileId, key).then((left) => {
          afterSkip(work.id, left);
          return left ? ("skipped" as const) : ("deleted" as const);
        }),
      ).then((done) => done ?? false),
    rechoose: (files: File[]) => localImport.rechoose(work, files),
  };
}

/**
 * The assistant's conversation of this opening of the film page goes when the
 * page does (#887 12e, 决策 9): every sentence of the opening carried its name
 * (useCutStore's opening), and leaving says so, once a sentence was sent. The
 * server removes it after two hours unused anyway, should this not get through.
 * A page the browser kept and shows again left its conversation already, so
 * it takes a new name: its next sentence begins another conversation.
 */
export function useAssistantLeave(workId: string) {
  const store = useCutStore();
  const client = useQueryClient();
  usePageLeave(
    () => {
      const { chat, opening } = store.get();
      if (chat.length === 0 && !warmTried(client, workId, opening)) return;
      leaveConversation(workId, opening).catch(() => undefined);
    },
    () => store.set({ opening: requestKey() }),
  );
}

// WARM_AGAIN is how long a warm-up the server answered holds: the page
// reaches the member's model ahead again only after it.
export const WARM_AGAIN = 30_000;
// KEEP_WARM is how often the film page reaches it while shown: well within
// the two and a half minutes the server keeps the connection after, so the
// model, which stops once nothing is connected, keeps running.
export const KEEP_WARM = 60_000;

// A warm-up is a query of the opening (#963 review): TanStack Query keeps
// one going at a time, holds one answered for WARM_AGAIN, and tries again on
// the next ask after one that failed. Another opening is another query.
// Not under the work's key: refreshing the work does not reach the model.
const warmKey = (workId: string, opening: string) => ["videocut", "warm", workId, opening] as const;
const warmOf = (workId: string, opening: string) => ({
  queryKey: warmKey(workId, opening),
  queryFn: () => warmConversation(workId, opening).then(() => true),
  staleTime: WARM_AGAIN,
});

// warmTried is whether this opening reached for the model: a warmed opening
// is left as one asked, even when the answer did not come.
function warmTried(client: QueryClient, workId: string, opening: string): boolean {
  const state = client.getQueryState(warmKey(workId, opening));
  return !!state && (state.dataUpdateCount > 0 || state.errorUpdateCount > 0 || state.fetchStatus === "fetching");
}

/**
 * The member's model is started on demand, which took more than a
 * sentence's 20 seconds on the 12-08 demo: the assistant reaches it ahead
 * when it shows and when the box is focused (the function answered), so
 * that the sentence finds it running.
 */
export function useAssistantWarm(workId: string) {
  const client = useQueryClient();
  const opening = useCut((state) => state.opening);
  useQuery(warmOf(workId, opening));
  return useCallback(() => void client.prefetchQuery(warmOf(workId, opening)), [client, workId, opening]);
}

/**
 * While the made film's page is shown, it keeps the member's model running
 * (the user's choice of 12-08): reached once a minute, and when the tab is
 * shown again; nothing while the tab is hidden or the 剪辑中心 window
 * minimized (#963 review), so the model may stop.
 */
export function useKeepAssistantWarm(workId: string, enabled: boolean) {
  const opening = useCut((state) => state.opening);
  const shown = useShown();
  useQuery({
    ...warmOf(workId, opening),
    enabled: enabled && shown,
    refetchInterval: KEEP_WARM,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  });
}

// ASSISTANT_TIMEOUT is how long the page waits for a reply (M8-1): then the
// request is given up, and the box is free again.
export const ASSISTANT_TIMEOUT = 30_000;

/**
 * A sentence to the assistant (M8), about a shot when slot is given. The
 * sentence and the reply go into the page's conversation (useCutStore's
 * chat), so it outlasts the panel: the reply lands there even if the member
 * turned to 分镜 meanwhile. One at a time: while the reply is awaited
 * (awaitingReply) another sentence is not sent. A reply not there in 30
 * seconds is given up for 搜索超时; one the server answers 503, VideoCut or
 * the assistant's model out of reach, leaves 搜索暂不可用 (#952 P2-2, PRD
 * A.5); any other failure leaves 这次没查到 (the page cannot tell a search
 * from a question before the reply). Either
 * way the conversation says so, then send throws, so the sentence is never
 * left waiting.
 *
 * rate keeps a reply's 赞 or 踩 (M8-7), the sample's too; none takes it
 * back. It answers whether the server took it, and says a refusal here.
 */
export function useAssistant(workId: string) {
  const store = useCutStore();
  const announce = useAnnounce();
  const mutation = useMutation({
    mutationFn: async ({ text, slot }: { text: string; slot?: number }) => {
      if (awaitingReply(store.get())) throw new Error("a reply is awaited");
      const add = (entry: ChatEntry) => store.set({ chat: [...store.get().chat, entry] });
      add(slot === undefined ? { from: "member", text } : { from: "member", text, slot });
      const searched = trackSearch(workId, text);
      const given = new AbortController();
      const timer = setTimeout(() => given.abort(), ASSISTANT_TIMEOUT);
      try {
        const reply = await ask(workId, text, slot, store.get().opening, given.signal);
        add({ from: "assistant", reply });
        searched(reply);
        return reply;
      } catch (error) {
        const down = error instanceof APIError && error.status === 503;
        add({
          from: "assistant",
          failed: given.signal.aborted ? "timeout" : down ? "searchUnavailable" : "failed",
        });
        // The page's events say a 503 apart too (#980 review).
        searched({ failed: given.signal.aborted ? "timeout" : down ? "unavailable" : "error" });
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
  });
  const rate = useCallback(
    async (messageId: string, rating: AssistantRating): Promise<boolean> => {
      try {
        await rateReply(workId, messageId, rating);
      } catch (error) {
        announce({ kind: "failed", failure: failureOf(error) });
        return false;
      }
      const rated = (entry: ChatEntry): ChatEntry => {
        if (!("reply" in entry) || entry.reply.id !== messageId) return entry;
        const { reply } = entry;
        return rating.rating === "none"
          ? { from: "assistant", reply }
          : { from: "assistant", reply, rating: rating.rating };
      };
      store.set({ chat: store.get().chat.map(rated) });
      return true;
    },
    [workId, store, announce],
  );
  return { send: mutation.mutateAsync, sending: mutation.isPending, rate };
}

/**
 * 导出 (M9-1), from its button and from the 重试 of a failed export. It
 * runs under the page's lock (useLocked): refused while an edit is being
 * made, and the edits are locked from the click and stay locked once the
 * project is exporting (the shell turns the page read-only then, so there is
 * no moment between).
 * The sample's film is rendered in advance (the contract's exportVideoCutFilm):
 * its export changes nothing and locks nothing, so it is not held back as
 * the sample's edits are; the download starts at once, and the toast offers
 * it again, as after any export (app/workAnnouncements.ts).
 * A work exported and not changed since answers exported, its film not
 * rendered again (the user's decision of 12-11): it downloads at once too,
 * its export.start and export.done marked reused. A film made on another
 * device since the page last read the work is downloaded and kept done here
 * alone. It is told before the page has it, so useWorkAnnouncements does not download
 * it again and useTracking keeps no second export.done for it.
 * start answers whether the export started; a refusal is told here, never
 * thrown. It stays the same function while the page does.
 */
export function useExport(workId: string) {
  const locked = useLocked();
  const store = useCutStore();
  const announce = useAnnounce();
  const setWork = useSetWork();
  const client = useQueryClient();
  const start = useCallback(async () => {
    // A film there already: downloaded, told, and started and done at once.
    const download = (made: Project, reused: boolean) => {
      const exportedAt = made.film?.exportedAt;
      const size = made.film?.size;
      if (exportedAt) workTold.remember([exportedKey(workId, exportedAt)]);
      downloadFilm(workId);
      announce({ kind: "exported", workId, size });
      const mark = reused ? { reused } : {};
      exportStarted(workId, mark);
      exportEnded(workId, "export.done", { bytes: size, ...mark }, exportedAt);
    };
    if (store.get().sample) {
      let sample: Project;
      try {
        sample = await exportFilm(workId);
      } catch (error) {
        announce({ kind: "failed", failure: failureOf(error) });
        return false;
      }
      download(sample, false);
      return true;
    }
    return locked(async () => {
      const answer = await exportFilm(workId);
      if (answer.state === "exported") {
        download(answer, true);
        setWork(answer);
        return;
      }
      // Kept before anything reads the project again, which may already
      // find the export done or failed (useTracking). Only an export that
      // began: a key repeated after an edit is answered with the project as
      // it is, which no export.done or export.fail would end (交叉评审 #1088).
      if (answer.state === "exporting") exportStarted(workId);
      setWork(answer);
      await client.invalidateQueries({ queryKey: keys.works });
    });
  }, [locked, store, announce, setWork, client, workId]);
  return { start };
}

/**
 * 刷新 (M6-5): reads the whole work again, as the server has it: the
 * project, its timeline, its song, the slots' candidates and its videos, and the
 * preview loads every picture anew and stops (the player reads reloads).
 * Not the page loaded again: what was saved stays, and so do the selection
 * and the inspector's tab. Nothing is left to undo or redo. Once the
 * timeline is read it says 已刷新; a timeline that could not be read says
 * nothing more (the network line stays). The top bar's 刷新 button and the
 * 重试 of 网络中断 (PRD A.2) both call it.
 */
export function useRefresh(workId: string) {
  const client = useQueryClient();
  const store = useCutStore();
  const announce = useAnnounce();
  const refresh = useCallback(async () => {
    const { reloads } = store.get();
    store.set({ history: noHistory, reloads: reloads + 1 });
    await Promise.all([
      client.invalidateQueries({ queryKey: keys.work(workId), exact: true }),
      client.invalidateQueries({ queryKey: keys.timeline(workId), exact: true }),
      client.invalidateQueries({ queryKey: keys.song(workId), exact: true }),
      client.invalidateQueries({ queryKey: keys.allCandidates(workId) }),
      // 已导入素材 (M7-4) and each video's proxy state.
      client.invalidateQueries({ queryKey: keys.imported(workId) }),
    ]);
    // Done once the timeline is read again: only then is it said, and kept (app/track.ts).
    if (client.getQueryState(keys.timeline(workId))?.status !== "success") return;
    announce({ kind: "refreshed" });
    trackShot(workId, "refresh");
  }, [client, store, announce, workId]);
  return { refresh: () => void refresh() };
}

/**
 * The desktop's 问题反馈, opened from Venus (M1-3, M9-3) with the work's
 * name and where it was opened from filled in (作品名·来源页, PRD v0.5). The
 * desktop's FeedbackChannel opens only from its own button for now; opening
 * it from elsewhere, with what to fill in, is shared code for main (#784,
 * openFeedback({ text, source })), so this is not available yet.
 */
export function useFeedback() {
  return { available: false, open: (_about: { text: string; source: string }) => undefined };
}
