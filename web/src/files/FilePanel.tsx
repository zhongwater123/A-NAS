import { CircleAlert, CopyPlus, FolderUp, Play, ShieldCheck, SkipForward } from "lucide-react";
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
import { afterFailedWrite, noAnswer, refusalReason, type WriteFailure } from "../api/unanswered";
import type { FileEntry, Space } from "../api.generated";
import { VersionsDialog } from "../backup/VersionsDialog";
import { useWindowActive } from "../desktop/windowActivation";
import { nameErrorText, nameProblem } from "../lib/fileNames";
import { composing } from "../lib/keys";
import { carriesFiles, type PickedFile } from "../lib/pickedFiles";
import { spaceLabel as kindLabel } from "../lib/spaces";
import { lastPointerWasTouch, touchScreen } from "../lib/touch";
import { displayName, usePeople } from "../people/people";
import { endViewing } from "../settings/api";
import { useShares } from "../shares/SharesProvider";
import { transferStore, type UploadTarget } from "../transfers/store";
import { useToasts } from "../ui/feedback";
import { useWindowShown } from "../ui/useWindowShown";
import { createDirectory } from "./api";
import { FileContextMenu, FileContextMenuState } from "./FileContextMenu";
import { DeleteDialog, RenameDialog, type RenameError } from "./FileDialogs";
import { FileDropReview } from "./FileDropReview";
import { FileInspector } from "./FileInspector";
import { FileList } from "./FileList";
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
import { NewFolderForm } from "./NewFolderForm";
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
  // Empty when the NAS did not answer.
  reason: string;
  // The name is taken: what to do with it is asked.
  taken: boolean;
  // Something may have been written: pasting goes on after the folder was read.
  unsure: boolean;
  // The answer to this paste's earlier name conflict, which covers later ones.
  choice?: PasteConflictChoice;
};
type PasteClipboard = FileClipboard & { stops?: StoppedPaste[] };

// Where moving to the recycle bin stopped, by the scope of the folder.
type StoppedRemoval = { scope: string; done: number; unsent: number; name: string; reason: string };

// The server answers a taken name before it writes anything.
const nameTaken = (caught: unknown) =>
  caught instanceof APIError && caught.status === 409 && caught.code === "name_conflict";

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
    reread,
    refreshVolume,
    listingFresh,
  } = useFileListing(receiptTarget);
  // Nothing is written into a receipt target before its listing is read.
  // An automatic refresh of a listing already read does not hold it back.
  const unverified = receiptTarget && (loading || Boolean(listingError || spaceError || receiptSpaceMissing));
  const [query, setQuery] = useState("");
  const [view, setView] = useState<FileView>("list");
  // Shift keeps the last-clicked anchor even if a modifier click deselected it.
  const [selectedItemID, setSelectedItemID] = useState("");
  const [selectedItemIDs, setSelectedItemIDs] = useState<string[]>([]);
  // On a touch screen a long press starts choosing several items; taps then
  // add to or take from the selection until nothing shown is selected.
  const [longPressed, setLongPressed] = useState(false);
  const [collapsedSpaceIDs, setCollapsedSpaceIDs] = useState<string[]>([]);
  const [clipboard, setClipboard] = useState<PasteClipboard>();
  const stoppedHere = clipboard?.stops?.find((stop) => stop.spaceID === spaceID && stop.parentID === parentID);
  const unpasted =
    clipboard && stoppedHere
      ? clipboard.entries.length - clipboard.entries.findIndex((entry) => entry.id === stoppedHere.sourceID)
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
  const [renameError, setRenameError] = useState<RenameError>();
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
      setSelectedItemID("");
      setSelectedItemIDs([]);
    }
    setPendingDelete(undefined);
    setContextMenu(undefined);
  }
  const intentHandled = useEffectEvent(onIntentHandled);
  useEffect(() => {
    if (intent) intentHandled(intent);
  }, [intent]);
  useEffect(() => {
    if (!pendingDelete && !renaming && !uploadMenuOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || activity || composing(event)) return;
      setPendingDelete(undefined);
      setRenaming(undefined);
      setUploadMenuOpen(false);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [pendingDelete, renaming, uploadMenuOpen, activity]);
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
  const creatingFolder = creatingDirectory && !viewing;
  const showResources = selectedSpace?.kind === "private" && !viewing && trail.length === 0;
  const opens = touchScreen() ? "点按" : "双击";
  const browserItems = useMemo(
    () => [...(showResources ? personalFileResources : []), ...entries.map((entry) => browserItem(entry, opens))],
    [entries, opens, showResources],
  );
  // Searching changes visibility, not the folder's existing order.
  const orderedItems = useMemo(() => sortFiles(browserItems, order), [browserItems, order]);
  const normalizedQuery = query.trim().toLocaleLowerCase("zh-CN");
  const visibleItems = orderedItems.filter((item) =>
    `${item.name} ${item.type}`.toLocaleLowerCase("zh-CN").includes(normalizedQuery),
  );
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
    !creatingDirectory &&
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

  const available = selectionCommands({
    items: selectedItems,
    item: selectedItem,
    order,
    clipboard,
    spaceID,
    parentID,
    viewing: Boolean(viewing),
    loading: loading || unverified,
    busy: Boolean(activity),
  });
  // At a stopped destination, only the explicit continuation may send writes.
  const can = {
    ...available,
    paste: available.paste && !stoppedHere,
    rename: available.rename && !listingUnavailable,
  };
  const pasteReady = available.paste && (!stoppedHere?.unsure || listingFresh);
  const removalHere = stoppedRemoval?.scope === orderScope ? stoppedRemoval : undefined;
  const canRemove = can.mutate && !listingUnavailable;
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
    setReselect(confirmationUnavailable ? (listingUnavailable ? undefined : "unavailable") : "changed");
  } else if (pendingDelete && !activity && !canRemove) setPendingDelete(undefined);
  const canCreate = Boolean(spaceID) && !viewing && !activity && !unverified;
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
  // Enter can open a focused row without changing the selection. While the
  // viewer is open its file owns the read, shared with matching details.
  const viewingFile = viewable[viewingIndex];
  const textPreview = useTextPreview(
    viewingFile ? browserItem(viewingFile) : selectedItem,
    viewingFile ? 1 : selectedItems.length,
  );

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
  const rediscoverReceipt = receiptTarget && Boolean(receiptSpaceMissing || spaceError);
  const refreshAll = () => {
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
  const makeDirectory = async (name: string, form: HTMLFormElement): Promise<WriteFailure | undefined> => {
    const visit = activeVisit.current;
    if (!canCreate || !visit) return;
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
      const failure = await afterFailedWrite(caught, reread);
      const visible = activeVisit.current;
      if (visible === visit && form.isConnected) return failure;
      if (visible?.userID === visit.userID)
        toast({ tone: "error", text: `新建“${locationName} / ${name}”：${failure.text}` });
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
    if (!clipboard || continuation !== stoppedHere || !pasteReady) return;
    const { entries: sources, mode } = clipboard;
    const visit = activeVisit.current;
    const start = continuation ? sources.findIndex((source) => source.id === continuation.sourceID) : 0;
    const pending = sources.slice(start);
    const consumed = new Set<string>();
    const otherStops = clipboard.stops?.filter((stop) => stop !== continuation) ?? [];
    // Skipping an item that failed for another reason applies to that item only.
    const choice = continuation?.taken ? answer : continuation?.choice;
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
      // The same name goes out again: if the first request took effect after
      // all, the name is taken now and is asked about, not pasted twice.
      const resent = stopped && !stopped.taken ? stopped.name : undefined;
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
      const stops = otherStops.filter((prior) => !consumed.has(prior.sourceID));
      const next = left.length ? { mode, entries: left, stops: stop ? [...stops, stop] : stops } : undefined;
      setClipboard((current) => (current === clipboard ? next : current));
    };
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
      const source = pending[done + skipped];
      const inside = trail.some((folder) => folder.id === source.id);
      const conflict = nameTaken(caught);
      const reason = inside ? "文件夹不能放进它自己里面" : refusalReason(caught);
      // A move to another space can finish its copy before it is refused.
      const copied = !inside && !conflict && mode === "move" && source.spaceId !== spaceID;
      settle({
        spaceID,
        parentID,
        sourceID: source.id,
        confirmed: (continuation?.confirmed ?? 0) + done,
        skipped: (continuation?.skipped ?? 0) + skipped,
        name: targetName,
        reason: reason && copied ? `${reason}；目标目录可能已生成副本` : reason,
        taken: conflict,
        unsure: copied || !reason,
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
  // renameFailed says in the dialog why the name was not saved. The list it
  // reads again closes the dialog when the item has changed.
  const renameFailed = async (caught?: unknown) => {
    const failure = await afterFailedWrite(caught, reread);
    setRenameError({ ...failure, invalidName: nameErrorText(caught) !== undefined });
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
      await renameFailed(caught);
    } finally {
      setActivity("");
    }
  };
  const removeEntry = async () => {
    if (!pendingDelete?.length || !canRemove || retired) return;
    let done = 0;
    setStoppedRemoval(undefined);
    setActivity(`正在移动 ${pendingDelete.length} 个项目…`);
    try {
      for (const entry of pendingDelete) {
        // not_found stops too: a file saved again over SMB has another ID and
        // is still in the folder.
        await deleteFile(entry);
        done++;
      }
    } catch (caught) {
      setStoppedRemoval({
        scope: orderScope,
        done,
        unsent: pendingDelete.length - done - 1,
        name: pendingDelete[done].name,
        reason: refusalReason(caught),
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
      if (!focused) return;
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
        {clipboard && (
          <div className={styles.fileClipboardState} role="status">
            {clipboard.mode === "copy" ? "已复制" : "已剪切"}
            {clipboard.entries.length === 1 ? `“${clipboard.entries[0].name}”` : ` ${clipboard.entries.length} 个项目`}
            {clipboard.mode === "move" && clipboard.entries.some((entry) => entry.spaceId !== spaceID) && (
              <span>；跨空间移动后，源内容保留在原空间回收站，清空或到期前仍占用容量。</span>
            )}
          </div>
        )}

        {stoppedHere && !viewing && (
          <div className={`${styles.statusBanner} ${styles.pasteStop}`} role="alert">
            <CircleAlert />
            <span>
              已粘贴 {stoppedHere.confirmed} 项，{stoppedHere.skipped > 0 && `跳过 ${stoppedHere.skipped} 项，`}还剩{" "}
              {unpasted} 项。“{stoppedHere.name}”
              {stoppedHere.reason ? `未粘贴：${stoppedHere.reason}` : `粘贴时${noAnswer("目标目录")}`}。
              {stoppedHere.taken && unpasted > 1 && "这一批的同名项目都按你的选择处理。"}
            </span>
            <div>
              <button disabled={!pasteReady} onClick={() => void pasteEntry(stoppedHere, "skip")}>
                <SkipForward />
                跳过
              </button>
              {stoppedHere.taken ? (
                <button disabled={!pasteReady} onClick={() => void pasteEntry(stoppedHere, "rename")}>
                  <CopyPlus />
                  保留两者
                </button>
              ) : (
                // A folder can never go into itself.
                !trail.some((folder) => folder.id === stoppedHere.sourceID) && (
                  <button disabled={!pasteReady} onClick={() => void pasteEntry(stoppedHere)}>
                    <Play />
                    继续
                  </button>
                )
              )}
            </div>
          </div>
        )}

        {removalHere && !viewing && (
          <div className={`${styles.statusBanner} ${styles.error}`} role="alert">
            <CircleAlert />
            <span>
              {removalHere.done > 0 && `已完成 ${removalHere.done} 项。`}“{removalHere.name}”
              {removalHere.reason ? `未移到回收站：${removalHere.reason}` : `移到回收站时${noAnswer()}`}。
              {removalHere.unsent > 0 && `另有 ${removalHere.unsent} 项没有处理。`}
            </span>
          </div>
        )}

        {creatingFolder && (
          <NewFolderForm
            busy={!canCreate}
            onKeyDown={handleCreateFolderEscape}
            onCreate={makeDirectory}
            onReread={reload}
            onCancel={() => setCreatingDirectory(false)}
          />
        )}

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
        {!viewing && spaceID && (
          <FileUploadControl
            key={orderScope}
            pickerRef={pickerRef}
            enabled={Boolean(uploadTarget)}
            menuOpen={Boolean(uploadTarget) && uploadMenuOpen}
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
        <FileStatusBar
          shown={visibleItems}
          total={browserItems.length}
          filtered={Boolean(query)}
          spaceID={spaceID}
          view={view}
          preparingDownloads={preparing}
          onOpenTransfers={onOpenTransfers}
        />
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
        textPreview={textPreview?.id === selectedID ? textPreview : undefined}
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
          content={textPreview}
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
          onReread={() => {
            setActivity("正在读取目录…");
            void renameFailed().finally(() => setActivity(""));
          }}
          onSubmit={(event) => void renameEntry(event)}
        />
      )}
    </div>
  );
}
