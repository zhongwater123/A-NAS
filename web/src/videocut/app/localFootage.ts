// 添加素材 · 本机文件 (M7-4; docs/architecture/venus-cut.md, 数据流): a video
// chosen on this computer for a slot goes to the member's photo library
// through #780's upload (album.ts, only called here), is given to the
// project (POST .../assets without fileId), and once its analysis is done
// goes in the slot as an ordinary edit (useEditor's placeUploaded): one step
// to undo, an anchor, 新素材已放进镜头 N. Meanwhile the shot card shows 上传中,
// then 分析中, and its × gives up; the slot keeps its shot, other shots can be
// changed, and 导出 is greyed (useCutStore's waitingSlots). None of it holds
// the page's lock or goes on the undo stack until it is put in
// (docs/specs/venus.md#镜头操作).
//
// The waiting is the page's (页面级, app/resources.ts's perPage): it goes
// with the page. Where PRD and the prototype say nothing, the slot is left
// as it is and the member is told (each 待产品确认, build/pr-880-section.md):
// - the upload stops (the queue fails or cancels it, the network goes
//   down while it uploads, or the page is left): 素材上传中断，已恢复原镜头
//   (PRD A.3); the upload is canceled. Uploaded but refused by the project
//   (an export begun meanwhile): the API's words for the refusal;
// - the slot is changed meanwhile: not put in, the video stays in 已导入素材,
//   and the member is told once (venus.md, 默认做法);
// - its analysis is skipped: 1 段无法分析，已跳过 (M5-1's line);
// - another video chosen for the same slot takes the first one's place;
//   the same file chosen for two slots is uploaded once.
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useSyncExternalStore } from "react";

import { requestKey } from "../../api/requestKey";
import { addFootage, listImported, type ProjectAsset, type Timeline } from "../api/client";
import { photoAlbum } from "../model/album";
import { keys } from "../model/works";
import { type Announce, failureOf, useAnnounce } from "./announce";
import { type CutStore, useCutStore } from "./cutStore";
import { useEditor } from "./editor";
import { perPage } from "./resources";

export type FootagePhase = "uploading" | "analysing";

/**
 * Whether VideoCut takes a video given without fileId (POST .../assets, M7-4).
 * Without, 添加素材 shows no 本机文件 tab: the video would be uploaded to the
 * library and then refused (501), sent for nothing. True since the server's
 * part (#880), as the operation left partlyServed (mocks/handlers.ts); the
 * tests set it false to check the tab goes with it.
 */
export const localFootageServed = { value: true };

/** How often the project's videos are read while one is analysed (useFootageHost's query); the tests shorten it. */
export const footageTiming = { poll: 3_000 };

interface Waiting {
  slot: number;
  file: File;
  phase: FootagePhase;
  // The slot's shot when the file was chosen: another one there by the
  // time the video is analysed means the slot was changed meanwhile.
  was: string | undefined;
  // The video in the library, once uploaded; queued once its analysis is
  // done and it waits its turn to go in.
  assetId?: string;
  queued: boolean;
  ended: boolean;
}

// What the page gives the waiting: set by its host (useFootageHost) as it
// draws, so the latest is used.
interface Host {
  workId: string;
  client: QueryClient;
  announce: Announce;
  place: (slot: number, assetId: string) => Promise<boolean>;
}

// An upload of a file, shared by the slots waiting for it.
interface Sending {
  video: Promise<string>;
  users: number;
}

function createFootage(store: CutStore) {
  let host: Host | undefined;
  const jobs = new Map<number, Waiting>();
  const sending = new Map<File, Sending>();
  let snapshot: Readonly<Record<number, FootagePhase>> = {};
  const listeners = new Set<() => void>();

  const changed = () => {
    snapshot = Object.fromEntries([...jobs].map(([slot, job]) => [slot, job.phase]));
    store.set({ waitingSlots: [...jobs.keys()].sort((a, b) => a - b) });
    for (const listener of listeners) listener();
  };

  const shotOf = (slot: number) => {
    if (!host) return undefined;
    const shot = host.client.getQueryData<Timeline>(keys.timeline(host.workId))?.shots.find((s) => s.slot === slot);
    return shot && `${shot.beat}|${shot.assetId}|${shot.from}|${shot.to}`;
  };

  // upload takes a file to the library, or finds it there (reuse), once for
  // all the slots that want it; let go by the last of them, it is canceled.
  const upload = (file: File): Promise<string> => {
    const known = sending.get(file);
    if (known) {
      known.users += 1;
      return known.video;
    }
    const entry: Sending = { users: 1, video: Promise.resolve("") };
    entry.video = (async () => {
      const [found] = await photoAlbum.known([file]);
      if (found) return found;
      // Let go while the library was asked: not queued at all.
      if (entry.users === 0) throw new Error("canceled");
      const [sent] = photoAlbum.upload([file]);
      return sent;
    })();
    // Settled, it is no longer an upload to share or cancel.
    const settled = () => {
      if (sending.get(file) === entry) sending.delete(file);
    };
    entry.video.then(settled, settled);
    sending.set(file, entry);
    return entry.video;
  };

  const letGo = (file: File) => {
    const entry = sending.get(file);
    if (!entry) return;
    entry.users -= 1;
    if (entry.users > 0) return;
    sending.delete(file);
    photoAlbum.cancel([file]);
  };

  // end stops waiting for a slot; one still uploading lets its upload go.
  const end = (job: Waiting) => {
    if (job.ended) return;
    job.ended = true;
    if (jobs.get(job.slot) === job) jobs.delete(job.slot);
    if (job.phase === "uploading") letGo(job.file);
    changed();
  };

  // interrupt ends the uploads still under way, saying so once.
  const interrupt = (which: Waiting[]) => {
    const uploading = which.filter((job) => !job.ended && job.phase === "uploading");
    for (const job of uploading) end(job);
    if (uploading.length) host?.announce({ kind: "footageInterrupted" });
  };

  // A network gone down stops the uploads under way (PRD M7-4: 中途断网).
  // One analysed by now waits on: the server analyses it all the same.
  const onOffline = () => interrupt([...jobs.values()]);

  // idle resolves once no edit is being made, so the slot's video does not
  // go in while another edit holds the lock.
  const idle = () =>
    new Promise<void>((resolve) => {
      if (!store.get().busy) return resolve();
      const unsubscribe = store.subscribe(() => {
        if (store.get().busy) return;
        unsubscribe();
        resolve();
      });
    });

  // putIn puts an analysed video in its slot, unless the slot was changed
  // meanwhile. Under the page's lock, as any edit: its toast, or why it was
  // refused.
  async function putIn(job: Waiting, assetId: string) {
    await idle();
    if (job.ended || !host) return;
    if (shotOf(job.slot) !== job.was) {
      end(job);
      return host.announce({ kind: "footageKept", slot: job.slot });
    }
    await host.place(job.slot, assetId);
    end(job);
  }

  // Videos analysed together go in one after another: the page's lock
  // refuses an edit while another is made rather than waiting for it, so two
  // woken by the same edit's end would leave the second out (review of #895).
  let placing = Promise.resolve();
  const queue = (job: Waiting, assetId: string) => {
    job.queued = true;
    placing = placing.then(() => putIn(job, assetId)).catch(() => undefined);
  };

  async function run(job: Waiting) {
    let assetId: string;
    try {
      assetId = await upload(job.file);
    } catch {
      return interrupt([job]);
    }
    if (job.ended || !host) return;
    // The upload is done: a refusal to give the video to the project (an
    // export begun meanwhile, the network) is not an upload interrupted, and
    // is said in the API's words. The slot stays as it was.
    try {
      await addFootage(host.workId, assetId, requestKey());
    } catch (error) {
      if (job.ended) return;
      end(job);
      return host?.announce({ kind: "failed", failure: failureOf(error) });
    }
    if (job.ended) return;
    // Given: the upload is done, and nothing is left to cancel. The page's
    // query reads the project's videos while one is analysed (analysed).
    job.assetId = assetId;
    job.phase = "analysing";
    changed();
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** The project's videos as last read: an analysed one goes in its slot, a skipped one is said. */
    analysed(videos: readonly ProjectAsset[]) {
      // end takes a job out as it goes, which a Map's iteration allows.
      for (const job of jobs.values()) {
        if (job.ended || job.queued || job.phase !== "analysing" || !job.assetId) continue;
        const analysis = videos.find((video) => video.assetId === job.assetId)?.analysis;
        if (analysis === "skipped") {
          end(job);
          host?.announce({ kind: "skipped", count: 1 });
        } else if (analysis === "done") queue(job, job.assetId);
      }
    },
    bind(next: Host) {
      if (!host) window.addEventListener("offline", onOffline);
      host = next;
    },
    /** Uploads file for slot, then puts it in; a video chosen before for the slot gives way. */
    add(slot: number, file: File) {
      if (!host) return;
      const before = jobs.get(slot);
      const job: Waiting = { slot, file, phase: "uploading", was: shotOf(slot), queued: false, ended: false };
      jobs.set(slot, job);
      // Taken before the one it replaces lets go, so the same file is not canceled.
      void run(job);
      if (before) end(before);
      changed();
    },
    /** The shot card's ×: the slot stops waiting, as it was. */
    cancel(slot: number) {
      const job = jobs.get(slot);
      if (job) end(job);
    },
    /** The page is left: what still uploads is interrupted, the rest given up. */
    leave() {
      interrupt([...jobs.values()]);
      for (const job of jobs.values()) end(job);
      window.removeEventListener("offline", onOffline);
      host = undefined;
    },
  };
}

const footageOf = perPage(createFootage);

/**
 * The page's waiting for videos from this computer, for the shot track,
 * which lives as long as the made film does: it gives the waiting the page's
 * client, announcements and useEditor, and when it goes, so does the waiting.
 */
export function useFootageHost(workId: string) {
  const store = useCutStore();
  const client = useQueryClient();
  const announce = useAnnounce();
  const { placeUploaded } = useEditor(workId);
  const footage = footageOf(store);
  // Bound after each draw, so the latest is used; bound again after a
  // StrictMode remount, whose cleanup left.
  useEffect(() => footage.bind({ workId, client, announce, place: placeUploaded }));
  useEffect(() => () => footage.leave(), [footage]);
  // While a video is analysed, the project's videos are read every
  // footageTiming.poll, in the cache 已导入素材 reads (so the dialog lists it
  // as well), and handed to the waiting. A read that failed is tried again
  // at the next look; it goes on in the background, as the waiting does.
  const waiting = useSyncExternalStore(footage.subscribe, footage.getSnapshot);
  const analysing = Object.values(waiting).includes("analysing");
  const { data: videos } = useQuery({
    queryKey: keys.imported(workId),
    queryFn: ({ signal }) => listImported(workId, signal),
    enabled: analysing,
    refetchInterval: analysing && footageTiming.poll,
    refetchIntervalInBackground: true,
  });
  // Again when the waiting changes: a video given again may be in the list
  // already, read before it waited.
  useEffect(() => {
    if (analysing && videos) footage.analysed(videos);
  }, [footage, analysing, videos, waiting]);
}

/** Which slots wait for a video from this computer, and how far it got; add and cancel. */
export function useLocalFootage() {
  const footage = footageOf(useCutStore());
  const waiting = useSyncExternalStore(footage.subscribe, footage.getSnapshot);
  return { waiting, add: footage.add, cancel: footage.cancel };
}
