import { type Dispatch, type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { chooseFiles } from "../lib/pickedFiles";
import { touchScreen } from "../lib/touch";
import type { useToasts } from "../ui/feedback";
import type { PhotoLibrary } from "./api";
import {
  type Caller,
  canEditAlbum,
  libraryName,
  libraryOf,
  liveVideoHint,
  locationRemovedHint,
  type Place,
  placeLibrary,
} from "./model";
import { type UploadSummary, type UploadTarget, useUploads } from "./uploads";

// How long the page waits, once back from the picker, for the files or a
// cancel before it stops saying it is reading: an iPhone keeps its picker up
// until the files are ready, so they follow at once, and a browser without the
// cancel event never says the pick was cancelled.
export const readingGivesUpAfter = 10_000;
// How long after the picker opens a return to the page still counts as coming
// back from it. A browser without the cancel event, with a popover put away
// without the page losing focus or hiding (an iPad below iPadOS 16.4), never
// says the pick is over; the next return from another app would otherwise show
// the tray reading for nothing.
export const pickerWatchedFor = 2 * 60_000;

interface Options {
  place?: Place;
  caller: Caller;
  mine?: PhotoLibrary;
  viewingLibrary?: PhotoLibrary;
  toast: ReturnType<typeof useToasts>["toast"];
  // visible says whether a toast shown now can be seen (useToasts).
  visible: () => boolean;
  setRefreshKey: Dispatch<SetStateAction<number>>;
  setAlbumsKey: Dispatch<SetStateAction<number>>;
}

// usePlaceUploads sends files to the place shown: where they go, the uploads
// themselves, the photos still on their way into the timeline, and a file
// chooser for more.
export function usePlaceUploads({
  place,
  caller,
  mine,
  viewingLibrary,
  toast,
  visible,
  setRefreshKey,
  setAlbumsKey,
}: Options) {
  // Uploads go to the album or library shown, else to the caller's library.
  const uploadTarget = useMemo((): UploadTarget | undefined => {
    if (!place) return undefined;
    if (place.kind === "album") {
      const library = libraryOf(caller, place.libraryId);
      if (!library || library.viewing) return undefined;
      if (canEditAlbum(caller, place.album))
        return { libraryId: place.libraryId, albumId: place.album.id, label: `相册“${place.album.name}”` };
      return { libraryId: place.libraryId, label: libraryName(caller, library) };
    }
    const library = libraryOf(caller, placeLibrary(place)) ?? (viewingLibrary ? undefined : mine);
    if (!library || library.viewing) return undefined;
    return { libraryId: library.id, label: libraryName(caller, library) };
  }, [place, caller, mine, viewingLibrary]);

  const uploads = useUploads(
    useCallback(
      ({ targets, photos, videos, completed, liveStills, locationsRemoved }: UploadSummary) => {
        setRefreshKey((value) => value + 1);
        setAlbumsKey((value) => value + 1);
        const kept = photos && videos ? "照片和视频" : videos ? "视频" : "照片";
        const done = [
          photos || videos ? `${kept}已保存到${targets.map((target) => target.label).join("、")}` : "",
          completed ? `已为 ${completed} 张照片补上实况视频` : "",
        ]
          .filter(Boolean)
          .join("；");
        const notes = [
          liveStills ? { text: `其中 ${liveStills} 张实况照片只收到了静态画面`, hint: liveVideoHint } : undefined,
          locationsRemoved
            ? { text: `其中 ${locationsRemoved} 张照片的拍摄位置可能已在上传前移除`, hint: locationRemovedHint }
            : undefined,
        ].filter((note) => note !== undefined);
        if (notes.length)
          toast({
            text: [done, ...notes.map((note) => note.text)].join("；"),
            details: notes.map((note) => note.hint),
            detailsLabel: notes.length > 1 ? "查看说明" : locationsRemoved ? "如何保留位置" : "怎么补上",
          });
        else if (done) toast({ text: done });
        return visible();
      },
      [toast, visible, setRefreshKey, setAlbumsKey],
    ),
    { announces: true },
  );
  // Uploading photos and videos show in the timeline at once.
  const pending = useMemo(
    () =>
      place?.kind === "timeline"
        ? uploads.items.filter(
            (item) => item.target.libraryId === place.libraryId && !item.target.albumId && !item.rejected,
          )
        : [],
    [uploads.items, place],
  );
  // Previews of finished uploads stay until the timeline shows the photos.
  const { items: uploadItems, prune: pruneUploads } = uploads;
  useEffect(() => {
    if (place?.kind !== "timeline" && uploadItems.some((item) => item.state === "done")) pruneUploads();
  }, [uploadItems, place, pruneUploads]);
  // reading: the page is back from a phone's picker (it shows again or takes
  // the focus back) and the files have not come yet. It starts only then, not
  // as the picker opens: an iPad's picker is a popover the tray would show
  // behind. A computer hands files over at once.
  const [reading, setReading] = useState(false);
  const watching = useRef<AbortController | undefined>(undefined);
  const stopReading = useCallback(() => {
    watching.current?.abort();
    watching.current = undefined;
    setReading(false);
  }, []);
  useEffect(() => () => watching.current?.abort(), []);
  const pickFiles = () => {
    stopReading();
    if (touchScreen()) {
      const watch = new AbortController();
      watching.current = watch;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const giveUp = setTimeout(() => {
        if (watching.current === watch && !timer) stopReading();
      }, pickerWatchedFor);
      watch.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        clearTimeout(giveUp);
      });
      const back = () => {
        if (document.visibilityState === "hidden" || timer) return;
        setReading(true);
        timer = setTimeout(() => {
          if (watching.current === watch) stopReading();
        }, readingGivesUpAfter);
      };
      window.addEventListener("focus", back, { signal: watch.signal });
      document.addEventListener("visibilitychange", back, { signal: watch.signal });
    }
    chooseFiles(
      {
        accept:
          "image/jpeg,image/png,image/heic,image/heif,.heic,.heif,video/*,.mov,.mp4,.m4v,.3gp,.mkv,.webm,.avi,.mts,.m2ts",
        multiple: true,
      },
      (files) => {
        if (uploadTarget) uploads.add(files, uploadTarget);
      },
      stopReading,
    );
  };

  return { uploadTarget, uploads, pending, pickFiles, reading, stopReading };
}
