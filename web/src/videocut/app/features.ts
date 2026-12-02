// The capabilities feature components get, each over the VideoCut API. The
// signatures are the skeleton's (#695); what is marked for a feature is
// filled in by that feature's issue without changing how pages call it.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useSyncExternalStore } from "react";

import { errorText } from "../../api/errorMessages";
import {
  ask,
  exportFilm,
  generate,
  getCatalog,
  getSongStructure,
  getTimeline,
  importSong,
  listCandidates,
  listImported,
  type Project,
  resumeUpload,
  retry,
  type SettingsChange,
  updateSelection,
  updateSettings,
} from "../api/client";
import { useToast } from "../ui/Toast";
import { photoAlbum } from "./album";
import { useLocked } from "./cutStore";
import { type LocalImport, localImport, MAX_FILES, missingFiles, useEntryOf } from "./localImport";
import { venusUpload } from "./venusUpload";

venusUpload.setAlbum(photoAlbum);

import { keys, useSetWork } from "./works";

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

/** 添加素材 · 已导入素材 (M7-4): the project's uploaded and analysed videos. */
export const useImported = (workId: string) =>
  useQuery({ queryKey: keys.imported(workId), queryFn: ({ signal }) => listImported(workId, signal) });

// useWorkMutation is an operation that answers with the project: the
// answer goes into the cache, so the shell moves on without the next read.
function useWorkMutation<T = void>(call: (input: T) => Promise<Project>) {
  const setWork = useSetWork();
  return useMutation({ mutationFn: call, onSuccess: setWork });
}

type SelectionChange = { fileId: string; selected?: boolean; starred?: boolean };

// selected is a project with 勾选 and 星标 changed as the server will change them.
const selected = (work: Project, changes: SelectionChange[]): Project => ({
  ...work,
  files: work.files.map((file) => {
    const change = changes.find((c) => c.fileId === file.id);
    return change ? { ...file, ...change } : file;
  }),
});

/**
 * 勾选 and 星标 (M3-3), saved as they change. The page shows a change at
 * once, so a second click reads the first; only the answer to the last
 * change in flight goes into the cache, and a refusal reads the project
 * again for what the server has.
 */
export function useSelection(workId: string) {
  const toast = useToast();
  const client = useQueryClient();
  const setWork = useSetWork();
  const mutationKey = ["videocut", "selection", workId];
  const mutation = useMutation({
    mutationKey,
    mutationFn: (files: SelectionChange[]) => updateSelection(workId, files),
    onMutate: async (files) => {
      // A read in flight would put back what was there before the change.
      await client.cancelQueries({ queryKey: keys.work(workId), exact: true });
      client.setQueryData<Project>(keys.work(workId), (work) => work && selected(work, files));
    },
    // The change answered is still counted while its answer is handled.
    onSuccess: (work) => {
      if (client.isMutating({ mutationKey }) <= 1) setWork(work);
    },
    onError: () => client.invalidateQueries({ queryKey: keys.work(workId), exact: true }),
  });
  return {
    select: (fileId: string, selected: boolean) => mutation.mutateAsync([{ fileId, selected }]),
    star: (fileId: string, starred: boolean) => mutation.mutateAsync([{ fileId, starred }]),
    // Several at once, all or none: a whole day, or a star that selects too.
    // A refusal, as a sixth star, is said here, never thrown at the page.
    change: (files: SelectionChange[]) =>
      mutation.mutateAsync(files).then(
        () => undefined,
        (error: unknown) => toast(errorText(error, "videocut")),
      ),
    saving: mutation.isPending,
  };
}

/**
 * The song, aspect and style (M4), saved as they change: set answers
 * whether the server took it, and says a refusal here. importSong sends a
 * song file of the browser as the project's song.
 */
export function useSettings(workId: string) {
  const toast = useToast();
  const mutation = useWorkMutation((change: SettingsChange) => updateSettings(workId, change));
  const imported = useWorkMutation((file: File) => importSong(workId, file));
  const { mutateAsync: change } = mutation;
  const { mutateAsync: send } = imported;
  // The same functions while the page is: an effect may name them.
  const said = useCallback(
    (run: Promise<unknown>) =>
      run.then(
        () => true,
        (error: unknown) => {
          toast(errorText(error, "videocut"));
          return false;
        },
      ),
    [toast],
  );
  const set = useCallback((to: SettingsChange) => said(change(to)), [said, change]);
  const importOne = useCallback((file: File) => said(send(file)), [said, send]);
  return { set, importSong: importOne, saving: mutation.isPending || imported.isPending };
}

/** 开始生成 (M4-5) and retrying a failed project (M5-3). */
export function useGenerate(workId: string) {
  const toast = useToast();
  // Once generating was asked for, the desktop's Venus upload takes the
  // selected files to the photo library (#780).
  const start = useWorkMutation(() => generate(workId).then(uploadAfter));
  const again = useWorkMutation(() => retry(workId));
  // The page fires these and forgets them: a refusal is said here, never thrown at it.
  const said = (call: () => Promise<unknown>) => () =>
    call().then(
      () => undefined,
      (error: unknown) => toast(errorText(error, "videocut")),
    );
  return {
    start: said(() => start.mutateAsync()),
    retry: said(() => again.mutateAsync()),
    starting: start.isPending || again.isPending,
  };
}

// uploadAfter starts the desktop's Venus upload of a project that is
// uploading, and answers it.
function uploadAfter(project: Project) {
  if (project.state === "uploading") venusUpload.start(project);
  return project;
}

/**
 * The upload of the selected files, as the desktop's Venus upload has it
 * in this tab (venusUpload.ts): state is undefined where this tab uploads
 * nothing for the project. resume goes on after an interruption, and the
 * upload with it.
 */
export function useUpload(workId: string) {
  const uploads = useSyncExternalStore(venusUpload.subscribe, venusUpload.getSnapshot);
  const resume = useWorkMutation(() => resumeUpload(workId).then(uploadAfter));
  return { state: uploads[workId], resume: resume.mutateAsync };
}

/** The files of the start page's list and of projects, as they are read in this tab (localImport.ts). */
export function useLocalFiles(store: LocalImport = localImport) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const setWork = useSetWork();
  // What the server answers goes to this window's cache while it is open.
  useEffect(() => store.onProject(setWork), [store, setWork]);
  return snapshot;
}

/**
 * The files dropped on the start page (M2), read in the browser 4 at a time
 * (localImport.ts, 桌面级): files are the list's, add takes more (导入,
 * 继续选择) and says what it left, create is 下一步. Once the project is
 * made, the list's files are its own, and 继续选择 adds to it.
 */
export function useLocalImport() {
  const { entries, panel } = useLocalFiles();
  const setWork = useSetWork();
  const make = useMutation({
    mutationFn: () => localImport.create(),
    onSuccess: setWork,
  });
  const listed = entries.filter((entry) => entry.projectId === panel);
  return {
    files: listed.map((entry) => entry.file),
    entries: listed,
    project: panel,
    add: (more: File[]) => localImport.addToPanel(more),
    create: make.mutateAsync,
    creating: make.isPending,
    retry: (key: string) => localImport.retry(key, panel),
    // ×: off the list before 下一步, out of the project's list after.
    remove: (key: string, fileId?: string) =>
      panel && fileId ? localImport.skip(panel, fileId, key).then(setWork) : localImport.forget(key),
    // Generated, the project is no longer the list's: the panel is empty again.
    leave: (workId: string) => localImport.leavePanel(workId),
  };
}

/**
 * A project's files as this tab has them (M3): each file's local entry
 * (its first frame, its reading), the files not found here after a reload,
 * and 添加素材, 重试, 跳过 and 重新选择文件.
 */
export function useProjectFiles(work: Project) {
  const { entries, minutesLeft } = useLocalFiles();
  const setWork = useSetWork();
  const toast = useToast();
  const entryOf = useEntryOf(entries, work.id);
  // A refusal is said here, never thrown at the page: it hears undefined.
  const said = <T>(run: Promise<T>): Promise<T | undefined> =>
    run.catch((error: unknown) => {
      toast(errorText(error, "videocut"));
      return undefined;
    });
  const own = entries.filter((entry) => entry.projectId === work.id);
  return {
    entries: own,
    // This tab has none of the project's files, as after a reload: they are
    // wanted again for the upload (重新选择文件继续).
    noneHere: own.length === 0 && work.fileCount > 0,
    minutesLeft: minutesLeft[work.id],
    entryOf,
    missing: missingFiles(work, entries),
    add: (files: File[]) => said(localImport.addToProject(work.id, files, MAX_FILES - work.fileCount)),
    // Whether it read; asked again while it reads, it answers the same.
    retry: (key: string) => localImport.retry(key, work.id),
    // Whether the file was taken out.
    skip: (fileId: string, key = "") =>
      said(localImport.skip(work.id, fileId, key).then(setWork)).then((done) => done !== undefined),
    rechoose: (files: File[]) => localImport.rechoose(work, files),
  };
}

/** A sentence to the assistant (M8), about a shot when slot is given. */
export function useAssistant(workId: string) {
  const mutation = useMutation({
    mutationFn: ({ text, slot }: { text: string; slot?: number }) => ask(workId, text, slot),
  });
  return { send: mutation.mutateAsync, sending: mutation.isPending };
}

/**
 * 导出 (M9-1), from its button and from the 重试 of a failed export. It
 * runs under the page's lock (useLocked): refused while an edit is being
 * made, and the edits are locked from the click and stay locked once the
 * project is exporting (the shell turns the page read-only then, so there is
 * no moment between).
 * start answers whether the export started; a refusal is told here, never
 * thrown. It stays the same function while the page does.
 */
export function useExport(workId: string) {
  const locked = useLocked();
  const setWork = useSetWork();
  const client = useQueryClient();
  const start = useCallback(
    () =>
      locked(async () => {
        setWork(await exportFilm(workId));
        await client.invalidateQueries({ queryKey: keys.works });
      }),
    [locked, setWork, client, workId],
  );
  return { start };
}

/**
 * The desktop's 问题反馈, opened from Venus (M1-3, M9-3). The desktop's
 * FeedbackChannel opens only from its own button for now; opening it from
 * elsewhere is shared code for main (T11), so this is not available yet.
 */
export function useFeedback() {
  return { available: false, open: (_source: string) => undefined };
}
