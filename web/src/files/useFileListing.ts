import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";

import { APIError } from "../api/client";
import type { FileEntry, Space, Volume } from "../api.generated";
import { listVolumes } from "../settings/api";
import { transferStore } from "../transfers/store";
import { listEntries, listSpaces } from "./api";
import { onRestored } from "./changes";
import { FileFolder, messageOf } from "./model";

type ListingRevision = { spaceID: string; parentID: string; revision: number };

// useFileListing follows the open space and folder: the spaces there are,
// the folder's entries and the data volume, each read again as it changes.
export function useFileListing() {
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [spaceID, setSpaceID] = useState("");
  const [entries, setFolderEntries] = useState<FileEntry[]>([]);
  const [volume, setVolume] = useState<Volume>();
  const [trail, setTrail] = useState<FileFolder[]>([]);
  const [loading, setLoading] = useState(false);
  // An operation error can clear independently of a failed directory read.
  const [error, setError] = useState("");
  const [listingError, setListingError] = useState("");
  // An explicit refusal lasts for this directory visit; a retry or another
  // transient failure is not evidence the cached rows are actionable again.
  const [denial, setDenial] = useState({ unavailable: false, epoch: 0 });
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
    if (listedFor?.spaceID !== spaceID || listedFor.parentID !== parentID) {
      setFolderEntries([]);
      setDenial((current) => (current.unavailable ? { ...current, unavailable: false } : current));
    }
    setListedFor({ spaceID, parentID, revision });
    setLoading(Boolean(spaceID));
    setListingError("");
    setError("");
  }
  // Retire the old directory read as soon as the new visit commits.
  useLayoutEffect(() => {
    if (!spaceID) return;
    const request = new AbortController();
    void listEntries(spaceID, parentID, request.signal)
      .then((items) => {
        if (!request.signal.aborted) {
          setFolderEntries(items);
          setListingError("");
          setDenial((current) => (current.unavailable ? { ...current, unavailable: false } : current));
        }
      })
      .catch((caught: unknown) => {
        if (request.signal.aborted) return;
        setListingError(messageOf(caught));
        if (caught instanceof APIError && (caught.status === 403 || caught.status === 404))
          setDenial((current) => ({ unavailable: true, epoch: current.epoch + 1 }));
      })
      .finally(() => {
        if (!request.signal.aborted) setLoading(false);
      });
    return () => request.abort();
  }, [spaceID, parentID, revision]);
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
    loading,
    listingError,
    listingUnavailable: denial.unavailable,
    listingDenialEpoch: denial.epoch,
    spaceError,
    discoveringSpaces,
    error,
    setError,
    loadSpaces,
    reload,
    refreshVolume,
    // Existing rows can survive a failed reload. They are not a fresh listing.
    listingFresh: Boolean(spaceID) && !loading && !listingError,
  };
}
