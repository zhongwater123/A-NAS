// The prepare page's data (M3, M4): the catalog, the song's parts, the
// project's 勾选 and 星标 and settings, 开始生成 and its retries, and
// resuming an interrupted upload. Query and mutation options and plain
// requests; app/ runs them through TanStack Query's hooks.
import { mutationOptions, type QueryClient, queryOptions } from "@tanstack/react-query";

import { APIError } from "../../api/client";
import { requestKey } from "../../api/requestKey";
import {
  generate,
  getCatalog,
  getSongStructure,
  importSong,
  isUploadBusy,
  type Project,
  prepareFailed,
  type ResumeFiles,
  resumeUpload,
  retry,
  type SettingsChange,
  updateSelection,
  updateSettings,
} from "../api/client";
import { photoAlbum } from "./album";
import { localImport } from "./localImport";
import { timed } from "./timeline";
import { venusUpload } from "./venusUpload";
import { keys, putWork, type SelectionChange, selected, selectionKey } from "./works";

// The desktop's Venus upload goes to the member's photo library (#780). Set
// here, where the upload is started (uploadAfter, resumeWithFiles), so that
// whatever starts it has it, whatever else is imported (#1273 review).
venusUpload.setAlbum(photoAlbum);

/** The songs, aspects and styles a film can take (M4). */
export const catalogQuery = () =>
  queryOptions({ queryKey: keys.catalog, queryFn: ({ signal }) => getCatalog(signal), staleTime: Infinity });

/** The parts and slots the song makes, before the timeline is (the tracks of 生成中). */
export const songQuery = (workId: string) =>
  queryOptions({
    queryKey: keys.song(workId),
    queryFn: ({ signal }) => getSongStructure(workId, timed(signal)),
    retry: false,
  });

// A project's settings go in two queues, and 开始生成 waits for both, so a
// change still on its way, as words saved as the field is left, is kept
// before the settings become the snapshot. The song has its own: a song
// imported takes its time to upload, and a song of the catalog chosen
// after it must still land last, while the aspect and style need not wait
// for either.
export const settingsScope = (workId: string) => ({ id: `settings:${workId}` });
export const songScope = (workId: string) => ({ id: `song:${workId}` });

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
 * 勾选 and 星标 (M3-3), saved as they change. The page shows a change at
 * once, and keeps showing it while it is saved (works.ts adds the changes
 * not answered yet to whatever the server answers), so a second click
 * reads the first. The changes go one after another, as they were made;
 * only the answer to the last goes into the cache, and a refusal reads the
 * project again for what the server has.
 */
export function selectionMutation(client: QueryClient, workId: string) {
  const mutationKey = selectionKey(workId);
  const work = { queryKey: keys.work(workId), exact: true };
  return mutationOptions({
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
      putWork(client, answer);
    },
    // Not waited for: the refused change counts as pending until this
    // returns, and the read would put it back (works.ts).
    onError: () => {
      void client.invalidateQueries(work);
    },
  });
}

/** The song, aspect or style (M4) changed. */
export const changeSettings = (workId: string, change: SettingsChange) => updateSettings(workId, change);

/** A song file of the browser as the project's song. */
export const sendSong = (workId: string, file: File) => importSong(workId, file);

// uploadAfter starts the desktop's Venus upload of a project that is
// uploading, and answers it.
export function uploadAfter(project: Project) {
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
 * 开始生成 (M4-5): once the settings and the selection are saved, the
 * server takes the inputs, and the desktop's Venus upload takes the
 * selected files to the photo library (#780).
 */
export const startGeneration = (client: QueryClient, workId: string) =>
  observeUploadSlot(
    client,
    workId,
    preparationSettled(client, workId)
      .then(() => repeatUploadAdmission((key) => generate(workId, key)))
      .then(uploadAfter),
  );

/** A failure in the upload step is retried by uploading again (失败 · 上传, M5-3). */
export const retryGeneration = (workId: string) => retry(workId).then(uploadAfter);

/** A failed project back to the prepare page (M5-3). */
export const prepareAgain = (workId: string) => prepareFailed(workId);

/** What makes a project's film: 开始生成, 重试 and 返回准备. */
export type Generation = "start" | "retry" | "prepare";

export const generationKey = (workId: string) => ["videocut", "generation", workId] as const;

/** 开始生成, 重试 and 返回准备 as one mutation, so that only one goes at a time wherever it is asked for. */
export const generationMutation = (client: QueryClient, workId: string) =>
  mutationOptions({
    mutationKey: generationKey(workId),
    scope: settingsScope(workId),
    mutationFn: (action: Generation) =>
      action === "start"
        ? startGeneration(client, workId)
        : action === "retry"
          ? retryGeneration(workId)
          : prepareAgain(workId),
    onSuccess: (work) => void putWork(client, work),
  });

/**
 * The upload goes on after an interruption (继续上传, 重新选择文件继续), with
 * the files this tab has and those chosen; confirmedMissing are the files
 * the member agreed to leave out.
 */
export const resumeWithFiles = (
  client: QueryClient,
  work: Project,
  chosen: File[],
  confirmedMissing: readonly string[],
) =>
  venusUpload.withManualResume(work.id, () =>
    localImport.resumeWithFiles(work, chosen, confirmedMissing, (files: ResumeFiles) =>
      observeUploadSlot(
        client,
        work.id,
        repeatUploadAdmission((key) => resumeUpload(work.id, key, undefined, files)),
      ),
    ),
  );
