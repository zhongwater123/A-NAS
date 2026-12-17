import { useCallback, useEffect, useRef, useState } from "react";

import type { FileEntry, Space, Volume } from "../api.generated";
import { listVolumes } from "../settings/api";
import { transferStore } from "../transfers/store";
import { listEntries, listSpaces } from "./api";
import { onRestored } from "./changes";
import { FileFolder, messageOf } from "./model";

type ListingRevision = { spaceID: string; parentID: string; revision: number };
type VolumeReads = {
  retired: boolean;
  latest: number;
  dirty: boolean;
  deferred?: ReturnType<typeof setTimeout>;
};

const refreshDelay = 400;

// useFileListing follows the open space and folder: the spaces there are,
// the folder's entries and the data volume, each read again as it changes.
export function useFileListing() {
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [spaceID, setSpaceID] = useState("");
  const [entries, setFolderEntries] = useState<FileEntry[]>([]);
  const [volume, setVolume] = useState<Volume>();
  const [trail, setTrail] = useState<FileFolder[]>([]);
  const [phase, setPhase] = useState<"idle" | "loading" | "refreshing">("idle");
  // An operation error can clear independently of a failed directory read.
  const [error, setError] = useState("");
  const [listingError, setListingError] = useState("");
  const [spaceError, setSpaceError] = useState("");
  const [discoveringSpaces, setDiscoveringSpaces] = useState(true);
  const spaceRequest = useRef<AbortController>(null);
  const parentID = trail.at(-1)?.id ?? "";

  // A completed operation invalidates the open listing, even if its caller
  // retained reload before navigating elsewhere. The effect owns the request.
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision((value) => value + 1), []);
  const volumeReads = useRef<VolumeReads>(null);
  const refreshVolume = useCallback(async () => {
    const reads = volumeReads.current;
    if (!reads || reads.retired) return;
    const id = ++reads.latest;
    reads.dirty = false;
    clearTimeout(reads.deferred);
    reads.deferred = undefined;
    let next: Volume | undefined;
    try {
      const volumes = await listVolumes();
      next = volumes.find((item) => item.id === "volume:data") ?? volumes[0];
    } catch {
      // Capacity is unavailable. Do not block file operations on this read.
    }
    if (!reads.retired && id === reads.latest) setVolume(next);
  }, []);
  const readSpaces = useCallback(() => {
    spaceRequest.current?.abort();
    const request = new AbortController();
    spaceRequest.current = request;
    return listSpaces(request.signal)
      .then((items) => {
        if (request.signal.aborted) return;
        setSpaces(items);
      })
      .catch((caught: unknown) => {
        if (!request.signal.aborted) setSpaceError(messageOf(caught));
      })
      .finally(() => {
        if (!request.signal.aborted) setDiscoveringSpaces(false);
      });
  }, []);
  const loadSpaces = useCallback(() => {
    setDiscoveringSpaces(true);
    setSpaceError("");
    return readSpaces();
  }, [readSpaces]);
  useEffect(() => {
    const reads: VolumeReads = { retired: false, latest: 0, dirty: false };
    volumeReads.current = reads;
    void readSpaces();
    void refreshVolume();
    return () => {
      reads.retired = true;
      clearTimeout(reads.deferred);
      spaceRequest.current?.abort();
    };
  }, [readSpaces, refreshVolume]);
  // Apply discovery to the latest location, including requests from other
  // windows that arrived while the space list was in flight.
  const [previousSpaces, setPreviousSpaces] = useState(spaces);
  if (previousSpaces !== spaces) {
    setPreviousSpaces(spaces);
    if (!spaces.some((space) => space.id === spaceID)) {
      setSpaceID(spaces[0]?.id ?? "");
      setTrail([]);
    }
  }
  // Never show the previous folder's entries under the new breadcrumb.
  const [listedFor, setListedFor] = useState<ListingRevision>();
  if (listedFor?.spaceID !== spaceID || listedFor.parentID !== parentID || listedFor.revision !== revision) {
    if (listedFor?.spaceID !== spaceID || listedFor.parentID !== parentID) setFolderEntries([]);
    setListedFor({ spaceID, parentID, revision });
    setPhase(spaceID ? "loading" : "idle");
    setListingError("");
    setError("");
  }
  useEffect(() => {
    if (!spaceID) return;
    const request = new AbortController();
    const reads = volumeReads.current;
    // Navigation and explicit reloads replace this visit. Uploads and restores
    // in the space must not cancel a slow read, including the first one.
    let reading = false;
    let due = false;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;

    async function read() {
      reading = true;
      try {
        const items = await listEntries(spaceID, parentID, request.signal);
        if (!request.signal.aborted) {
          setFolderEntries(items);
          setListingError("");
        }
      } catch (caught) {
        if (!request.signal.aborted) setListingError(messageOf(caught));
      } finally {
        if (!request.signal.aborted) {
          reading = false;
          setPhase(due || deadline !== undefined ? "refreshing" : "idle");
          if (due) refresh();
        }
      }
    }

    function clearTimers() {
      clearTimeout(quiet);
      clearTimeout(deadline);
      deadline = undefined;
    }
    function refreshDirtyVolume() {
      if (reads?.dirty && !reads.retired) void refreshVolume();
    }
    function refresh() {
      if (request.signal.aborted) return;
      clearTimers();
      if (reading) {
        due = true;
        return;
      }
      due = false;
      refreshDirtyVolume();
      void read();
    }
    function arrived(spaceId: string) {
      if (spaceId !== spaceID || request.signal.aborted) return;
      if (reads) reads.dirty = true;
      if (due) return;
      // Read once after a burst, or at least schedule a read every two
      // seconds during continuous arrivals. Only one follow-up can be due.
      if (deadline === undefined) {
        deadline = setTimeout(refresh, 2000);
        setPhase((current) => (current === "loading" ? current : "refreshing"));
      }
      clearTimeout(quiet);
      quiet = setTimeout(refresh, refreshDelay);
    }
    const stopUploads = transferStore.onUploaded((target) => arrived(target.spaceId));
    const stopRestores = onRestored(arrived);
    void read();
    return () => {
      request.abort();
      stopUploads();
      stopRestores();
      clearTimers();
      // The folder's pending read is obsolete, but the local data volume
      // changes across folders. Merge any unserved update into one read.
      if (reads?.dirty && !reads.retired && reads.deferred === undefined) {
        reads.deferred = setTimeout(refreshDirtyVolume, refreshDelay);
      }
    };
  }, [spaceID, parentID, revision, refreshVolume]);

  return {
    spaces,
    spaceID,
    setSpaceID,
    entries,
    volume,
    trail,
    setTrail,
    parentID,
    loading: phase === "loading",
    listingError,
    spaceError,
    discoveringSpaces,
    error,
    setError,
    loadSpaces,
    reload,
    refreshVolume,
    // Keep the last rows visible during automatic reads. Interrupted writes
    // still need an up-to-date listing before they can continue.
    listingFresh: Boolean(spaceID) && phase === "idle" && !listingError,
  };
}
