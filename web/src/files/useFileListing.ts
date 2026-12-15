import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";

import type { FileEntry, Space, Volume } from "../api.generated";
import { listVolumes } from "../settings/api";
import { transferStore } from "../transfers/store";
import { listEntries, listSpaces } from "./api";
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
  const [error, setError] = useState("");
  const [listingError, setListingError] = useState("");
  const [spaceError, setSpaceError] = useState("");
  const [discoveringSpaces, setDiscoveringSpaces] = useState(true);
  const spaceRequest = useRef<AbortController>(null);
  const parentID = trail.at(-1)?.id ?? "";

  // A completed operation invalidates the open listing, even if its caller
  // retained reload before navigating elsewhere. The effect owns the request.
  const [revision, setRevision] = useState(0);
  const [lastSuccessfulListing, setLastSuccessfulListing] = useState<ListingRevision>();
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
        setSpaceID((current) => (items.some((space) => space.id === current) ? current : (items[0]?.id ?? "")));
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
  // Never show the previous folder's entries under the new breadcrumb.
  const [listedFor, setListedFor] = useState<ListingRevision>();
  if (listedFor?.spaceID !== spaceID || listedFor.parentID !== parentID || listedFor.revision !== revision) {
    if (listedFor?.spaceID !== spaceID || listedFor.parentID !== parentID) setFolderEntries([]);
    // Returning to a folder can start a new read at the same revision.
    setLastSuccessfulListing(undefined);
    setListedFor({ spaceID, parentID, revision });
    setLoading(Boolean(spaceID));
    setListingError("");
    setError("");
  }
  useEffect(() => {
    const setEntries = (items: FileEntry[]) => {
      setFolderEntries(items);
      setLastSuccessfulListing({ spaceID, parentID, revision });
    };
    if (!spaceID) return;
    const request = new AbortController();
    void listEntries(spaceID, parentID, request.signal)
      .then((items) => {
        if (!request.signal.aborted) {
          setEntries(items);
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
  }, [spaceID, parentID, revision]);
  // Files uploaded into this space show up without a manual refresh.
  const uploadedHere = useEffectEvent((spaceId: string) => spaceId === spaceID);
  const refreshHere = useEffectEvent(() => {
    reload();
    void refreshVolume();
  });
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = transferStore.onUploaded((target) => {
      if (!uploadedHere(target.spaceId)) return;
      clearTimeout(timer);
      timer = setTimeout(() => refreshHere(), 400);
    });
    return () => {
      stop();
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
    spaceError,
    discoveringSpaces,
    error,
    setError,
    loadSpaces,
    reload,
    refreshVolume,
    // Existing rows can survive a failed reload. They are not a fresh listing.
    listingFresh:
      lastSuccessfulListing?.spaceID === spaceID &&
      lastSuccessfulListing.parentID === parentID &&
      lastSuccessfulListing.revision === revision,
  };
}
