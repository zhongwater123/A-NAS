import { CircleAlert, CopyPlus, FolderPlus, FolderUp, ShieldCheck, SkipForward } from "lucide-react";
import {
  FormEvent,
  DragEvent as ReactDragEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { APIError } from "../api/client";
import type { FileEntry, Space } from "../api.generated";
import { VersionsDialog } from "../backup/VersionsDialog";
import { useWindowActive } from "../desktop/windowActivation";
import { nameErrorText, nameProblem } from "../lib/fileNames";
import { carriesFiles, type PickedFile } from "../lib/pickedFiles";
import { scrollInside } from "../lib/scroll";
import { spaceLabel as kindLabel } from "../lib/spaces";
import { lastPointerWasTouch, touchScreen } from "../lib/touch";
import { displayName, usePeople } from "../people/people";
import { endViewing } from "../settings/api";
import { useShares } from "../shares/SharesProvider";
import { transferStore, type UploadTarget } from "../transfers/store";
import { useToasts } from "../ui/feedback";
import { useWindowShown } from "../ui/useWindowShown";
import { createDirectory, type FileSearchMatch, unconfirmedFileReceipt } from "./api";
import { FileContextMenu, FileContextMenuState } from "./FileContextMenu";
import { DeleteDialog, RenameDialog, type RenameError } from "./FileDialogs";
import { FileDropReview } from "./FileDropReview";
import { FileInspector } from "./FileInspector";
import { FileList } from "./FileList";
import { FileSearchResults } from "./FileSearchResults";
import { FileSidebar } from "./FileSidebar";
import { FileStatusBar } from "./FileStatusBar";
import { FileCommandBar, FileCommands, FileNavigationBar, FileOrderBar } from "./FileToolbar";
import { type FilePicker, FileUploadControl } from "./FileUploadControl";
import { FileViewer } from "./FileViewer";
import styles from "./files.module.css";
import {
  browserItem,
  duplicateFileName,
  FileBrowserItem,
  FileClipboard,
  type FileLocationIntent,
  FileResource,
  FileView,
  formatFileDate,
  isViewable,
  messageOf,
  numberedFileName,
  othersSpace,
  type PasteConflictChoice,
  personalFileResources,
  selectionCommands,
  sortedBy,
  spaceLabel,
  withPins,
} from "./model";
import { copyFile, deleteFile, moveFile } from "./mutationReceipts";
import { useDownloadPreparation } from "./useDownloadPreparation";
import { useDragReorder } from "./useDragReorder";
import { useFileListing } from "./useFileListing";
import { FileSort, fileOrderKey, isPinned, reorderFiles, sortFiles, useFileOrder } from "./useFileOrder";
import { useFolderDrop } from "./useFolderDrop";
import { usePaneWidths } from "./usePaneWidths";
import { useTextPreview } from "./useTextPreview";

type StoppedPaste = {
  spaceID: string;
  parentID: string;
  sourceID: string;
  confirmed: number;
  skipped: number;
  name: string;
  reason: string;
  // Why nothing was written: the name is taken there, or a folder was to go
  // into itself. Without it the result is unknown, as after a lost response.
  refused?: "name" | "inside" | "other";
  // A success without its receipt may have written. This item stays out of
  // the reusable batch, including in other folders, until it is acknowledged.
  receiptUnconfirmed?: true;
  // A refusal of a deliberate retry cannot settle its earlier lost reply.
  earlierResultUnconfirmed?: true;
  // The answer to this paste's earlier name conflict, which covers later ones.
  choice?: PasteConflictChoice;
};
type PasteClipboard = FileClipboard & { stops?: StoppedPaste[] };

// The server answers a taken name before it writes anything.
const nameTaken = (caught: unknown) =>
  caught instanceof APIError && caught.status === 409 && caught.code === "name_conflict";
const fileWriteRefused = (caught: unknown) =>
  caught instanceof APIError &&
  ([400, 401, 403, 404, 409, 422, 423].includes(caught.status) ||
    (caught.status === 507 && caught.code === "insufficient_storage"));
const receiptUnconfirmedText = "NAS 返回的内容不足以确认这次操作";

// Where a write stopped with its result unknown, and whether the listing
// there was up to date at the last render.
type Stopped = { spaceID: string; parentID: string; listingWasReady: boolean };
type StoppedRename = Stopped & { before: string; after: string };

// Check the entire original selection, not the visible rows that survived a
// refresh. A stable ID can now have another name or parent. Only an accepted
// directory read replaces entries here; loading and failure keep the old ones.
function changedTargets(entries: FileEntry[], targets: FileEntry[]) {
  const missing = new Map(targets.map((entry) => [entry.id, entry]));
  for (const entry of entries) {
    const target = missing.get(entry.id);
    if (!target) continue;
    if (
      target.spaceId !== entry.spaceId ||
      (target.parentId ?? "") !== (entry.parentId ?? "") ||
      target.name !== entry.name ||
      target.kind !== entry.kind
    )
      break;
    missing.delete(entry.id);
    if (!missing.size) return;
  }
  // Disarm the whole batch, including its unchanged rows. Enter or Delete
  // after focus returns to the list must not act on the remaining subset.
  return new Set(targets.map((entry) => entry.id));
}

type StoppedRemoval = Stopped & {
  confirmed: number;
  unsent: number;
  name: string;
  reason: string;
  refused: boolean;
};

// A paste looks for a free name starting from what the list shows as taken.
// The limit only ends a search that the server would refuse forever.
const maxNameTries = 100;

const enqueueDrop = (files: PickedFile[], target: UploadTarget) => {
  transferStore.enqueue(files, target);
};

interface FilePanelProps {
  userID: string;
  // A folder another window asked for; onIntentHandled hands it back once it is shown.
  intent?: FileLocationIntent;
  onIntentHandled: (handled: FileLocationIntent) => void;
  onOpenTransfers: () => void;
  onOpenPhotos: () => void;
  onOpenMedia: () => void;
  onOpenMusic: () => void;
}

export function FilePanel({
  userID,
  intent,
  onIntentHandled,
  onOpenTransfers,
  onOpenPhotos,
  onOpenMedia,
  onOpenMusic,
}: FilePanelProps) {
  const shares = useShares();
  const people = usePeople();
  // A viewed private space is named by its owner, the way they go by.
  const ownerName = (space: Space) => {
    const owner = people.byId(space.ownerUserId);
    return owner ? displayName(owner) : space.name;
  };
  const [receiptTarget, setReceiptTarget] = useState(false);
  const {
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
    listingUnavailable,
    listingDenialEpoch,
    receiptSpaceMissing,
    spaceError,
    discoveringSpaces,
    error,
    setError,
    loadSpaces,
    reload,
    refreshVolume,
    listingFresh,
  } = useFileListing(receiptTarget);
  // Nothing is written into a receipt target before its listing is read.
  // An automatic refresh of a listing already read does not hold it back.
  const unverified = receiptTarget && (loading || Boolean(listingError || spaceError || receiptSpaceMissing));
  const [query, setQuery] = useState("");
  // The search box searches every space the member sees instead of filtering
  // the open folder; the choice stays while the window is open.
  const [searchAll, setSearchAll] = useState(false);
  // revealing is the File Search match to show once its folder has loaded;
  // an empty ID only gives the list the focus.
  const revealing = useRef<{ id: string }>(undefined);
  // arrivingID is the File Search match to select when its folder opens.
  const [arrivingID, setArrivingID] = useState("");
  // Refresh asks File Search again while its results stand in for the folder.
  const [searchRevision, setSearchRevision] = useState(0);
  const [view, setView] = useState<FileView>("list");
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  // Shift keeps the last-clicked anchor even if a modifier click deselected it.
  const [selectedItemID, setSelectedItemID] = useState("");
  const [selectedItemIDs, setSelectedItemIDs] = useState<string[]>([]);
  // On a touch screen a long press starts choosing several items; taps then
  // add to or take from the selection until nothing shown is selected.
  const [longPressed, setLongPressed] = useState(false);
  const [collapsedSpaceIDs, setCollapsedSpaceIDs] = useState<string[]>([]);
  const [clipboard, setClipboard] = useState<PasteClipboard>();
  const stoppedHere = clipboard?.stops?.find((stop) => stop.spaceID === spaceID && stop.parentID === parentID);
  const quarantined = new Set(clipboard?.stops?.filter((stop) => stop.receiptUnconfirmed).map((stop) => stop.sourceID));
  const reusableClipboard =
    clipboard && quarantined.size
      ? { ...clipboard, entries: clipboard.entries.filter((entry) => !quarantined.has(entry.id)) }
      : clipboard;
  const unpasted =
    clipboard && stoppedHere
      ? clipboard.entries
          .slice(clipboard.entries.findIndex((entry) => entry.id === stoppedHere.sourceID))
          .filter((entry) => !quarantined.has(entry.id)).length
      : 0;
  const [activity, setActivity] = useState("");
  const { prepare, preparing } = useDownloadPreparation(userID);
  // What the downloads asked for during this visit to the folder came to.
  const [downloadFeedback, setDownloadFeedback] = useState<{
    unconfirmed?: boolean;
    failure?: { key: string; message: string };
  }>({});
  const [creatingDirectory, setCreatingDirectory] = useState(false);
  const { toast, element: creationToasts } = useToasts();
  const [renaming, setRenaming] = useState<FileEntry>();
  // Why the last save in the rename dialog failed.
  const [renameError, setRenameError] = useState<RenameError & { afterRequest?: true }>();
  const [stoppedRename, setStoppedRename] = useState<StoppedRename>();
  const [pendingDelete, setPendingDelete] = useState<FileEntry[]>();
  const [confirmationEpoch, setConfirmationEpoch] = useState(listingDenialEpoch);
  // History keeps the file's opening location even when a transfer opens another folder.
  const [versionsOf, setVersionsOf] = useState<{ file: FileEntry; space: Space; folders: string[] }>();
  const [failedPreviewID, setFailedPreviewID] = useState("");
  // The file the viewer shows; images and PDFs open there instead of downloading.
  const [viewingID, setViewingID] = useState("");
  const [contextMenu, setContextMenu] = useState<FileContextMenuState>();
  const [uploadMenuOpen, setUploadMenuOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [stoppedRemoval, setStoppedRemoval] = useState<StoppedRemoval>();
  const stoppedAt = <Stop extends Stopped>(stop: Stop | undefined) =>
    stop?.spaceID === spaceID && stop.parentID === parentID ? stop : undefined;
  const removalHere = stoppedAt(stoppedRemoval);
  const renameHere = stoppedAt(stoppedRename);
  const removalChanged = removalHere && removalHere.listingWasReady !== listingFresh;
  const renameChanged = renameHere && renameHere.listingWasReady !== listingFresh;
  if (removalChanged) setStoppedRemoval({ ...removalHere, listingWasReady: listingFresh });
  if (renameChanged) setStoppedRename({ ...renameHere, listingWasReady: listingFresh });
  // Selections made while the affected listing was stale are not a fresh
  // choice, even if an item still appears after the read.
  if (listingFresh && (removalChanged || renameChanged)) {
    setSelectedItemID("");
    setSelectedItemIDs([]);
  }
  const managerRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const windowShown = useWindowShown(managerRef);
  const dragDepth = useRef(0);
  const panes = usePaneWidths(managerRef, windowShown);
  const { order, save: saveOrder, storageError, scope: orderScope } = useFileOrder(userID, spaceID, parentID);
  // Returning to the same folder is a new visit, even though its listing
  // must still reflect completed writes in that folder.
  const activeVisit = useRef<{ scope: string; userID: string } | undefined>(undefined);
  useLayoutEffect(() => {
    activeVisit.current = { scope: orderScope, userID };
    return () => {
      activeVisit.current = undefined;
    };
  }, [orderScope, userID]);

  // A location change can also come from the space list when the current
  // space disappears. Only a refresh in place can retain an open viewer.
  const [previousScope, setPreviousScope] = useState(orderScope);
  const [intentBefore, setIntentBefore] = useState<FileLocationIntent>();
  const moved = previousScope !== orderScope;
  const requested = intent && intentBefore !== intent;
  if (moved) {
    setPreviousScope(orderScope);
    setViewingID("");
    setRenaming(undefined);
    setCreatingDirectory(false);
    setDownloadFeedback({});
  }
  if (intentBefore !== intent) setIntentBefore(intent);
  if (requested) {
    setReceiptTarget(intent.receiptTarget === true);
    setSpaceID(intent.spaceId);
    setTrail(intent.folders.map((folder) => ({ id: folder.id, name: folder.name })));
    reload();
  }
  if (moved || requested) {
    setQuery("");
    if (moved || !viewingID) {
      setSelectedItemID(arrivingID);
      setSelectedItemIDs(arrivingID ? [arrivingID] : []);
    }
    if (arrivingID) setArrivingID("");
    setPendingDelete(undefined);
    setContextMenu(undefined);
  }
  const intentHandled = useEffectEvent(onIntentHandled);
  useEffect(() => {
    if (intent) intentHandled(intent);
  }, [intent]);
  useEffect(() => {
    if (!pendingDelete && !renaming && !viewMenuOpen && !uploadMenuOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || activity) return;
      setPendingDelete(undefined);
      setRenaming(undefined);
      setViewMenuOpen(false);
      setUploadMenuOpen(false);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [pendingDelete, renaming, viewMenuOpen, uploadMenuOpen, activity]);
  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(undefined);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
    };
  }, [contextMenu]);
  const selectedSpace = spaces.find((space) => space.id === spaceID);
  const viewing = selectedSpace?.viewing;
  const showResources = selectedSpace?.kind === "private" && !viewing && trail.length === 0;
  const opens = touchScreen() ? "点按" : "双击";
  const browserItems = useMemo(
    () => [...(showResources ? personalFileResources : []), ...entries.map((entry) => browserItem(entry, opens))],
    [entries, opens, showResources],
  );
  // Searching changes visibility, not the folder's existing order.
  const orderedItems = useMemo(() => sortFiles(browserItems, order), [browserItems, order]);
  const normalizedQuery = query.trim().toLocaleLowerCase("zh-CN");
  // While File Search's results stand in for the folder, no item of the
  // folder is shown, so none is acted on.
  const searchingAll = searchAll && normalizedQuery !== "";
  const creatingFolder = creatingDirectory && !viewing && !searchingAll;
  const visibleItems = searchingAll
    ? []
    : orderedItems.filter((item) => `${item.name} ${item.type}`.toLocaleLowerCase("zh-CN").includes(normalizedQuery));
  // The commands, the details pane, the menus and taps act on what the list
  // shows: an item the search hides is not acted on, and comes back selected
  // when the search is cleared.
  const selectedSet = new Set(selectedItemIDs);
  // The menu is portaled outside the window and must not survive a hidden
  // frame or a refresh/search that removes its target from the visible list.
  if (
    contextMenu &&
    (!windowShown || (contextMenu.item && !visibleItems.some(({ id }) => id === contextMenu.item?.id)))
  ) {
    setContextMenu(undefined);
  }
  const selectedItems = visibleItems.filter((item) => selectedSet.has(item.id));
  const picking = longPressed && selectedItems.length > 0;
  const selectedItem = selectedItems.find((item) => item.id === selectedItemID) ?? selectedItems.at(-1);
  const selectedID = selectedItem?.id;
  const selectedEntry = selectedItem?.entry;
  // Another selected item gets another try at its preview.
  const [previewedID, setPreviewedID] = useState(selectedID);
  if (previewedID !== selectedID) {
    setPreviewedID(selectedID);
    setFailedPreviewID("");
  }
  const viewable = visibleItems.flatMap((item) =>
    item.entry?.kind === "file" && isViewable(item.name) ? [item.entry] : [],
  );
  const viewingIndex = viewable.findIndex((entry) => entry.id === viewingID);
  // A finished read can remove the preview without calling its close button.
  // A search filter or an unfinished/failed read must not retire the preview.
  if (
    viewingID &&
    viewingIndex < 0 &&
    spaceID &&
    !loading &&
    !listingError &&
    !entries.some((entry) => entry.id === viewingID && entry.kind === "file" && isViewable(entry.name))
  ) {
    setViewingID("");
  }
  const selectedSpaceLabel = selectedSpace
    ? spaceLabel(selectedSpace, ownerName(selectedSpace))
    : receiptTarget
      ? "核对目标空间"
      : kindLabel({ kind: "private" });
  const uploadTarget: UploadTarget | undefined =
    selectedSpace && !viewing && !unverified
      ? { spaceId: selectedSpace.id, spaceKind: selectedSpace.kind, parentId: parentID, folders: trail }
      : undefined;
  const pickerRef = useRef<FilePicker>(null);
  const dropDestination = [selectedSpaceLabel, ...trail.map((item) => item.name)].join(" › ");
  const dropReadError = "无法读取拖入的文件，请改用上传按钮选择";
  const dropped = useFolderDrop(uploadTarget ? orderScope : undefined, uploadTarget, dropDestination, enqueueDrop, () =>
    setError(dropReadError),
  );
  const windowActive = useWindowActive();
  const dropReview =
    dropped.drop?.kind === "review" &&
    !contextMenu &&
    !pendingDelete &&
    !renaming &&
    !viewingID &&
    !versionsOf &&
    !creatingFolder &&
    !activity &&
    !uploadMenuOpen
      ? dropped.drop
      : undefined;
  // A form, dialog or the viewer takes the focus with it to the page when
  // it goes; the list takes it back, so the keys go on working, as in the
  // trash. Focus that went somewhere else, such as another window, stays there.
  const overlay = Boolean(creatingFolder || pendingDelete || renaming || viewingID || versionsOf || dropReview);
  useEffect(() => {
    // The list stays mounted under every dialog, so this is the one to focus.
    const list = listRef.current;
    if (!overlay || !list) return;
    return () => {
      if (list.isConnected && (!document.activeElement || document.activeElement === document.body))
        list.focus({ preventScroll: true });
    };
  }, [overlay]);

  useEffect(() => {
    const list = listRef.current;
    const target = revealing.current;
    if (!target || !list || loading) return;
    if (target.id && !selectedItemIDs.includes(target.id)) {
      revealing.current = undefined;
      return;
    }
    const element = Array.from(list.querySelectorAll<HTMLElement>("[data-file-item]")).find(
      (candidate) => candidate.dataset.fileItem === target.id,
    );
    if (target.id && !element) return;
    if (element) scrollInside(list, element, false, 0.3);
    // The result that was clicked is gone, so the focus is on the page;
    // focus the member moved meanwhile, to a form or the search box, stays.
    const focused = document.activeElement;
    if (!focused || focused === document.body || list.contains(focused)) list.focus({ preventScroll: true });
    revealing.current = undefined;
  }, [loading, entries, selectedItemIDs]);

  // Nothing is pasted or made in the folder File Search's results hide.
  const available = selectionCommands({
    items: selectedItems,
    item: selectedItem,
    order,
    clipboard: reusableClipboard,
    spaceID,
    parentID,
    viewing: Boolean(viewing),
    loading: loading || unverified,
    busy: Boolean(activity) || searchingAll,
  });
  // At a stopped destination, only the explicit continuation may send writes.
  const renameNeedsRead = Boolean(renameHere && !listingFresh);
  const renameBlocked = listingUnavailable || renameNeedsRead;
  const can =
    stoppedHere || renameBlocked
      ? { ...available, paste: available.paste && !stoppedHere, rename: available.rename && !renameBlocked }
      : available;
  const canAcknowledgeReceipt = listingFresh && !activity && !viewing;
  const canRemove = can.mutate && !listingUnavailable && (!removalHere || listingFresh);
  // A successful tail can arrive in the same render batch as a denial. It
  // allows a new confirmation but cannot restore a draft opened before it.
  const confirmationUnavailable = listingUnavailable || confirmationEpoch !== listingDenialEpoch;
  const retired = useMemo(() => {
    const targets = renaming ? [renaming, ...(pendingDelete ?? [])] : pendingDelete;
    if (targets?.length)
      return confirmationUnavailable ? new Set(targets.map((entry) => entry.id)) : changedTargets(entries, targets);
  }, [entries, confirmationUnavailable, renaming, pendingDelete]);
  const [reselect, setReselect] = useState<"changed" | "unavailable">();
  if (reselect && (moved || requested || selectedItems.length)) setReselect(undefined);
  if (!activity && !moved && retired) {
    setRenaming(undefined);
    setPendingDelete(undefined);
    // A selected row hidden by search can now match. Leave only those
    // still hidden, so focus returning to the list has no active target.
    const visible = new Set(selectedItems.map((item) => item.id));
    setSelectedItemIDs((ids) => ids.filter((id) => !retired.has(id) && !visible.has(id)));
    setSelectedItemID("");
    if (confirmationUnavailable && renaming && renameError?.afterRequest)
      setError(`“${renaming.name}”的重命名未确认：${renameError.text}`);
    setReselect(confirmationUnavailable ? (listingUnavailable ? undefined : "unavailable") : "changed");
  } else if (pendingDelete && !activity && !canRemove) setPendingDelete(undefined);
  const canCreate = Boolean(spaceID) && !viewing && !activity && !unverified && !searchingAll;
  const canReorder = order.sortBy === "manual" && !normalizedQuery && !loading && !activity;
  const reorderPeers =
    canReorder && selectedItem
      ? orderedItems.filter((item) => isPinned(item, order) === isPinned(selectedItem, order))
      : [];
  const selectedPosition = reorderPeers.findIndex((item) => item.id === selectedID);
  const canMove = (delta: number) =>
    canReorder &&
    selectedItems.length === 1 &&
    selectedPosition >= 0 &&
    Boolean(reorderPeers[selectedPosition + delta]);
  const moveSelection = (delta: number) => {
    if (selectedID && canMove(delta))
      saveOrder(reorderFiles(browserItems, order, selectedID, reorderPeers[selectedPosition + delta].id));
  };
  const changeSort = (sort: FileSort) => saveOrder(sortedBy(order, sort, orderedItems));
  const togglePinned = () => {
    if (can.pin) saveOrder(withPins(order, can.folders));
  };
  const dragProps = useDragReorder({
    items: browserItems,
    order,
    scope: orderScope,
    enabled: canReorder,
    save: saveOrder,
  });
  const textPreview = useTextPreview(selectedItem, selectedItems.length);

  const chooseSpace = (nextSpaceID: string) => {
    setReceiptTarget(false);
    setSpaceID(nextSpaceID);
    setTrail([]);
    setQuery("");
    setSelectedItemID("");
    setSelectedItemIDs([]);
    setCreatingDirectory(false);
    setPendingDelete(undefined);
    setRenaming(undefined);
    setContextMenu(undefined);
    setCollapsedSpaceIDs((current) => current.filter((id) => id !== nextSpaceID));
  };
  const toggleSpace = (space: Space) => {
    if (space.id !== spaceID) {
      chooseSpace(space.id);
      return;
    }
    setCollapsedSpaceIDs((current) =>
      current.includes(space.id) ? current.filter((id) => id !== space.id) : [...current, space.id],
    );
  };
  const navigateTo = (index: number) => {
    setReceiptTarget(false);
    setTrail((value) => value.slice(0, index));
    setQuery("");
    setSelectedItemID("");
    setSelectedItemIDs([]);
    setCreatingDirectory(false);
    setContextMenu(undefined);
  };
  const openDirectory = (entry: FileEntry) => {
    setReceiptTarget(false);
    setTrail((value) => [...value, { id: entry.id, name: entry.name }]);
  };
  // openMatch opens the folder that holds a File Search match and selects
  // it; a folder that matched opens itself. The list takes the focus, and
  // the match is scrolled to once its folder has loaded.
  const openMatch = (match: FileSearchMatch) => {
    const folders = match.folders.map((folder) => ({ id: folder.id, name: folder.name }));
    const folder = match.kind === "directory";
    const target = folder ? match.id : (match.parentId ?? "");
    setReceiptTarget(false);
    revealing.current = { id: folder ? "" : match.id };
    // The open folder is read again: the match may have come after its
    // listing.
    if (match.spaceId === spaceID && target === parentID) reload();
    // A change of folder clears the selection; the match is selected there.
    else setArrivingID(folder ? "" : match.id);
    setSpaceID(match.spaceId);
    setTrail(folder ? [...folders, { id: match.id, name: match.name }] : folders);
    setQuery("");
    setSelectedItemID(folder ? "" : match.id);
    setSelectedItemIDs(folder ? [] : [match.id]);
    setCreatingDirectory(false);
    setContextMenu(undefined);
    setCollapsedSpaceIDs((current) => current.filter((id) => id !== match.spaceId));
  };
  const spaceName = (id: string) => {
    const space = spaces.find((candidate) => candidate.id === id);
    return space ? spaceLabel(space, ownerName(space)) : "空间";
  };
  const rediscoverReceipt = receiptTarget && Boolean(receiptSpaceMissing || spaceError);
  const refreshAll = () => {
    if (searchingAll) setSearchRevision((value) => value + 1);
    if (!spaceID || rediscoverReceipt) void loadSpaces();
    else reload();
    if (!receiptTarget) void refreshVolume();
  };
  const readError = rediscoverReceipt
    ? "暂时无法核对目标空间。"
    : receiptTarget && listingError
      ? `暂时无法核对目标文件夹：${listingError}`
      : spaceError || listingError;
  // Downloads go through the transfer center, which follows their progress;
  // a folder or several items arrive as one ZIP archive.
  const download = (targets: FileEntry[]) => {
    const entryIDs = targets.map((entry) => entry.id);
    const key = JSON.stringify(entryIDs);
    const visit = activeVisit.current;
    // A later response cannot resolve an earlier unconfirmed request.
    const updateFeedback = (unconfirmed: boolean, message?: string) =>
      activeVisit.current === visit &&
      setDownloadFeedback((current) => {
        if (unconfirmed) return current.unconfirmed ? current : { ...current, unconfirmed: true };
        if (message) return { ...current, failure: { key, message } };
        return current.failure?.key === key ? { ...current, failure: undefined } : current;
      });
    void prepare(entryIDs)
      ?.then((transfer) => {
        if (transfer) updateFeedback(false);
      })
      .catch((caught) => {
        const unknown =
          caught instanceof APIError &&
          (caught.status === 0 ||
            caught.status === 408 ||
            caught.status >= 500 ||
            caught.code === "malformed_response");
        updateFeedback(unknown, unknown ? undefined : messageOf(caught));
      });
  };
  const openVersions = (file?: FileEntry) => {
    if (file && selectedSpace) setVersionsOf({ file, space: selectedSpace, folders: trail.map((item) => item.name) });
  };
  const showViewer = (entry: FileEntry, keepSelection = false) => {
    setLongPressed(false);
    setViewingID(entry.id);
    if (!keepSelection) {
      setSelectedItemIDs([entry.id]);
      setSelectedItemID(entry.id);
    }
  };
  const openResource = (resource: FileResource) => {
    if (resource === "photos") onOpenPhotos();
    else if (resource === "movies") onOpenMedia();
    else onOpenMusic();
  };
  const openItem = (item: FileBrowserItem, keepSelection = false) => {
    if (item.entry?.kind === "directory") openDirectory(item.entry);
    else if (item.entry?.kind === "file" && isViewable(item.name)) showViewer(item.entry, keepSelection);
    else if (item.entry?.kind === "file") download([item.entry]);
    else if (item.resource) openResource(item.resource);
  };
  const toggleItem = (item: FileBrowserItem) => {
    setSelectedItemIDs((current) =>
      current.includes(item.id) ? current.filter((id) => id !== item.id) : [...current, item.id],
    );
    setSelectedItemID(item.id);
  };
  // A tap opens, as a double click does; while choosing several items after
  // a long press, it adds to or takes from the selection instead.
  const tapItem = (item: FileBrowserItem) => (picking ? toggleItem(item) : openItem(item));
  const selectItem = (item: FileBrowserItem, event?: Pick<ReactMouseEvent, "ctrlKey" | "metaKey" | "shiftKey">) => {
    if (event?.shiftKey && selectedItemID) {
      const anchor = visibleItems.findIndex((candidate) => candidate.id === selectedItemID);
      const target = visibleItems.findIndex((candidate) => candidate.id === item.id);
      if (anchor >= 0 && target >= 0) {
        const range = visibleItems
          .slice(Math.min(anchor, target), Math.max(anchor, target) + 1)
          .map((candidate) => candidate.id);
        setSelectedItemIDs(range);
        setSelectedItemID(item.id);
        return;
      }
    }
    if (event?.ctrlKey || event?.metaKey) {
      toggleItem(item);
      return;
    }
    setSelectedItemIDs([item.id]);
    setSelectedItemID(item.id);
  };
  const selectBox = (ids: string[]) => {
    setContextMenu(undefined);
    setSelectedItemIDs(ids);
    setSelectedItemID(ids.at(-1) ?? "");
  };
  const openContextMenu = (x: number, y: number, item?: FileBrowserItem, trigger?: HTMLElement) => {
    if (item && !selectedSet.has(item.id)) selectItem(item);
    setContextMenu({ x, y, item, trigger });
  };
  const showContextMenu = (event: ReactMouseEvent, item?: FileBrowserItem) => {
    event.preventDefault();
    event.stopPropagation();
    if (item) setLongPressed(lastPointerWasTouch());
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-file-item]") : null;
    openContextMenu(event.clientX, event.clientY, item, target ?? undefined);
  };
  const returnToContextSource = () => {
    const list = listRef.current;
    if (!list?.isConnected || list.closest("[hidden], [inert]")) return;
    const source = contextMenu?.trigger;
    if (source && !list.contains(source)) return;
    (source ?? list).focus({ preventScroll: true });
  };
  const stopViewing = async () => {
    if (!viewing) return;
    setActivity("正在结束只读查看…");
    try {
      await endViewing(viewing.grantId);
      setReceiptTarget(false);
      setTrail([]);
      await loadSpaces();
      setError("");
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setActivity("");
    }
  };
  const refreshListingAfterWrite = (visibleScope: string, mayMoveSource = false) => {
    // A write changes the destination's contents and may change its directory
    // row in the containing list. A cut item's source path may have changed
    // since it entered the clipboard, so a move conservatively rereads.
    const containingScope = fileOrderKey(userID, spaceID, trail.at(-2)?.id ?? "");
    if (mayMoveSource || visibleScope === orderScope || visibleScope === containingScope) reload();
  };
  const makeDirectory = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const visit = activeVisit.current;
    if (!canCreate || !visit) return;
    const form = event.currentTarget;
    const name = String(new FormData(form).get("name"));
    const problem = nameProblem(name);
    if (problem) {
      setError(problem);
      return;
    }
    const locationName = [selectedSpaceLabel, ...trail.map(({ name }) => name)].join(" / ");
    setActivity(`正在创建“${name}”…`);
    try {
      await createDirectory(spaceID, parentID, name);
      const visible = activeVisit.current;
      if (visible?.userID !== visit.userID) return;
      if (visible === visit && form.isConnected) {
        form.reset();
        setCreatingDirectory(false);
      }
      refreshListingAfterWrite(visible.scope);
    } catch (caught) {
      const visible = activeVisit.current;
      if (visible === visit && form.isConnected) setError(messageOf(caught));
      else if (visible?.userID === visit.userID)
        toast({
          tone: "error",
          text: `“${locationName} / ${name}”${fileWriteRefused(caught) ? "未创建" : "的创建结果未确认"}：${messageOf(caught)}`,
        });
    } finally {
      setActivity("");
    }
  };
  // Uploads run in the transfer center, so the folder stays usable and a
  // failed file does not stop the others.
  const upload = (picked: PickedFile[]) => {
    if (!picked.length || !uploadTarget) return;
    dropped.reset();
    transferStore.enqueue(picked, uploadTarget);
  };
  const dragEvents = {
    onDragEnter: (event: ReactDragEvent) => {
      if (!carriesFiles(event.dataTransfer)) return;
      event.preventDefault();
      dragDepth.current += 1;
      setDragging(true);
    },
    onDragOver: (event: ReactDragEvent) => {
      if (!carriesFiles(event.dataTransfer)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = uploadTarget ? "copy" : "none";
    },
    onDragLeave: (event: ReactDragEvent) => {
      if (!carriesFiles(event.dataTransfer)) return;
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (!dragDepth.current) setDragging(false);
    },
    onDrop: (event: ReactDragEvent) => {
      if (!carriesFiles(event.dataTransfer)) return;
      event.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      if (!uploadTarget) return;
      setUploadMenuOpen(false);
      if (error === dropReadError) setError("");
      pickerRef.current?.retire();
      dropped.readDrop(event.dataTransfer);
    },
  };
  const pasteEntry = async (continuation?: StoppedPaste, answer?: PasteConflictChoice) => {
    if (!clipboard || continuation !== stoppedHere) return;
    if (continuation?.receiptUnconfirmed ? !canAcknowledgeReceipt : !available.paste) return;
    // An unknown result has to be checked against a fresh list first; a
    // refusal certainly wrote nothing.
    if (continuation && !continuation.refused && !listingFresh) return;
    const { entries: sources, mode } = clipboard;
    const visit = activeVisit.current;
    const updateThisClipboard = (next: PasteClipboard | undefined) =>
      setClipboard((current) => (current === clipboard ? next : current));
    const start = continuation ? sources.findIndex((source) => source.id === continuation.sourceID) : 0;
    if (start < 0) return;
    const pending = sources.slice(start).filter((source) => !quarantined.has(source.id));
    const consumed = new Set(continuation?.receiptUnconfirmed ? [continuation.sourceID] : []);
    const otherStops = clipboard.stops?.filter((stop) => stop !== continuation) ?? [];
    // A skip after checking an uncertain write applies only to that item, as does skipping a folder inside itself.
    const choice = continuation?.refused === "name" ? answer : continuation?.choice;
    // Names that differ only in case count as the same one.
    const taken = new Set(entries.map((entry) => entry.name.toLowerCase()));
    let skipped = 0;
    let done = 0;
    let targetName = "";
    // place writes one entry here, or returns false when it skips it.
    const place = async (source: FileEntry): Promise<boolean> => {
      targetName = source.name;
      const here = source.spaceId === spaceID && (source.parentId ?? "") === parentID;
      if (mode === "move" && here) return true;
      const stopped = continuation?.sourceID === source.id ? continuation : undefined;
      if (stopped && answer === "skip") return false;
      if (trail.some((folder) => folder.id === source.id)) throw new Error("a folder cannot go into itself");
      // After an unknown result the same name goes out again: if that write
      // landed, the name can be taken or a cross-space move can have consumed the source ID.
      const resent = stopped && !stopped.refused ? stopped.name : undefined;
      // A copy beside its original always takes another name, without asking.
      const nameAt = (number: number) => (here ? duplicateFileName : numberedFileName)(source, number);
      const renames = here || choice === "rename";
      let number = 0;
      while (!resent && renames && taken.has(nameAt(number).toLowerCase())) number++;
      for (let tries = 1; ; tries++, number++) {
        targetName = resent ?? nameAt(number);
        try {
          if (mode === "copy") await copyFile(source, parentID, targetName, spaceID);
          else await moveFile(source, parentID, targetName, spaceID);
          taken.add(targetName.toLowerCase());
          return true;
        } catch (caught) {
          if (!nameTaken(caught)) throw caught;
          if (choice === "skip" && !here) return false;
          if (resent || !renames || tries >= maxNameTries) throw caught;
        }
      }
    };
    // Copies can still be pasted in full elsewhere. Acknowledged moves, on the
    // other hand, have consumed their source even if the next paste is
    // elsewhere; what was skipped is still cut.
    const settle = (stop?: StoppedPaste) => {
      const left = sources.filter((entry) => !consumed.has(entry.id));
      const leftIDs = new Set(left.map((entry) => entry.id));
      // A rejection elsewhere cannot resolve an unacknowledged write here.
      const stops = otherStops.filter((prior) => leftIDs.has(prior.sourceID));
      updateThisClipboard(left.length ? { mode, entries: left, stops: stop ? [...stops, stop] : stops } : undefined);
    };
    if (!pending.length) {
      settle();
      return;
    }
    setActivity(`${mode === "copy" ? "正在复制" : "正在移动"} ${pending.length} 个项目…`);
    try {
      for (const source of pending) {
        if (await place(source)) {
          done++;
          if (mode === "move") consumed.add(source.id);
        } else skipped++;
      }
      settle();
      if (visit && activeVisit.current === visit) {
        setSelectedItemID("");
        setSelectedItemIDs([]);
      }
    } catch (caught) {
      // A lost response does not prove the write failed. Keep the first
      // unacknowledged item; never replay it merely because the list refreshed.
      const source = pending[done + skipped];
      const inside = trail.some((folder) => folder.id === source.id);
      const missingReceipt = unconfirmedFileReceipt(caught);
      const crossSpace = mode === "move" && source.spaceId !== spaceID;
      const knownRefusal = fileWriteRefused(caught);
      const earlierUnknown =
        continuation?.sourceID === source.id &&
        !continuation.receiptUnconfirmed &&
        (!continuation.refused || continuation.earlierResultUnconfirmed);
      // A cross-space move can finish its copy before recycling fails. The
      // name-conflict response is the one refusal before the copy starts.
      const refused = inside
        ? "inside"
        : nameTaken(caught)
          ? "name"
          : !crossSpace && !earlierUnknown && knownRefusal
            ? "other"
            : undefined;
      const checkCopy = crossSpace && knownRefusal && !refused;
      settle({
        spaceID,
        parentID,
        sourceID: source.id,
        confirmed: (continuation?.confirmed ?? 0) + done,
        skipped: (continuation?.skipped ?? 0) + skipped,
        name: targetName,
        reason: inside
          ? "文件夹不能放进它自己里面"
          : missingReceipt
            ? receiptUnconfirmedText
            : checkCopy
              ? `${messageOf(caught)}；目标目录可能已生成副本`
              : messageOf(caught),
        refused,
        receiptUnconfirmed: missingReceipt || undefined,
        earlierResultUnconfirmed: earlierUnknown || undefined,
        choice,
      });
    } finally {
      const visible = activeVisit.current;
      if (visible?.userID === userID) {
        refreshListingAfterWrite(visible.scope, mode === "move");
        // A capacity read is independent of the settled paste and directory recovery.
        void refreshVolume();
      }
      setActivity("");
    }
  };
  const renameEntry = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!renaming || activity || viewing || retired) return;
    const visit = activeVisit.current;
    const name = String(new FormData(event.currentTarget).get("name"));
    const problem = name === renaming.name ? undefined : nameProblem(name);
    if (problem) {
      setRenameError({ text: problem, invalidName: true });
      return;
    }
    setActivity(`正在重命名“${renaming.name}”…`);
    try {
      await moveFile(renaming, renaming.parentId ?? "", name);
      const currentVisit = activeVisit.current;
      if (currentVisit !== visit) {
        // A different visit must not revive the old dialog, but a matched
        // receipt still changes the listing if that directory is open again.
        if (currentVisit && currentVisit.scope === visit?.scope) reload();
        return;
      }
      setRenaming(undefined);
      setSelectedItemID("");
      setSelectedItemIDs([]);
      reload();
    } catch (caught) {
      if (activeVisit.current !== visit) return;
      if (unconfirmedFileReceipt(caught)) {
        setStoppedRename({
          spaceID: renaming.spaceId,
          parentID: renaming.parentId ?? "",
          before: renaming.name,
          after: name,
          listingWasReady: false,
        });
        setRenaming(undefined);
        setSelectedItemID("");
        setSelectedItemIDs((ids) => ids.filter((id) => id !== renaming.id));
        reload();
      } else {
        setRenameError({
          text: messageOf(caught),
          invalidName: nameErrorText(caught) !== undefined,
          afterRequest: true,
        });
      }
    } finally {
      setActivity("");
    }
  };
  const removeEntry = async () => {
    if (!pendingDelete?.length || !canRemove || retired) return;
    const location = { spaceID: pendingDelete[0].spaceId, parentID: pendingDelete[0].parentId ?? "" };
    let confirmed = 0;
    setActivity(`正在移动 ${pendingDelete.length} 个项目…`);
    try {
      for (const entry of pendingDelete) {
        await deleteFile(entry);
        confirmed++;
      }
      setStoppedRemoval((current) =>
        current?.spaceID === location.spaceID && current.parentID === location.parentID ? undefined : current,
      );
    } catch (caught) {
      // A refreshed directory is not a receipt: the failed request may
      // already have moved this item. Never send the old batch again.
      setStoppedRemoval({
        ...location,
        confirmed,
        unsent: pendingDelete.length - confirmed - 1,
        name: pendingDelete[confirmed].name,
        reason: unconfirmedFileReceipt(caught) ? receiptUnconfirmedText : messageOf(caught),
        refused: fileWriteRefused(caught),
        listingWasReady: false,
      });
    } finally {
      setPendingDelete(undefined);
      selectBox([]);
      refreshAll();
      setActivity("");
    }
  };
  const commands: FileCommands = {
    share: () => shares.compose(can.entries),
    cut: () => setClipboard({ entries: can.entries, mode: "move" }),
    copy: () => setClipboard({ entries: can.entries, mode: "copy" }),
    paste: () => void pasteEntry(),
    download: () => download(can.entries),
    rename: () => {
      if (!can.rename) return;
      setConfirmationEpoch(listingDenialEpoch);
      if (renameHere) setStoppedRename(undefined);
      setRenameError(undefined);
      setRenaming(selectedEntry);
    },
    versions: () => openVersions(selectedEntry),
    pin: togglePinned,
    remove: () => {
      if (!canRemove) return;
      setConfirmationEpoch(listingDenialEpoch);
      setPendingDelete(can.entries);
    },
  };
  // The list's keys do what the toolbar and the context menu do, as in a
  // computer's file manager (the trash takes the same Ctrl+A, Delete and Esc).
  // They come from the list itself or from an item that took the focus (the
  // icon view's cards are buttons). Nothing happens while the context menu, a
  // dialog, the viewer or an operation is under way: the menu takes Esc.
  const keyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const fromItem = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-file-item]") : null;
    if (event.target !== event.currentTarget && !fromItem) return;
    if (contextMenu || pendingDelete || renaming || viewingID || versionsOf || dropReview || activity) return;
    const command = event.ctrlKey || event.metaKey;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    if (key === "ContextMenu" || (event.shiftKey && key === "F10")) {
      const item = fromItem && visibleItems.find((candidate) => candidate.id === fromItem.dataset.fileItem);
      if (fromItem && !item) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      const source = fromItem ?? event.currentTarget;
      const bounds = source.getBoundingClientRect();
      setLongPressed(false);
      openContextMenu(bounds.left + Math.min(24, bounds.width), bounds.bottom, item || undefined, source);
      return;
    }
    if (fromItem?.role === "row" && !event.shiftKey && !command) {
      const target =
        key === "ArrowDown"
          ? fromItem.nextElementSibling
          : key === "ArrowUp"
            ? fromItem.previousElementSibling
            : key === "Home"
              ? fromItem.parentElement?.querySelector("[data-file-item]")
              : key === "End"
                ? fromItem.parentElement?.lastElementChild
                : undefined;
      if (target instanceof HTMLElement && target.dataset.fileItem) {
        event.preventDefault();
        target.focus();
        return;
      }
    }
    // 图库, 音乐 and 影视 are not files: selecting them would turn off copy, cut and delete.
    if (command && key === "a") selectBox(visibleItems.flatMap((item) => (item.entry ? [item.id] : [])));
    else if (command && key === "c" && can.mutate) commands.copy();
    else if (command && key === "x" && can.mutate) commands.cut();
    else if (command && key === "v" && can.paste) commands.paste();
    else if ((key === "Delete" || (event.metaKey && key === "Backspace")) && canRemove) commands.remove();
    else if (key === "F2" && can.rename) commands.rename();
    else if (key === "Enter" && fromItem?.role === "row") {
      if (command || event.shiftKey || event.altKey) return;
      const focused = visibleItems.find((item) => item.id === fromItem.dataset.fileItem);
      // Focus can move without changing the selection used by batch commands.
      if (!focused || focused.planned) return;
      openItem(focused, true);
    } else if (key === "Enter" && selectedItems.length === 1) openItem(selectedItems[0]);
    else if (key === "Escape" && selectedItemIDs.length) selectBox([]);
    else return;
    event.preventDefault();
  };

  const handleCreateFolderEscape = (event: ReactKeyboardEvent<HTMLInputElement | HTMLButtonElement>) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    if (event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (!activity) setCreatingDirectory(false);
  };

  return (
    <div className={styles.fileManager} ref={managerRef} style={panes.style}>
      <FileSidebar
        spaces={spaces}
        spaceID={spaceID}
        collapsedSpaceIDs={collapsedSpaceIDs}
        trail={trail}
        volume={volume}
        ownerName={ownerName}
        canCreate={canCreate}
        onCreateDirectory={() => setCreatingDirectory(true)}
        onToggleSpace={toggleSpace}
        onNavigate={navigateTo}
        onOpenResource={openResource}
      />

      <div
        className={styles.filePaneResizer}
        role="separator"
        aria-label="调整目录栏宽度"
        aria-orientation="vertical"
        tabIndex={0}
        {...panes.resizer("left")}
      />

      <section
        className={styles.fileBrowser}
        aria-label="文件浏览器"
        data-vnas-private={viewing ? othersSpace : undefined}
        {...dragEvents}
      >
        <FileNavigationBar
          spaces={spaces}
          spaceID={spaceID}
          trail={trail}
          loading={loading}
          ownerName={ownerName}
          locationLabel={selectedSpaceLabel}
          query={query}
          onQuery={setQuery}
          searchAll={searchAll}
          onSearchAll={setSearchAll}
          onNavigate={navigateTo}
          onRefresh={refreshAll}
          onChooseSpace={chooseSpace}
        />
        <FileCommandBar
          can={can}
          commands={commands}
          canCreate={canCreate}
          onToggleCreate={() => setCreatingDirectory((value) => !value)}
          canRemove={canRemove}
          order={order}
          onOrder={saveOrder}
          view={view}
          onView={setView}
          viewMenuOpen={viewMenuOpen}
          onViewMenuOpen={setViewMenuOpen}
          activity={activity}
        />
        <FileOrderBar
          sortBy={order.sortBy}
          disabled={loading || !spaceID}
          can={can}
          onSort={changeSort}
          onPin={togglePinned}
          canMove={canMove}
          onMove={moveSelection}
          searching={Boolean(normalizedQuery)}
        />
        {storageError && (
          <div className={styles.fileOrderNotice} role="status">
            {storageError}
          </div>
        )}
        {error && (
          <div className={`${styles.statusBanner} ${styles.error}`}>
            <CircleAlert />
            {error}
          </div>
        )}
        {downloadFeedback.unconfirmed && (
          <div className={`${styles.statusBanner} ${styles.error}`} role="alert">
            <CircleAlert />
            无法确认下载是否已准备好。请先在传输中心查看，再决定是否重试。
          </div>
        )}
        {downloadFeedback.failure && (
          <div className={`${styles.statusBanner} ${styles.error}`} role="alert">
            <CircleAlert />
            {downloadFeedback.failure.message}
          </div>
        )}
        {reselect && (
          <div className={`${styles.statusBanner} ${styles.error}`} role="alert">
            <CircleAlert />
            {reselect === "changed"
              ? "所选项目已变化，请核对列表后重新选择。"
              : "目录曾无法读取，请核对列表后重新选择。"}
          </div>
        )}
        {dropped.drop?.kind === "reading" && (
          <div className={styles.statusBanner}>
            <FolderUp />
            <span role="status">正在读取拖入的文件…</span>
            <button type="button" onClick={dropped.cancel}>
              取消读取
            </button>
          </div>
        )}
        {(readError || listingUnavailable) && (
          <div className={`${styles.statusBanner} ${styles.error} ${styles.readError}`}>
            <CircleAlert />
            <span role="alert">
              {readError}
              {listingUnavailable && <>{readError && "。"}目录读取成功前，不能重命名或移到回收站。</>}
            </span>
            {readError && (
              <button onClick={spaceError && spaceID ? () => void loadSpaces() : refreshAll}>
                {rediscoverReceipt || spaceError ? "重试读取空间" : "重试读取目录"}
              </button>
            )}
          </div>
        )}
        {viewing && (
          <div className={`${styles.statusBanner} ${styles.viewingBanner}`} role="status">
            <ShieldCheck />
            <span>正在只读查看他人个人空间；访问已审计，将于 {formatFileDate(viewing.expiresAt)} 自动结束。</span>
            <button disabled={Boolean(activity)} onClick={() => void stopViewing()}>
              结束查看
            </button>
          </div>
        )}
        {reusableClipboard && reusableClipboard.entries.length > 0 && (
          <div className={styles.fileClipboardState} role="status">
            {reusableClipboard.mode === "copy" ? "已复制" : "已剪切"}
            {reusableClipboard.entries.length === 1
              ? `“${reusableClipboard.entries[0].name}”`
              : ` ${reusableClipboard.entries.length} 个项目`}
            {reusableClipboard.mode === "move" &&
              reusableClipboard.entries.some((entry) => entry.spaceId !== spaceID) && (
                <span>；跨空间移动后，源内容保留在原空间回收站，清空或到期前仍占用容量。</span>
              )}
          </div>
        )}

        {stoppedHere?.refused && !viewing && (
          <div className={`${styles.statusBanner} ${styles.pasteConflict}`} role="alert">
            <CircleAlert />
            <span>
              已粘贴 {stoppedHere.confirmed} 项，{stoppedHere.skipped > 0 && `跳过 ${stoppedHere.skipped} 项，`}还剩{" "}
              {unpasted} 项。“{stoppedHere.name}”
              {stoppedHere.refused === "other" || stoppedHere.earlierResultUnconfirmed ? "的本次请求被拒绝" : "未粘贴"}
              ：{stoppedHere.reason}。{stoppedHere.earlierResultUnconfirmed && "此前发送的这项结果仍未确认。"}
              {stoppedHere.refused === "name" && unpasted > 1 && "这一批的同名项目都按你的选择处理。"}
            </span>
            <div>
              <button disabled={!available.paste} onClick={() => void pasteEntry(stoppedHere, "skip")}>
                <SkipForward />
                跳过
              </button>
              {stoppedHere.refused === "name" && (
                <button disabled={!available.paste} onClick={() => void pasteEntry(stoppedHere, "rename")}>
                  <CopyPlus />
                  保留两者
                </button>
              )}
            </div>
          </div>
        )}
        {stoppedHere?.receiptUnconfirmed && !viewing && (
          <div className={`${styles.statusBanner} ${styles.error}`} role="alert" aria-label="粘贴结果">
            <CircleAlert />
            <span>
              已确认完成 {stoppedHere.confirmed} 项。“{stoppedHere.name}”的粘贴结果未确认，请核对目标目录；
              这项不会从当前剪贴板重发。{unpasted > 0 && `另有 ${unpasted} 项尚未发送。`}
            </span>
            <button disabled={Boolean(activity) || loading} onClick={reload}>
              核对目标目录
            </button>
            <button disabled={!canAcknowledgeReceipt} onClick={() => void pasteEntry(stoppedHere)}>
              {unpasted ? `核对后继续剩余 ${unpasted} 项` : "核对后结束"}
            </button>
          </div>
        )}

        {stoppedHere && !stoppedHere.refused && !stoppedHere.receiptUnconfirmed && !viewing && (
          <div className={`${styles.statusBanner} ${styles.error}`} role="alert">
            <CircleAlert />
            <span>
              已确认完成 {stoppedHere.confirmed} 项。粘贴停在“{stoppedHere.name}”：{stoppedHere.reason}
              。请先核对目标目录。
            </span>
            <button disabled={!available.paste || !listingFresh} onClick={() => void pasteEntry(stoppedHere)}>
              继续剩余 {unpasted} 项
            </button>
            <button disabled={!available.paste || !listingFresh} onClick={() => void pasteEntry(stoppedHere, "skip")}>
              核对后跳过此项
            </button>
          </div>
        )}

        {renameHere && !viewing && (
          <div className={`${styles.statusBanner} ${styles.error}`} role="alert" aria-label="重命名结果">
            <CircleAlert />
            <span>
              “{renameHere.before}”改为“{renameHere.after}”的结果未确认。请核对当前目录，再重新选择。
            </span>
            <button disabled={Boolean(activity) || loading} onClick={reload}>
              核对当前目录
            </button>
          </div>
        )}

        {removalHere && !viewing && (
          <div className={`${styles.statusBanner} ${styles.error}`} role="alert" aria-label="移到回收站结果">
            <CircleAlert />
            <span>
              {removalHere.confirmed
                ? `已确认移到回收站 ${removalHere.confirmed} 项。`
                : "尚未确认任何项目移到回收站。"}
              “{removalHere.name}”{removalHere.refused ? "的请求被拒绝" : "的结果未确认"}：
              <span>{removalHere.reason}</span>。{removalHere.unsent > 0 && `另有 ${removalHere.unsent} 项尚未发送。`}
              {listingFresh
                ? "请核对当前列表，再重新选择要移到回收站的项目。"
                : loading
                  ? "正在刷新文件列表。"
                  : "请先刷新文件列表，再核对并重新选择。"}
            </span>
          </div>
        )}

        {creatingFolder && (
          <form
            className={styles.fileCreateForm}
            aria-label="新建文件夹"
            onSubmit={(event) => void makeDirectory(event)}
          >
            <FolderPlus />
            <input
              autoFocus
              name="name"
              aria-label="新文件夹名称"
              placeholder="输入文件夹名称"
              required
              onKeyDown={handleCreateFolderEscape}
            />
            <button disabled={!canCreate} onKeyDown={handleCreateFolderEscape}>
              创建
            </button>
            <button type="button" onClick={() => setCreatingDirectory(false)} onKeyDown={handleCreateFolderEscape}>
              取消
            </button>
          </form>
        )}

        {searchingAll ? (
          <FileSearchResults
            userID={userID}
            query={query}
            revision={searchRevision}
            spaceName={spaceName}
            onOpen={openMatch}
          />
        ) : (
          <FileList
            view={view}
            items={visibleItems}
            selectedIDs={selectedSet}
            order={order}
            loading={loading}
            hasSpace={Boolean(spaceID)}
            discoveringSpaces={!spaceID && discoveringSpaces}
            readFailed={Boolean(readError)}
            query={query}
            viewing={Boolean(viewing)}
            dragProps={dragProps}
            onSort={changeSort}
            onSelect={selectItem}
            onBoxSelect={selectBox}
            onOpen={tapItem}
            onContextMenu={showContextMenu}
            onClearQuery={() => setQuery("")}
            onKeyDown={keyDown}
            shellRef={listRef}
          />
        )}
        {!viewing && spaceID && (
          <FileUploadControl
            key={orderScope}
            pickerRef={pickerRef}
            enabled={Boolean(uploadTarget)}
            buttonShown={!searchingAll}
            menuOpen={Boolean(uploadTarget) && uploadMenuOpen && !searchingAll}
            onMenuOpen={setUploadMenuOpen}
            onBeforePick={dropped.reset}
            onUpload={upload}
          />
        )}
        {dragging && (
          <div className={`${styles.fileDropOverlay} ${viewing ? styles.refused : ""}`} aria-hidden="true">
            <div>
              <FolderUp />
              <strong>{viewing ? "只读查看时不能上传" : "松开即可上传"}</strong>
              <span>
                {viewing
                  ? "结束查看后再上传到自己的空间。"
                  : `上传到 ${[selectedSpaceLabel, ...trail.map((item) => item.name)].join(" › ")}，文件夹会保留结构`}
              </span>
            </div>
          </div>
        )}
        {!searchingAll && (
          <FileStatusBar
            shown={visibleItems}
            total={browserItems.length}
            filtered={Boolean(query)}
            spaceID={spaceID}
            view={view}
            preparingDownloads={preparing}
            onOpenTransfers={onOpenTransfers}
          />
        )}
      </section>

      <div
        className={styles.filePaneResizer}
        role="separator"
        aria-label="调整详细信息栏宽度"
        aria-orientation="vertical"
        tabIndex={0}
        {...panes.resizer("right")}
      />

      <FileInspector
        item={selectedItem}
        count={selectedItems.length}
        location={trail.at(-1)?.name ?? selectedSpaceLabel}
        viewing={Boolean(viewing)}
        textPreview={textPreview}
        previewFailed={Boolean(selectedItem) && failedPreviewID === selectedItem?.id}
        onPreviewFailed={() => selectedItem && setFailedPreviewID(selectedItem.id)}
        onView={showViewer}
        onVersions={openVersions}
      />

      <FileContextMenu
        menu={contextMenu}
        viewing={Boolean(viewing)}
        can={can}
        commands={commands}
        canCreate={canCreate}
        canRefresh={Boolean(spaceID) && !loading}
        canRemove={canRemove}
        onOpen={openItem}
        onDownload={download}
        onCreateDirectory={() => setCreatingDirectory(true)}
        onRefresh={refreshAll}
        onClose={() => setContextMenu(undefined)}
        returnFocus={returnToContextSource}
      />

      {/* Keep the attempt and its focus-return bookkeeping, but not a
          background Radix layer that can intercept another window's Escape. */}
      {windowActive && dropReview && (
        <FileDropReview
          scan={dropReview.scan}
          destination={dropReview.attempt.destination}
          onCancel={dropped.cancel}
          onConfirm={dropped.confirm}
          onPick={(kind) => dropped.chooseInstead(() => pickerRef.current?.choose(kind))}
        />
      )}

      {creationToasts}
      {versionsOf && <VersionsDialog {...versionsOf} onClose={() => setVersionsOf(undefined)} />}
      {viewingIndex >= 0 && (
        <FileViewer
          entries={viewable}
          index={viewingIndex}
          onIndex={(index) => showViewer(viewable[index])}
          onClose={() => setViewingID("")}
          onDownload={(entry) => download([entry])}
          vnasPrivate={viewing ? othersSpace : undefined}
        />
      )}
      {pendingDelete && (
        <DeleteDialog
          entries={pendingDelete}
          busy={Boolean(activity)}
          onCancel={() => setPendingDelete(undefined)}
          onConfirm={() => void removeEntry()}
        />
      )}
      {renaming && (
        <RenameDialog
          entry={renaming}
          busy={Boolean(activity)}
          error={renameError}
          onCancel={() => setRenaming(undefined)}
          onEdit={() => setRenameError(undefined)}
          onSubmit={(event) => void renameEntry(event)}
        />
      )}
    </div>
  );
}
