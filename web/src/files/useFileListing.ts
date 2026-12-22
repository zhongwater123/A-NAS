import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";

import type { FileEntry, Space, Volume } from "../api.generated";
import { listVolumes } from "../settings/api";
import { transferStore } from "../transfers/store";
import { listEntries, listSpaces } from "./api";
import { onRestored } from "./changes";
import { FileFolder, messageOf } from "./model";

type ListingRevision = { spaceID: string; parentID: string; revision: number; canRead: boolean };

// useFileListing follows the open space and folder: the spaces there are,
// the folder's entries and the data volume, each read again as it changes.
export function useFileListing(keepReceiptTarget = false) {
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [spaceID, setSpaceID] = useState("");
  const [entries, setFolderEntries] = useState<FileEntry[]>([]);
  const [volume, setVolume] = useState<Volume>();
  const [trail, setTrail] = useState<FileFolder[]>([]);
  const [loading, setLoading] = useState(false);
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
  const refreshVolume = useCallback(
    () =>
      listVolumes()
        .then((volumes) => setVolume(volumes.find((item) => item.id === "volume:data") ?? volumes[0]))
        .catch(() => setVolume(undefined)),
    [],
  );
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
    void readSpaces();
    void refreshVolume();
    return () => spaceRequest.current?.abort();
  }, [readSpaces, refreshVolume]);
  // Apply discovery to the latest location, including requests from other
  // windows that arrived while the space list was in flight.
  const [previousSpaces, setPreviousSpaces] = useState(spaces);
  // Leaving a receipt check also ends its hold on a space that is not there;
  // while the list is still being read, its answer decides.
  const [heldTarget, setHeldTarget] = useState(keepReceiptTarget);
  const released = heldTarget && !keepReceiptTarget && !discoveringSpaces && !spaceError;
  if (heldTarget !== keepReceiptTarget) setHeldTarget(keepReceiptTarget);
  if (previousSpaces !== spaces || released) {
    setPreviousSpaces(spaces);
    if (!keepReceiptTarget && !spaces.some((space) => space.id === spaceID)) {
      setSpaceID(spaces[0]?.id ?? "");
      setTrail([]);
    }
  }
  const receiptSpaceMissing =
    keepReceiptTarget && !discoveringSpaces && !spaceError && !spaces.some((space) => space.id === spaceID);
  const canRead =
    Boolean(spaceID) && (!keepReceiptTarget || (!discoveringSpaces && !spaceError && !receiptSpaceMissing));
  // Never show the previous folder's entries under the new breadcrumb.
  const [listedFor, setListedFor] = useState<ListingRevision>();
  if (
    listedFor?.spaceID !== spaceID ||
    listedFor.parentID !== parentID ||
    listedFor.revision !== revision ||
    listedFor.canRead !== canRead
  ) {
    if (listedFor?.spaceID !== spaceID || listedFor.parentID !== parentID || !canRead) setFolderEntries([]);
    setListedFor({ spaceID, parentID, revision, canRead });
    setLoading(canRead);
    setListingError("");
    setError("");
  }
  useEffect(() => {
    if (!canRead) return;
    const request = new AbortController();
    void listEntries(spaceID, parentID, request.signal)
      .then((items) => {
        if (!request.signal.aborted) {
          setFolderEntries(items);
          setListingError("");
        }
      })
      .catch((caught: unknown) => {
        if (!request.signal.aborted) setListingError(messageOf(caught));
      })
      .finally(() => {
        if (!request.signal.aborted) setLoading(false);
      });
    return () => request.abort();
  }, [spaceID, parentID, revision, canRead]);
  // Files uploaded into this space, and those 回收站 or 备份中心 puts back,
  // show up without a manual refresh; one read follows a run of them.
  const arrivedHere = useEffectEvent((spaceId: string) => spaceId === spaceID);
  const refreshHere = useEffectEvent(() => {
    reload();
    void refreshVolume();
  });
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arrived = (spaceId: string) => {
      if (!arrivedHere(spaceId)) return;
      clearTimeout(timer);
      timer = setTimeout(() => refreshHere(), 400);
    };
    const stopUploads = transferStore.onUploaded((target) => arrived(target.spaceId));
    const stopRestores = onRestored(arrived);
    return () => {
      stopUploads();
      stopRestores();
      clearTimeout(timer);
    };
  }, []);

  return {
    spaces,
    spaceID,
    setSpaceID,
    entries,
    volume,
    trail,
    setTrail,
    parentID,
    loading: loading || (keepReceiptTarget && discoveringSpaces),
    receiptSpaceMissing,
    listingError,
    spaceError,
    discoveringSpaces,
    error,
    setError,
    loadSpaces,
    reload,
    refreshVolume,
    // Existing rows can survive a failed reload. They are not a fresh listing.
    listingFresh: canRead && !loading && !listingError,
  };
}
