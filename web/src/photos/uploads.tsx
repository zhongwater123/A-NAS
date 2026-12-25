import {
  ChevronDown,
  ChevronUp,
  CircleAlert,
  CircleCheck,
  Film,
  ImageUp,
  RotateCcw,
  ScanSearch,
  X,
} from "lucide-react";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";

import { APIError } from "../api/client";
import { errorCodeText } from "../api/errorMessages";
import type { PhotoUploadStatus } from "../api.generated";
import { isIOS, touchScreen } from "../lib/touch";
import { claimBatch } from "../transfers/announcedElsewhere";
import { failureText } from "../transfers/model";
import { type LocalUpload, transferStore, useTransfers } from "../transfers/store";
import { addToAlbum, photoDestination, uploadPhoto, waitForPhotoUpload } from "./api";
import type { PendingPhoto } from "./layout";
import { messageOf } from "./model";
import styles from "./photos.module.css";
import { previewOf } from "./previews";
import { groupPhotoUploads } from "./uploadGroups";

export interface UploadTarget {
  libraryId: string;
  albumId?: string;
  label: string;
}
// rejected marks files refused before sending, which retrying cannot help.
// A video item is a video on its own: it becomes a video, or, a Live
// Photo's MOV, completes the stills already in the library that wait for
// it: completed counts them. liveStill marks a Live Photo still that
// arrived without its MOV, and locationRemoved a photo whose phone removed
// where it was taken before the browser got it.
export interface UploadItem extends PendingPhoto {
  // Files chosen together share one notice, including Live Photo pairs.
  batch: string;
  file: File;
  motion?: File;
  target: UploadTarget;
  rejected?: boolean;
  video?: boolean;
  completed?: number;
  liveStill?: boolean;
  locationRemoved?: boolean;
  // assetId is the photo or video the upload became; a MOV that completed a
  // Live Photo became none (the montage center builds projects of these).
  assetId?: string;
  // uploadKey is the file's upload in the transfer center's queue: a file on
  // its own is sent resumably there, a Live Photo pair in one request here.
  uploadKey?: string;
  // unplaced marks a pair the library took as assetId whose adding to the
  // album failed: a retry only adds it.
  unplaced?: boolean;
}
// How many files the queue has sent since it was last idle, and of how many;
// video says a video is among them, finished or not.
export interface UploadRun {
  total: number;
  done: number;
  video?: boolean;
}
// What a finished batch brought: the targets photos and videos went to, how
// many of each, how many photos a MOV completed, how many Live Photo stills
// still lack theirs, and how many photos arrived without their location.
export interface UploadSummary {
  targets: UploadTarget[];
  photos: number;
  videos: number;
  completed: number;
  liveStills: number;
  locationsRemoved: number;
}

const accepted = new Set(["image/jpeg", "image/png", "image/heic", "image/heif"]);
// Web uploads stop at 256 MiB for a photo and 4 GiB for a video
// (photo-library and photo-video specs).
const maxBytes = 256 * 1024 ** 2;
const maxVideoBytes = 4 * 1024 ** 3;
// FollowUp is how asking the library about a sent file ended: refused when
// sending it again might help; retried when only what followed the upload
// failed, resolving once a retry asks for it again with known.
interface FollowUp {
  refused?: boolean;
  retried?: Promise<void>;
  known?: PhotoUploadStatus;
}
// Live Photo pairs sent at once; files on their own follow the queue's limit.
const parallel = 2;
// Progress redraws the photo window; a few times a second reads as smooth.
const progressEvery = 250;
// The library's import failures that sending the file again cannot help.
const lastingFailures = new Set([
  "unsupported_media_type",
  "too_large",
  "unreadable_media",
  "invalid_motion_photo",
  "validation_failed",
]);
// The photo API's own refusals of an upload read as the library's; the
// queue's, as a lost connection, as the transfer center's.
const libraryRefusals = new Set(["not_found", "forbidden", "too_large", "unsupported_media_type"]);
const sendFailure = (code: string) =>
  (libraryRefusals.has(code) ? errorCodeText(code, "photos") : undefined) ?? failureText(code);

function refusal(file: File, motion: File | undefined, video: boolean | undefined) {
  if (!video && !accepted.has(file.type) && !/\.(jpe?g|png|heic|heif)$/i.test(file.name))
    return "支持 JPEG、PNG、HEIC 照片与 MP4、MOV 等常见视频";
  if (video) return file.size > maxVideoBytes ? "视频不能超过 4 GiB" : undefined;
  return file.size > maxBytes || (motion?.size ?? 0) > maxBytes ? "每张照片不能超过 256 MiB" : undefined;
}

// queueView shows a queued upload as the photo window does.
function queueView(item: UploadItem, upload: LocalUpload | undefined): UploadItem {
  if (!upload || item.state !== "uploading") return item;
  switch (upload.phase) {
    case "running":
      return { ...item, progress: upload.size ? upload.transferred / upload.size : 0 };
    // Sent: the library is adding it.
    case "completed":
      return { ...item, progress: 1 };
    case "failed":
    case "canceled":
    case "skipped":
      return item;
    default:
      return { ...item, state: "waiting", progress: upload.size ? upload.transferred / upload.size : 0 };
  }
}

// useUploads sends photos and videos. A file on its own goes through the
// transfer center's queue, resumably, so it continues after the network
// drops and after this window closes; a Live Photo pair is sent in one
// request, two pairs at a time. Each shows at once, a photo from a small
// copy of the file once one is drawn; onSettled runs once a batch has finished,
// so views can load the uploaded photos, after which prune drops the
// finished previews. announces is for a window that says in onSettled where
// the files went, as 相册 does: the desktop's transfer toast leaves them out
// then, unless onSettled returns false because what it said could not be
// seen. Without it, as in 剪辑中心, the desktop tells of every batch.
export function useUploads(
  onSettled: (summary: UploadSummary) => boolean | undefined,
  { announces = false }: { announces?: boolean } = {},
) {
  const [items, setItems] = useState<UploadItem[]>([]);
  // run counts the files sent since the queue was last idle, finished ones
  // included: views other than the timeline drop finished previews at once
  // (usePlaceUploads), so the items alone would count down, not up.
  // unsettled is how many of them are still waiting or on their way;
  // members are the keys the run counts, so a retried file counts once.
  const [run, setRun] = useState<UploadRun>({ total: 0, done: 0, video: false });
  const unsettled = useRef(0);
  const members = useRef(new Set<string>());
  const videos = useRef(new Set<string>());
  const started = useRef(new Set<string>());
  const counter = useRef(0);
  const settled = useRef(new Set<string>());
  // live holds the items still listed, for previews that finish later.
  const live = useRef(new Set<string>());
  // The transfer center lists every Live Photo pair as soon as it is added,
  // as one batch, not only the two being sent.
  const tracked = useRef(new Map<string, ReturnType<typeof transferStore.trackExternal>>());
  // The batches the desktop's transfer toast leaves to this window (announces);
  // one this window closes before telling of goes back to the toast.
  const claims = useRef(new Map<string, { keys: string[] } & ReturnType<typeof claimBatch>>());
  // dropped holds files that were in before a view dropped their previews
  // (prune). Only visit those files once their own batch has ended.
  const dropped = useRef(new Map<string, Map<string, UploadItem>>());
  useEffect(
    () => () => {
      for (const claim of claims.current.values()) claim.release();
      claims.current.clear();
    },
    [],
  );
  const update = useCallback(
    (key: string, change: Partial<UploadItem>) =>
      setItems((current) => current.map((item) => (item.key === key ? { ...item, ...change } : item))),
    [],
  );
  // rejoin counts a file sent again: after the rest finished it starts a run
  // of its own; during a run it joins it, unless the run counts it already.
  const rejoin = useCallback((key: string) => {
    const video = videos.current.has(key);
    if (unsettled.current === 0) {
      members.current = new Set([key]);
      setRun({ total: 1, done: 0, video });
    } else if (!members.current.has(key)) {
      members.current.add(key);
      setRun((current) => ({ ...current, total: current.total + 1, video: current.video || video }));
    }
    unsettled.current += 1;
  }, []);
  // finish counts a file of the run that is done, or that failed.
  const finish = useCallback((done: boolean) => {
    unsettled.current = Math.max(0, unsettled.current - 1);
    if (done) setRun((current) => ({ ...current, done: current.done + 1 }));
  }, []);

  // imported asks the library what a sent file became and adds it to its
  // album. Closing the page before then is warned about, as an upload is.
  // It resolves "refused" when the library refused the file: the transfer
  // center then shows it failed, and may send it again. When only asking or
  // adding to the album failed, the file reached the library: it fails in the
  // photo window and the transfer center alike, and a retry from either
  // resolves retried, after which the follower asks again with what the
  // library already answered (known), so the file is never sent twice.
  const imported = useCallback(
    (item: UploadItem, uploadKey: string, transferId: string, known?: PhotoUploadStatus) =>
      transferStore.followUp(async (signal): Promise<FollowUp> => {
        let status = known;
        try {
          status ??= await waitForPhotoUpload(transferId, signal);
          if (status.state === "failed") {
            const code = status.error?.code ?? "internal_error";
            const error =
              code === "internal_error"
                ? "相册没能导入这个文件"
                : messageOf(new APIError(422, code, status.error?.message));
            const lasting = lastingFailures.has(code);
            update(item.key, { state: "failed", error, lasting });
            transferStore.refuse(uploadKey, { code, message: status.error?.message ?? "" }, error, lasting);
            finish(false);
            return { refused: true };
          }
          if (status.assetId && item.target.albumId) await addToAlbum(item.target.albumId, status.assetId);
          update(
            item.key,
            status.assetId
              ? {
                  state: "done",
                  progress: 1,
                  liveStill: status.asset?.liveVideoMissing,
                  locationRemoved: status.asset?.locationRemoved,
                  assetId: status.assetId,
                }
              : { state: "done", progress: 1, completed: status.completed?.length ?? 0 },
          );
          finish(true);
          return {};
        } catch (caught) {
          finish(false);
          // The member signed out: what the library made of it is theirs.
          if (signal.aborted) return {};
          const error = messageOf(caught);
          update(item.key, { state: "failed", error, assetId: status?.assetId });
          const failure =
            caught instanceof APIError
              ? { code: caught.code, message: caught.message }
              : { code: "network", message: error };
          const retried = new Promise<void>((retry) => transferStore.refuse(uploadKey, failure, error, false, retry));
          return { retried, known: status };
        }
      }),
    [update, finish],
  );

  // follow waits for a queued file to be sent and asks the library what it
  // became. It is not tied to the window: a photo sent after the window
  // closed still goes into its album, and so does one the transfer center
  // sends again after it failed.
  const follow = useCallback(
    (item: UploadItem, uploadKey: string) =>
      void (async () => {
        for (;;) {
          const upload = await transferStore.settled(uploadKey);
          if (upload?.phase === "completed" && upload.transferId) {
            const transferId = upload.transferId;
            let outcome = await imported(item, uploadKey, transferId);
            while (outcome.retried) {
              await outcome.retried;
              rejoin(item.key);
              update(item.key, { state: "uploading", error: undefined });
              outcome = await imported(item, uploadKey, transferId, outcome.known);
            }
            if (!outcome.refused) return;
          } else {
            const error =
              upload?.phase === "canceled" ? "已取消" : upload?.error ? sendFailure(upload.error.code) : "上传失败";
            update(item.key, { state: "failed", error });
            finish(false);
          }
          if (!(await transferStore.reopened(uploadKey))) return;
          rejoin(item.key);
          update(item.key, { state: "uploading", error: undefined, progress: 0 });
        }
      })(),
    [update, imported, finish, rejoin],
  );

  // enqueue hands files on their own to the transfer center's queue as one
  // batch and returns each item with its upload.
  const enqueue = useCallback(
    (queued: UploadItem[], target: UploadTarget) => {
      if (!queued.length) return queued;
      const batch = transferStore.enqueue(
        queued.map((item) => ({ file: item.file })),
        {
          spaceId: "",
          spaceKind: "private",
          folders: [],
          parentId: "",
          label: `相册 · ${target.label}`,
          destination: photoDestination(target.libraryId),
        },
      );
      if (announces) claims.current.set(batch, { keys: queued.map((item) => item.key), ...claimBatch(batch) });
      // The queue keeps the batch in the order it was given.
      const keys = transferStore
        .getSnapshot()
        .uploads.filter((upload) => upload.batch === batch)
        .map((upload) => upload.key);
      return queued.map((item, index): UploadItem => {
        started.current.add(item.key);
        const sent = { ...item, uploadKey: keys[index], state: "uploading" as const, progress: 0, error: undefined };
        follow(sent, keys[index]);
        return sent;
      });
    },
    [follow, announces],
  );

  const add = useCallback(
    (files: File[], target: UploadTarget) => {
      const batch = `photos-${Date.now().toString(36)}-${counter.current + 1}`;
      const added = groupPhotoUploads(files).map(({ file, motion, video, error: pairError }): UploadItem => {
        const key = `upload-${++counter.current}`;
        const error = pairError ?? refusal(file, motion, video);
        // A refused file is listed in the transfer center as failed; a pair
        // as queued here.
        if (error || motion) {
          const handle = transferStore.trackExternal(
            {
              key: `photos-${key}`,
              app: "photos",
              name: file.name,
              size: file.size + (motion?.size ?? 0),
              label: `相册 · ${target.label}`,
              batch,
            },
            { queued: !error },
          );
          if (error) handle.fail(error);
          tracked.current.set(key, handle);
        }
        return {
          key,
          batch,
          name: file.name,
          file,
          motion,
          video,
          target,
          // A video plays its first frame from the file; a photo waits for its
          // small copy.
          url: video ? URL.createObjectURL(file) : "",
          aspect: video ? 16 / 9 : 4 / 3,
          progress: 0,
          state: error ? "failed" : "waiting",
          error,
          rejected: Boolean(error),
        };
      });
      const sendable = added.filter((item) => !item.rejected);
      if (sendable.length) {
        const fresh = unsettled.current === 0;
        if (fresh) members.current.clear();
        for (const item of sendable) members.current.add(item.key);
        unsettled.current += sendable.length;
        const video = sendable.some((item) => item.video);
        setRun((current) =>
          fresh
            ? { total: sendable.length, done: 0, video }
            : { ...current, total: current.total + sendable.length, video: current.video || video },
        );
      }
      for (const item of added) {
        live.current.add(item.key);
        if (item.video) videos.current.add(item.key);
      }
      const sent = new Map(
        enqueue(
          sendable.filter((item) => !item.motion),
          target,
        ).map((item) => [item.key, item]),
      );
      const listed = added.map((item) => sent.get(item.key) ?? item);
      setItems((current) => [...listed, ...current]);
      for (const item of listed) {
        // The grid lays a preview out by its shape once the browser knows it;
        // a video it cannot decode keeps a landscape frame.
        if (item.video) {
          const probe = document.createElement("video");
          probe.preload = "metadata";
          probe.onloadedmetadata = () => {
            if (probe.videoWidth && probe.videoHeight)
              update(item.key, { aspect: probe.videoWidth / probe.videoHeight });
            probe.removeAttribute("src");
          };
          probe.src = item.url;
          continue;
        }
        // A refused photo still shows which one it was, unless it is too big
        // to decode safely on a phone.
        if (item.file.size > maxBytes) continue;
        void previewOf(item.file, () => live.current.has(item.key)).then(({ url, aspect }) => {
          if (!live.current.has(item.key)) {
            if (url) URL.revokeObjectURL(url);
            return;
          }
          if (url || aspect) update(item.key, { ...(url && { url }), ...(aspect && { aspect }) });
        });
      }
    },
    [update, enqueue],
  );

  useEffect(() => {
    const active = items.filter((item) => item.state === "uploading" && !item.uploadKey).length;
    // Newest first in the list, so the oldest waiting pairs go first.
    const ready = items
      .filter((item) => item.state === "waiting" && !started.current.has(item.key))
      .reverse()
      .slice(0, Math.max(0, parallel - active));
    for (const item of ready) {
      started.current.add(item.key);
      update(item.key, { state: "uploading", progress: 0 });
      const handle = tracked.current.get(item.key);
      handle?.start();
      void (async () => {
        let made = item.unplaced && item.assetId ? { id: item.assetId, liveVideoMissing: item.liveStill } : undefined;
        try {
          let shown = 0;
          const onProgress = (progress: number) => {
            const now = performance.now();
            if (now - shown < progressEvery && progress < 1) return;
            shown = now;
            update(item.key, { progress });
            handle?.progress(progress);
          };
          if (!made) {
            const result = await uploadPhoto(item.target.libraryId, item.file, onProgress, undefined, item.motion);
            if ("completed" in result) {
              update(item.key, { state: "done", progress: 1, completed: result.completed.length });
              handle?.done();
              finish(true);
              return;
            }
            made = { id: result.id, liveVideoMissing: result.liveVideoMissing };
          }
          if (item.target.albumId) await addToAlbum(item.target.albumId, made.id);
          update(item.key, {
            state: "done",
            progress: 1,
            liveStill: made.liveVideoMissing,
            assetId: made.id,
            unplaced: undefined,
          });
          handle?.done();
          finish(true);
        } catch (caught) {
          started.current.delete(item.key);
          // A pair the library took is not sent again: a retry only adds it
          // to the album.
          update(item.key, {
            state: "failed",
            error: messageOf(caught),
            ...(made && { assetId: made.id, liveStill: made.liveVideoMissing, unplaced: true }),
          });
          handle?.fail(messageOf(caught));
          finish(false);
        }
      })();
    }
    const busy = new Set<string>();
    for (const item of items) {
      if (item.state === "waiting" || item.state === "uploading") busy.add(item.batch);
    }
    const finished: UploadItem[] = [];
    for (const [batch, files] of dropped.current) {
      if (busy.has(batch)) continue;
      for (const item of files.values()) finished.push(item);
      dropped.current.delete(batch);
    }
    for (const item of items) {
      if (item.state === "done" && !busy.has(item.batch) && !settled.current.has(item.key)) finished.push(item);
    }
    if (finished.length) {
      for (const item of finished) settled.current.add(item.key);
      const kept = finished.filter((item) => item.completed === undefined);
      const targets = new Map(
        kept.map((item) => [`${item.target.libraryId}/${item.target.albumId ?? ""}`, item.target]),
      );
      const videos = kept.filter((item) => item.video).length;
      const seen = onSettled({
        targets: [...targets.values()],
        photos: kept.length - videos,
        videos,
        completed: finished.reduce((sum, item) => sum + (item.completed ?? 0), 0),
        liveStills: kept.filter((item) => item.liveStill).length,
        locationsRemoved: kept.filter((item) => item.locationRemoved).length,
      });
      // A batch with files that are in has been told of, here or, when this
      // window could not be seen, by the desktop, as nothing is left to send.
      // Its canceled files (failed here) have nothing to tell, and a failure
      // is the desktop's to tell either way. A batch with no file in keeps
      // its claim, for a retry.
      for (const [batch, claim] of claims.current)
        if (claim.keys.some((key) => settled.current.has(key))) {
          if (seen === false) claim.release();
          else claim.told();
          claims.current.delete(batch);
        }
    }
  }, [items, update, onSettled, finish]);

  const remove = useCallback(
    (keep: (item: UploadItem) => boolean) =>
      setItems((current) => {
        for (const item of current) {
          if (keep(item)) continue;
          if (item.state === "done" && !settled.current.has(item.key)) {
            const files = dropped.current.get(item.batch) ?? new Map<string, UploadItem>();
            files.set(item.key, item);
            dropped.current.set(item.batch, files);
          }
          live.current.delete(item.key);
          videos.current.delete(item.key);
          if (item.url) URL.revokeObjectURL(item.url);
        }
        return current.filter(keep);
      }),
    [],
  );
  const prune = useCallback(() => remove((item) => item.state !== "done"), [remove]);
  const clear = useCallback(() => remove((item) => item.state === "waiting" || item.state === "uploading"), [remove]);
  // retry sends a failed file again: one the queue still holds where it
  // stopped, one the library could not add from the beginning. Its follower
  // counts it in the run once the queue sends it again.
  const retry = useCallback(
    (key: string) => {
      const item = items.find((candidate) => candidate.key === key);
      if (!item?.uploadKey) {
        rejoin(key);
        update(key, { state: "waiting", error: undefined, progress: 0 });
        return;
      }
      const upload = transferStore.getSnapshot().uploads.find((candidate) => candidate.key === item.uploadKey);
      if (upload && (upload.phase === "failed" || upload.phase === "canceled")) {
        transferStore.retry(upload.key);
        return;
      }
      rejoin(key);
      const [sent] = enqueue([item], item.target);
      update(key, sent);
    },
    [items, update, enqueue, rejoin],
  );
  const release = useEffectEvent(() => {
    live.current.clear();
    for (const item of items) {
      if (item.url) URL.revokeObjectURL(item.url);
      // Pairs wait in the photo window: those not started stay unsent.
      if (item.state === "waiting" && !item.uploadKey) tracked.current.get(item.key)?.cancel("相册窗口已关闭，未上传");
    }
  });
  useEffect(() => () => release(), []);
  const { uploads } = useTransfers();
  const shown = useMemo(() => {
    const queued = new Map(uploads.map((upload) => [upload.key, upload]));
    return items.map((item) => (item.uploadKey ? queueView(item, queued.get(item.uploadKey)) : item));
  }, [items, uploads]);
  return { items: shown, run, add, prune, clear, retry };
}

// UploadTray summarises the queue in the corner and lists it on demand.
// reading says the page is back from a phone's picker that has yet to hand
// the files over; an iPhone may still be fetching photos kept in iCloud.
export function UploadTray({
  items,
  run,
  reading = false,
  onRetry,
  onClear,
  onStopReading,
}: {
  items: UploadItem[];
  run: UploadRun;
  reading?: boolean;
  onRetry: (key: string) => void;
  onClear: () => void;
  onStopReading?: () => void;
}) {
  const [open, setOpen] = useState(false);
  if (!items.length && !reading) return null;
  const done = items.filter((item) => item.state === "done").length;
  const failed = items.filter((item) => item.state === "failed").length;
  const busy = items.length - done - failed;
  // The count, its unit and the bar go by the run, which remembers finished
  // files a view has dropped from the list.
  const moving = items.reduce((sum, item) => sum + (item.state === "uploading" ? item.progress : 0), 0);
  const progress = run.total ? Math.min(1, (run.done + moving) / run.total) : 0;
  // Photos count in 张; with videos among them, items count in 项. The count
  // under way is the run's, so only the run's videos say 项: a video left over
  // from before, failed or refused, does not make three photos 0/3 项.
  const runUnit = run.video ? "项" : "张";
  const listUnit = items.some((item) => item.video) ? "项" : "张";
  const title = busy
    ? `正在上传 ${run.done}/${run.total} ${runUnit}`
    : reading
      ? "正在读取所选的照片和视频…"
      : failed
        ? `${failed} ${listUnit}未能上传`
        : `已上传 ${done} ${listUnit}`;
  // More files chosen while some upload: the upload keeps the title and the
  // bar, the files still on their way from the phone get a line of their own.
  const readingMore = reading && busy > 0;
  const hint = reading
    ? isIOS()
      ? "iCloud 里的照片要先下载到手机，照片多时要等一会儿"
      : "照片和视频多时要等一会儿"
    : busy && touchScreen()
      ? "上传时请停留在这个页面，不要锁屏"
      : undefined;
  return (
    <section className={`${styles.phUploadTray}${open ? " open" : ""}`} aria-label="上传队列">
      <header>
        {busy || reading ? (
          <ImageUp />
        ) : failed ? (
          <CircleAlert className={styles.failed} />
        ) : (
          <CircleCheck className={styles.done} />
        )}
        <strong>{title}</strong>
        {busy > 0 && <span className={styles.phUploadPercent}>{Math.round(progress * 100)}%</span>}
        {items.length > 0 && (
          <button type="button" aria-label={open ? "收起上传队列" : "展开上传队列"} onClick={() => setOpen(!open)}>
            {open ? <ChevronDown /> : <ChevronUp />}
          </button>
        )}
        {!busy && (
          <button
            type="button"
            aria-label="关闭上传队列"
            onClick={() => {
              onStopReading?.();
              onClear();
            }}
          >
            <X />
          </button>
        )}
      </header>
      {readingMore && <p className={styles.phUploadReading}>正在读取新选的照片和视频…</p>}
      {hint && <p className={styles.phUploadHint}>{hint}</p>}
      <div className={`${styles.phUploadBar}${reading && !busy ? ` ${styles.reading}` : ""}`}>
        <span style={{ width: reading && !busy ? undefined : `${Math.round(progress * 100)}%` }} />
      </div>
      {open && (
        <ul>
          {items.map((item) => (
            <li key={item.key} className={styles[item.state]}>
              {item.video ? (
                <span className={styles.phUploadVideo}>
                  <Film />
                </span>
              ) : item.url ? (
                <img src={item.url} alt="" />
              ) : (
                <span className={styles.phUploadVideo}>
                  <ImageUp />
                </span>
              )}
              <span>
                <strong>{item.name}</strong>
                <small>
                  {item.state === "failed"
                    ? item.error
                    : item.state === "uploading"
                      ? `${Math.round(item.progress * 100)}%`
                      : item.state === "waiting"
                        ? "等待中"
                        : item.completed !== undefined
                          ? `已为 ${item.completed} 张照片补上实况视频`
                          : item.liveStill
                            ? `已加入${item.target.label} · 实况视频未上传`
                            : `已加入${item.target.label}`}
                </small>
              </span>
              {item.state === "failed" && !item.rejected && !item.lasting && (
                <button type="button" aria-label={`重试上传 ${item.name}`} onClick={() => onRetry(item.key)}>
                  <RotateCcw />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// DropOverlay tells where files dropped on the window will go: a search
// box searches by an image dropped onto it instead.
export function DropOverlay({ target, search }: { target?: UploadTarget; search: boolean }) {
  if (search) {
    return (
      <div className={`${styles.phDrop} ${styles.search}`}>
        <div>
          <ScanSearch />
          <strong>松开以图搜图</strong>
          <span>在图库中找出与这张图片相似的照片，图片不会被保存</span>
        </div>
      </div>
    );
  }
  return (
    <div className={`${styles.phDrop}${target ? "" : ` ${styles.refused}`}`}>
      <div>
        <ImageUp />
        <strong>{target ? "松开即可上传" : "这里不能上传照片"}</strong>
        <span>{target ? `照片和视频会保存到${target.label}` : "只读查看时不能添加照片"}</span>
      </div>
    </div>
  );
}
