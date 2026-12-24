// What the 剪辑中心 window's screens share (docs/specs/videocut-web-layers.md,
// step 6): the one entry the window's own components and screens/ take of
// app/shell/. A screen's own state and commands are its folder's.
export {
  type Announce,
  type Announcement,
  AnnouncementProvider,
  createAnnouncements,
  type Failure,
  failureOf,
  useAnnounce,
  useAnnouncements,
} from "./announce";
export { exampleNumber, restoreExample, sampleFiles } from "./example";
export {
  type Added,
  batchProgress,
  importingFiles,
  inspectBatch,
  keyOf,
  type LocalEntry,
  MAX_FILES,
  projectFileKey,
  type ReadState,
  type Rejection,
  useBeginWork,
  useEntryOf,
  useLocalAnswers,
  useLocalFiles,
} from "./localFiles";
export { useCatalog, useGenerate } from "./making";
export {
  downloadFilm,
  fileThumbnailURL,
  filmURL,
  frameURL,
  projectSongURL,
  proxyURL,
  releaseMedia,
  songAudioURL,
} from "./media";
export { type NasVideo, useNasImport, useNasListing, useNasPreview, useNasRead } from "./nas";
export { type Nav, NavContext, type Route, useNav } from "./nav";
export { useOffline } from "./network";
export { useNotices, type VideoCutNotice } from "./notices";
export { useObjectURL, usePreview } from "./resources";
export { ShownProvider, useShown, useWindowShown } from "./shown";
export {
  type UploadStall,
  useUpload,
  useUploadEstimate,
  useUploadingHere,
  useUploadLabel,
  useUploadStall,
} from "./uploads";
export { useWorkAnnouncements } from "./workAnnouncements";
export { isGone, Poll, type SelectionChange, staleWork, useWork, useWorks } from "./works";
