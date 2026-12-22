import { QueryClient, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { APIError } from "../api/client";
import type { FileEntry, Space, Volume } from "../api.generated";
import { listVolumes } from "../settings/api";
import { transferStore } from "../transfers/store";
import { listEntries, listSpaces } from "./api";
import { onRestored } from "./changes";
import { FileFolder, messageOf } from "./model";

type DirectoryVisit = { spaceID: string; parentID: string; canRead: boolean; number: number };
type ListingKey = readonly ["files", "directory", string, string, number, number];
type VolumeReads = {
  retired: boolean;
  latest: number;
  dirty: boolean;
  automaticDue: boolean;
  automaticActive?: number;
  deferred?: ReturnType<typeof setTimeout>;
};

const refreshDelay = 400;
const refreshLimit = 2000;
const noEntries: FileEntry[] = [];
const automaticVolumeKey = ["files", "automatic-volume"] as const;

// useFileListing follows the open space and folder: the spaces there are,
// the folder's entries and the data volume, each read again as it changes.
export function useFileListing(keepReceiptTarget = false, windowShown = true) {
  const automaticShown = useRef(windowShown);
  const visibilityChanged = useRef<(shown: boolean) => void>(undefined);
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [spaceID, setSpaceID] = useState("");
  const [volume, setVolume] = useState<Volume>();
  const [trail, setTrail] = useState<FileFolder[]>([]);
  // An operation error can clear independently of a failed directory read.
  const [error, setError] = useState("");
  const [spaceError, setSpaceError] = useState("");
  const [discoveringSpaces, setDiscoveringSpaces] = useState(true);
  const spaceRequest = useRef<AbortController>(null);
  const volumeRequest = useRef<AbortController>(null);
  const parentID = trail.at(-1)?.id ?? "";
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            retry: false,
            gcTime: 0,
            staleTime: Infinity,
            refetchOnWindowFocus: false,
            refetchOnReconnect: false,
            networkMode: "always",
          },
        },
      }),
  );

  // An operation may retain reload across navigation, or ask for a new
  // location during render. This only marks a revision; Query reads after commit.
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision((value) => value + 1), []);
  const volumeReads = useRef<VolumeReads>(null);
  const capacityScope = useRef({ spaceID });
  const refreshVolume = useCallback(async () => {
    const reads = volumeReads.current;
    if (!reads || reads.retired) return;
    const id = ++reads.latest;
    reads.dirty = false;
    reads.automaticDue = false;
    clearTimeout(reads.deferred);
    reads.deferred = undefined;
    // A newer explicit read supersedes this one: cancel its request too.
    volumeRequest.current?.abort();
    const request = new AbortController();
    volumeRequest.current = request;
    let next: Volume | undefined;
    try {
      const volumes = await listVolumes(request.signal);
      next = volumes.find((item) => item.id === "volume:data") ?? volumes[0];
    } catch {
      // Capacity is unavailable. Do not block file operations on this read.
    }
    if (!reads.retired && id === reads.latest) setVolume(next);
  }, []);
  const refreshAutomaticVolume = useCallback(
    function run(reads: VolumeReads) {
      if (
        reads.retired ||
        volumeReads.current !== reads ||
        !reads.automaticDue ||
        !automaticShown.current ||
        client.getQueryState(automaticVolumeKey)?.fetchStatus === "fetching"
      )
        return;

      const scope = capacityScope.current;
      const id = ++reads.latest;
      reads.automaticActive = id;
      reads.dirty = false;
      reads.automaticDue = false;
      clearTimeout(reads.deferred);
      reads.deferred = undefined;
      const apply = (next: Volume | undefined) => {
        if (reads.automaticActive === id) reads.automaticActive = undefined;
        if (!reads.retired && id === reads.latest && scope === capacityScope.current) setVolume(next);
      };
      void client
        .fetchQuery({
          queryKey: automaticVolumeKey,
          staleTime: 0,
          queryFn: async () => {
            const volumes = await listVolumes();
            return volumes.find((item) => item.id === "volume:data") ?? volumes[0] ?? null;
          },
        })
        .then(
          (next) => apply(next ?? undefined),
          () => apply(undefined),
        )
        .finally(() => {
          // Only a notification whose timer has elapsed can owe a follow-up.
          run(reads);
        });
    },
    [client],
  );
  useLayoutEffect(() => {
    automaticShown.current = windowShown;
  }, [windowShown]);
  useLayoutEffect(() => {
    if (capacityScope.current.spaceID === spaceID) return;
    const scope = { spaceID };
    capacityScope.current = scope;
    const reads = volumeReads.current;
    if (!reads || reads.retired) return;
    // Keep capacity work already owed: the data volume is shared. The old
    // reply and timers cannot publish in the new space's visit.
    // The prior visit may have issued its sole GET already. Re-own that
    // obligation unless a later explicit read has already superseded it.
    reads.dirty ||= reads.automaticDue || reads.automaticActive === reads.latest;
    reads.automaticDue = false;
    clearTimeout(reads.deferred);
    reads.deferred = reads.dirty
      ? setTimeout(() => {
          if (reads.retired || volumeReads.current !== reads || capacityScope.current !== scope) return;
          reads.deferred = undefined;
          if (!reads.dirty) return;
          reads.automaticDue = true;
          refreshAutomaticVolume(reads);
        }, refreshDelay)
      : undefined;
  }, [refreshAutomaticVolume, spaceID]);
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
    const reads: VolumeReads = { retired: false, latest: 0, dirty: false, automaticDue: false };
    volumeReads.current = reads;
    void readSpaces();
    void refreshVolume();
    return () => {
      reads.retired = true;
      clearTimeout(reads.deferred);
      spaceRequest.current?.abort();
      volumeRequest.current?.abort();
    };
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
  // A directory reached again is another visit, even when its IDs match an
  // unfinished earlier visit. Manual reload uses a fresh key too, so it can
  // replace a cold request rather than joining it. A receipt target that
  // becomes unreadable, or readable, starts over without its earlier rows.
  const [visit, setVisit] = useState<DirectoryVisit>({ spaceID, parentID, canRead, number: 0 });
  const visitNumber =
    visit.number + Number(visit.spaceID !== spaceID || visit.parentID !== parentID || visit.canRead !== canRead);
  if (visitNumber !== visit.number) setVisit({ spaceID, parentID, canRead, number: visitNumber });
  const queryKey = useMemo<ListingKey>(
    () => ["files", "directory", spaceID, parentID, visitNumber, revision],
    [spaceID, parentID, visitNumber, revision],
  );
  const listing = useQuery(
    {
      queryKey,
      enabled: canRead,
      queryFn: async ({ signal }) => {
        // Never send an abandoned render/StrictMode visit.
        await Promise.resolve();
        signal.throwIfAborted();
        return listEntries(spaceID, parentID, signal);
      },
    },
    client,
  );

  const [operationKey, setOperationKey] = useState(queryKey);
  if (operationKey !== queryKey) {
    setOperationKey(queryKey);
    setError("");
  }
  // Query holds the current read. Retain only the last displayed rows for
  // this same visit so a manual replacement can fail without an empty list.
  const [shown, setShown] = useState<{ visit: number; entries: FileEntry[] }>();
  if (listing.data && (shown?.visit !== visitNumber || shown.entries !== listing.data))
    setShown({ visit: visitNumber, entries: listing.data });
  else if (shown && shown.visit !== visitNumber) setShown(undefined);
  const entries = listing.data ?? (shown?.visit === visitNumber ? shown.entries : noEntries);
  // On a background retry with no successful rows yet, Query clears the
  // error while fetching. Keep its visible explanation until it succeeds.
  const [lastFailure, setLastFailure] = useState<{ key: ListingKey; error: Error }>();
  if (listing.error && (lastFailure?.key !== queryKey || lastFailure.error !== listing.error))
    setLastFailure({ key: queryKey, error: listing.error });
  else if (lastFailure && (lastFailure.key !== queryKey || listing.isSuccess)) setLastFailure(undefined);
  const failed = listing.error ?? (listing.isFetching && lastFailure?.key === queryKey ? lastFailure.error : undefined);
  const listingError = failed ? messageOf(failed) : "";
  // An explicit refusal lasts for this directory visit; a retry or another
  // transient failure is not evidence the cached rows are actionable again.
  // Only a successful read in the same visit lifts it. Each refusal advances
  // the epoch so a confirmation opened before it stays retired.
  const [denial, setDenial] = useState<{ visit: number; epoch: number; error?: Error }>({
    visit: visitNumber,
    epoch: 0,
  });
  const refused =
    listing.error instanceof APIError && (listing.error.status === 403 || listing.error.status === 404)
      ? listing.error
      : undefined;
  if (refused && denial.error !== refused) setDenial({ visit: visitNumber, epoch: denial.epoch + 1, error: refused });
  else if (denial.error && (denial.visit !== visitNumber || listing.isSuccess))
    setDenial({ visit: visitNumber, epoch: denial.epoch });
  const listingUnavailable = Boolean(refused ?? (denial.error && denial.visit === visitNumber && !listing.isSuccess));

  const [pendingNotice, setPendingNotice] = useState<ListingKey>();
  useLayoutEffect(() => {
    if (!spaceID) return;
    const watched = client.getQueryCache().find({ queryKey, exact: true });
    if (!watched) return;
    let retired = false;
    const scope = capacityScope.current;
    let due = false;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;

    function clearTimers() {
      clearTimeout(quiet);
      clearTimeout(deadline);
      deadline = undefined;
    }
    function refreshDirtyVolume(reads = volumeReads.current) {
      if (!reads?.dirty || reads.retired || volumeReads.current !== reads || capacityScope.current !== scope) return;
      reads.automaticDue = true;
      refreshAutomaticVolume(reads);
    }
    function flush() {
      if (retired || !automaticShown.current || !due || client.getQueryState(queryKey)?.fetchStatus !== "idle") return;
      due = false;
      refreshDirtyVolume();
      void client.refetchQueries({ queryKey, exact: true }, { cancelRefetch: false });
    }
    function refresh() {
      clearTimers();
      due = true;
      flush();
    }
    function arrived(spaceId: string) {
      if (spaceId !== spaceID || retired) return;
      const reads = volumeReads.current;
      if (reads) reads.dirty = true;
      if (due) return;
      if (!automaticShown.current) {
        clearTimers();
        due = true;
        setPendingNotice(queryKey);
        return;
      }
      // Only the upload/restore notification policy is coalesced here.
      // Query supplies request status and owns every actual read.
      if (deadline === undefined) {
        deadline = setTimeout(refresh, refreshLimit);
        setPendingNotice(queryKey);
      }
      clearTimeout(quiet);
      quiet = setTimeout(refresh, refreshDelay);
    }

    const stopSettled = client.getQueryCache().subscribe((event) => {
      if (
        retired ||
        event.type !== "updated" ||
        event.query.queryHash !== watched.queryHash ||
        event.query.state.fetchStatus !== "idle"
      )
        return;
      // Do not start a follow-up inside the previous Query's settle dispatch.
      if (due) queueMicrotask(flush);
      else if (deadline === undefined) setPendingNotice((current) => (current === queryKey ? undefined : current));
    });
    function visibility(shown: boolean) {
      if (shown) flush();
      else if (deadline !== undefined) {
        clearTimers();
        due = true;
      }
    }
    visibilityChanged.current = visibility;
    const stopUploads = transferStore.onUploaded((target) => arrived(target.spaceId));
    const stopRestores = onRestored(arrived);
    return () => {
      retired = true;
      if (visibilityChanged.current === visibility) visibilityChanged.current = undefined;
      stopSettled();
      stopUploads();
      stopRestores();
      clearTimers();
      // The folder is obsolete; the shared capacity read isn't.
      const reads = volumeReads.current;
      if (reads?.dirty && !reads.retired && reads.deferred === undefined)
        reads.deferred = setTimeout(() => refreshDirtyVolume(reads), refreshDelay);
    };
  }, [client, queryKey, refreshAutomaticVolume, spaceID]);
  useLayoutEffect(() => {
    visibilityChanged.current?.(windowShown);
    // A previously retired folder can still owe a shared capacity read.
    const reads = volumeReads.current;
    if (windowShown && reads) refreshAutomaticVolume(reads);
  }, [refreshAutomaticVolume, windowShown]);
  return {
    spaces,
    spaceID,
    setSpaceID,
    entries,
    volume,
    trail,
    setTrail,
    parentID,
    loading: (canRead && !listing.isFetched) || (keepReceiptTarget && discoveringSpaces),
    receiptSpaceMissing,
    listingError,
    listingUnavailable,
    listingDenialEpoch: denial.epoch,
    spaceError,
    discoveringSpaces,
    error,
    setError,
    loadSpaces,
    reload,
    refreshVolume,
    // Keep the last rows visible during automatic reads. Interrupted writes
    // still need an up-to-date listing before they can continue.
    listingFresh: canRead && listing.isSuccess && !listing.isFetching && pendingNotice !== queryKey,
  };
}
