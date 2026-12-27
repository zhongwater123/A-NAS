import { type Dispatch, type SetStateAction, useLayoutEffect, useMemo, useRef, useState } from "react";

import { APIError, watchSession } from "../api/client";
import type { FamilyBaby } from "../family/api";
import { endViewing } from "../settings/api";
import type { useDialogs, useToasts } from "../ui/feedback";
import type { AISwitch } from "./AISettings";
import {
  addToAlbum,
  copyPhoto,
  createAlbum,
  deleteAlbum,
  downloadURL,
  emptyPhotoTrash,
  hideAILabel,
  listPhotoTrash,
  mergePeople,
  type PhotoAlbum,
  type PhotoAsset,
  type PhotoLibrary,
  type PhotoPerson,
  purgePhoto,
  removeFromAlbum,
  removeFromPerson,
  removePhotoTag,
  renameAlbum,
  restorePhoto,
  setLibraryPeople,
  setLibraryTexts,
  trashPhoto,
  updatePerson,
} from "./api";
import { assetsLabel, type Caller, libraryName, libraryOf, messageOf, type Place, runEach } from "./model";
import { personName } from "./People";
import type { useSelection } from "./selection";
import { undoRemoveFromAlbum, undoRemovePhotoTag } from "./undoReceipts";

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

type UndoPlace = Extract<Place, { kind: "album" | "tag" }>;

interface Options {
  place?: Place;
  setPlace: (place: Place) => void;
  setPlaceState: Dispatch<SetStateAction<Place | undefined>>;
  caller: Caller;
  mine?: PhotoLibrary;
  sideLibrary?: PhotoLibrary;
  viewingLibrary?: PhotoLibrary;
  selection: ReturnType<typeof useSelection>;
  viewAssets: PhotoAsset[];
  setHidden: Dispatch<SetStateAction<ReadonlySet<string>>>;
  setAlbumsKey: Dispatch<SetStateAction<number>>;
  refreshKey: number;
  setRefreshKey: Dispatch<SetStateAction<number>>;
  setLibraries: Dispatch<SetStateAction<PhotoLibrary[] | undefined>>;
  loadLibraries: () => Promise<void>;
  dialogs: ReturnType<typeof useDialogs>;
  toast: ReturnType<typeof useToasts>["toast"];
  reportError: (message: string) => void;
  // The babies of 家庭中心 whose channels photos can join, and how to open one.
  babies: FamilyBaby[];
  onOpenFamily?: (babyId: string) => void;
}

// usePhotoActions is what the window does to photos and to the album, person,
// tag or trash shown, with the dialogs that choose what to do it with. An
// action on several photos takes them one at a time, shows how far it is in
// busy, says in a toast how it went and takes the photos it moved out of the
// view.
export function usePhotoActions({
  place,
  setPlace,
  setPlaceState,
  caller,
  mine,
  sideLibrary,
  viewingLibrary,
  selection,
  viewAssets,
  setHidden,
  setAlbumsKey,
  refreshKey,
  setRefreshKey,
  setLibraries,
  loadLibraries,
  dialogs,
  toast,
  reportError,
  babies,
  onOpenFamily,
}: Options) {
  const [picker, setPicker] = useState<PhotoAsset[]>();
  const [channelPicker, setChannelPicker] = useState<PhotoAsset[]>();
  const [photoPicker, setPhotoPicker] = useState<PhotoAlbum>();
  const [busy, setBusy] = useState<{ label: string; done: number; total: number }>();
  const [emptying, setEmptying] = useState(false);
  // Hide markers belong to one visit. Leaving and reopening even the same
  // group reads again and can hide photos in a newer operation.
  const groupKey =
    place?.kind === "album"
      ? `album:${place.album.id}`
      : place?.kind === "tag"
        ? JSON.stringify([place.viewing, place.tag.name])
        : place?.kind === "trash"
          ? `trash:${place.libraryId}`
          : place
            ? ""
            : undefined;
  const currentVisit = useRef<symbol | undefined>(undefined);
  useLayoutEffect(() => {
    currentVisit.current = groupKey === undefined ? undefined : Symbol(groupKey);
    return () => {
      currentVisit.current = undefined;
    };
  }, [groupKey]);
  const byId = useMemo(() => new Map(viewAssets.map((asset) => [asset.id, asset])), [viewAssets]);
  const chosen = useMemo(
    () => [...selection.selected].map((id) => byId.get(id)).filter((asset): asset is PhotoAsset => Boolean(asset)),
    [selection.selected, byId],
  );
  const hide = (ids: string[]) => setHidden((current) => new Set([...current, ...ids]));
  const unhide = (ids: string[]) => setHidden((current) => new Set([...current].filter((id) => !ids.includes(id))));

  const batch = async <R>(label: string, assets: PhotoAsset[], action: (asset: PhotoAsset) => Promise<R>) => {
    setBusy({ label, done: 0, total: assets.length });
    const result = await runEach(assets, action, (done) => setBusy({ label, done, total: assets.length }));
    setBusy(undefined);
    return { ...result, details: result.failed.map((failure) => `${failure.item.name}：${messageOf(failure.error)}`) };
  };
  const report = (text: string, failed: string[], extra?: { action?: { label: string; run: () => void } }) => {
    if (failed.length) toast({ text: `${text}；${failed.length} 张未成功`, tone: "error", details: failed, ...extra });
    else toast({ text, ...extra });
  };

  const undoRemoval = async (
    origin: UndoPlace,
    visit: symbol | undefined,
    assets: PhotoAsset[],
    putBack: (asset: PhotoAsset) => Promise<PhotoAsset>,
  ) => {
    const { succeeded, failed } = await runEach(assets, putBack);
    const current = currentVisit.current;
    // The window is closed, and its toasts with it: nothing is left to tell.
    if (!current) return;
    const sameVisit = current === visit;
    if (sameVisit && succeeded.length) {
      unhide(succeeded.map(({ item }) => item.id));
      // A refresh since the removal may have replaced the grid without
      // these photos, or still be on its way. Only then read it again.
      setRefreshKey((current) => (current === refreshKey ? current : current + 1));
    }
    if (origin.kind === "album") setAlbumsKey((value) => value + 1);

    const group = origin.kind === "album" ? "相册" : "标签";
    const name = origin.kind === "album" ? origin.album.name : origin.tag.name;
    const confirmed = `已撤销 ${succeeded.length} 张`;
    const verify = `请重新打开${group}核对。`;
    if (!failed.length) {
      toast({ text: `${group}“${name}”：${confirmed}${sameVisit ? "" : `。${verify}`}` });
      return;
    }
    // A write can have happened even if its response is an error or lost.
    const unconfirmed = `${failed.length} 张未确认撤销。${verify}`;
    toast({
      text: `${group}“${name}”：${succeeded.length ? `${confirmed}，` : ""}${unconfirmed}`,
      tone: "error",
      details: failed.map(({ item, error }) => {
        const reason =
          error instanceof APIError && error.code === "malformed_response"
            ? "未收到与这张照片匹配的完整回执"
            : messageOf(error);
        return `${item.name}：${reason}`;
      }),
    });
  };

  const restore = async (assets: PhotoAsset[], fromTrash = false) => {
    const result = await batch("正在恢复", assets, (asset) => restorePhoto(asset.id));
    const ids = result.succeeded.map((entry) => entry.item.id);
    if (fromTrash) hide(ids);
    else unhide(ids);
    report(`已恢复 ${assetsLabel(result.succeeded.map((entry) => entry.item))}`, result.details);
  };
  const trash = async (assets: PhotoAsset[]) => {
    const result = await batch("正在移到回收站", assets, (asset) => trashPhoto(asset.id));
    const moved = result.succeeded.map((entry) => entry.item);
    hide(moved.map((asset) => asset.id));
    selection.clear();
    setAlbumsKey((value) => value + 1);
    report(
      `已移到回收站：${moved.length} 张`,
      result.details,
      moved.length ? { action: { label: "撤销", run: () => void restore(moved) } } : undefined,
    );
  };
  const addTo = async (album: PhotoAlbum, assets: PhotoAsset[]) => {
    setPicker(undefined);
    const result = await batch(`正在加入“${album.name}”`, assets, (asset) => addToAlbum(album.id, asset.id));
    const copied = result.succeeded.filter((entry) => entry.item.libraryId !== album.libraryId).length;
    selection.clear();
    setAlbumsKey((value) => value + 1);
    if (place?.kind === "album" && place.album.id === album.id) setRefreshKey((value) => value + 1);
    report(
      `已加入相册“${album.name}”${copied ? `，其中 ${copied} 张已复制到${libraryName(caller, libraryOf(caller, album.libraryId))}` : ""}`,
      result.details,
      place?.kind === "album" && place.album.id === album.id
        ? undefined
        : { action: { label: "查看", run: () => setPlace({ kind: "album", libraryId: album.libraryId, album }) } },
    );
  };
  const createAndAdd = async (library: PhotoLibrary, name: string, assets: PhotoAsset[]) => {
    try {
      await addTo(await createAlbum(library.id, name), assets);
    } catch (caught) {
      setPicker(undefined);
      reportError(messageOf(caught));
    }
  };
  // addedToChannel says which channels photos joined, and opens the first.
  const addedToChannel = (added: FamilyBaby[]) => {
    setChannelPicker(undefined);
    selection.clear();
    if (!added.length) {
      toast({ text: "这些照片都已在频道中" });
      return;
    }
    toast({
      text: `已加入${added.map((baby) => baby.nickname || baby.name).join("、")}的频道`,
      action: onOpenFamily ? { label: "查看", run: () => onOpenFamily(added[0].id) } : undefined,
    });
  };
  const copyTo = async (library: PhotoLibrary, assets: PhotoAsset[]) => {
    const result = await batch(`正在复制到${libraryName(caller, library)}`, assets, (asset) =>
      copyPhoto(asset.id, library.id),
    );
    selection.clear();
    report(`已复制 ${result.succeeded.length} 张到${libraryName(caller, library)}`, result.details, {
      action: { label: "查看", run: () => setPlace({ kind: "timeline", libraryId: library.id }) },
    });
  };
  const removeFromCurrentAlbum = async (assets: PhotoAsset[]) => {
    if (place?.kind !== "album") return;
    const album = place.album;
    const visit = currentVisit.current;
    const selectedAtStart = selection.selected;
    const result = await batch("正在移出相册", assets, (asset) => removeFromAlbum(album.id, asset.id));
    const removed = result.succeeded.map((entry) => entry.item);
    if (visit && currentVisit.current === visit) {
      const ids = removed.map((asset) => asset.id);
      hide(ids);
      selection.finishRemoval(selectedAtStart, ids);
    }
    // The album list counts photos wherever the member went meanwhile.
    setAlbumsKey((value) => value + 1);
    report(
      `已从“${album.name}”移出 ${removed.length} 张，照片仍在图库中`,
      result.details,
      removed.length
        ? {
            action: {
              label: "撤销",
              run: () => void undoRemoval(place, visit, removed, (asset) => undoRemoveFromAlbum(album.id, asset)),
            },
          }
        : undefined,
    );
  };
  // A wrong photo leaves the AI cluster for good; it stays in the library.
  const takeOutOfCluster = async (assets: PhotoAsset[]) => {
    if (place?.kind !== "cluster") return;
    const label = place.label;
    const result = await batch("正在移出", assets, (asset) => hideAILabel(asset.id, label.id));
    hide(result.succeeded.map((entry) => entry.item.id));
    selection.clear();
    report(`已从“${label.name}”移出 ${result.succeeded.length} 张，照片仍在图库中`, result.details);
  };
  // A photo taken out of a person stays out: local AI never puts it back.
  const takeOutOfPerson = async (assets: PhotoAsset[]) => {
    if (place?.kind !== "person") return;
    const person = place.person;
    const result = await batch("正在移出", assets, async (asset) => {
      await removeFromPerson(person.id, asset.id);
      return asset;
    });
    hide(result.succeeded.map((entry) => entry.item.id));
    selection.clear();
    report(`已从“${personName(person)}”移出 ${result.succeeded.length} 张，照片仍在图库中`, result.details);
  };
  const [merging, setMerging] = useState<PhotoPerson>();
  // Changing a person shows the change at once and keeps the place.
  const changePerson = async (change: { name?: string; hidden?: boolean }) => {
    if (place?.kind !== "person") return;
    try {
      setPlaceState({ ...place, person: await updatePerson(place.person.id, change) });
    } catch (caught) {
      reportError(messageOf(caught));
    }
  };
  const namePerson = async () => {
    if (place?.kind !== "person") return;
    const person = place.person;
    const name = await dialogs.prompt({
      title: person.name ? `给“${person.name}”改名` : person.kind === "person" ? "这是谁？" : "它叫什么？",
      label: "名字",
      value: person.name,
      confirm: "保存",
      maxLength: 40,
    });
    if (name === undefined || name === person.name) return;
    await changePerson({ name });
    if (name) toast({ text: `搜索“${name}”就能找到 TA 的照片` });
  };
  const mergeInto = async (into: PhotoPerson) => {
    if (place?.kind !== "person") return;
    const from = place.person;
    setMerging(undefined);
    try {
      const merged = await mergePeople(from.id, into.id);
      setPlace({ kind: "person", viewing: place.viewing, person: merged });
      toast({ text: `已把${from.name ? `“${from.name}”` : "这些照片"}合并到“${personName(merged)}”` });
    } catch (caught) {
      reportError(messageOf(caught));
    }
  };
  const [aiSettings, setAISettings] = useState(false);
  // Off clears what local AI found, so it asks first; on starts at once.
  const setAISwitch = async (library: PhotoLibrary, which: AISwitch, on: boolean) => {
    const name = libraryName(caller, library);
    const people = which === "people";
    if (
      !on &&
      !(await dialogs.confirm(
        people
          ? {
              title: `关闭${name}的人物与宠物？`,
              message:
                "这个图库里识别出的人脸与宠物会被删除，本地 AI 也不再识别新照片。起的名字和做过的更正会保留，重新开启后随识别结果回来。",
              confirm: "关闭并删除",
              danger: true,
            }
          : {
              title: `关闭${name}的照片中的文字？`,
              message:
                "这个图库里读出的文字会被删除，本地 AI 也不再读取新照片的文字。成员做过的更正和修改记录会保留，重新开启后随读取结果回来。",
              confirm: "关闭并删除",
              danger: true,
            },
      ))
    )
      return;
    try {
      const changed = people ? await setLibraryPeople(library.id, on) : await setLibraryTexts(library.id, on);
      setLibraries((items) =>
        items?.map((item) =>
          item.id === changed.id
            ? { ...item, people: changed.people, texts: changed.texts, canSetPeople: changed.canSetPeople }
            : item,
        ),
      );
      setRefreshKey((key) => key + 1);
      const label = people ? "人物与宠物" : "照片中的文字";
      toast({
        text: on
          ? `已开启${name}的${label}，本地 AI 会在空闲时${people ? "重新识别" : "读取"}`
          : `已关闭${name}的${label}`,
      });
    } catch (caught) {
      reportError(messageOf(caught));
    }
  };
  // Taking a tag off leaves the photos in the library and in their albums.
  const untag = async (assets: PhotoAsset[]) => {
    if (place?.kind !== "tag") return;
    const name = place.tag.name;
    const visit = currentVisit.current;
    const selectedAtStart = selection.selected;
    const result = await batch("正在去掉标签", assets, (asset) => removePhotoTag(asset.id, name));
    const untagged = result.succeeded.map((entry) => entry.item);
    if (visit && currentVisit.current === visit) {
      const ids = untagged.map((asset) => asset.id);
      hide(ids);
      selection.finishRemoval(selectedAtStart, ids);
    }
    report(
      `已从 ${untagged.length} 张照片上去掉“${name}”`,
      result.details,
      untagged.length
        ? {
            action: {
              label: "撤销",
              run: () => void undoRemoval(place, visit, untagged, (asset) => undoRemovePhotoTag(name, asset)),
            },
          }
        : undefined,
    );
  };
  const purge = async (assets: PhotoAsset[]) => {
    const visit = currentVisit.current;
    const signedIn = watchSession();
    if (
      !(await dialogs.confirm({
        title: `永久删除 ${assetsLabel(assets)}？`,
        message: "永久删除后无法恢复，照片会从所有相册中移除。",
        confirm: "永久删除",
        danger: true,
      }))
    )
      return;
    if (!signedIn() || currentVisit.current !== visit) return;
    const result = await batch("正在永久删除", assets, purgePhoto);
    if (!signedIn() || currentVisit.current !== visit) return;
    hide(result.succeeded.map((entry) => entry.item.id));
    selection.clear();
    if (result.failed.length) {
      setRefreshKey((value) => value + 1);
      const changed = result.failed.find(
        ({ error }) =>
          error instanceof APIError && (error.code === "trash_changed" || error.code === "trash_unverified"),
      );
      const done = result.succeeded.length ? `已永久删除 ${result.succeeded.length} 项，` : "";
      toast({
        text: `${done}${result.failed.length} 项未确认删除。${changed ? messageOf(changed.error) : "请核对回收站"}`,
        tone: "error",
        details: result.details,
      });
      return;
    }
    report(`已永久删除 ${assetsLabel(assets)}`, result.details);
  };
  const download = async (assets: PhotoAsset[]) => {
    if (
      assets.length > 10 &&
      !(await dialogs.confirm({
        title: `下载 ${assets.length} 张原图？`,
        message: "浏览器会逐张下载，并可能询问是否允许下载多个文件。",
        confirm: "下载",
      }))
    )
      return;
    for (const [position, asset] of assets.entries()) {
      const link = document.createElement("a");
      link.href = downloadURL(asset.id);
      link.download = asset.motion?.kind === "live-photo" ? asset.name.replace(/\.[^.]+$/, "") + ".zip" : asset.name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      if (position < assets.length - 1) await sleep(350);
    }
  };
  const newAlbum = async (library = sideLibrary) => {
    if (!library || library.viewing) return;
    const name = await dialogs.prompt({
      title: `在${libraryName(caller, library)}新建相册`,
      label: "相册名称",
      confirm: "创建",
      maxLength: 100,
    });
    if (!name) return;
    try {
      const album = await createAlbum(library.id, name);
      setAlbumsKey((value) => value + 1);
      setPlace({ kind: "album", libraryId: library.id, album });
    } catch (caught) {
      reportError(messageOf(caught));
    }
  };
  const renameCurrentAlbum = async () => {
    if (place?.kind !== "album") return;
    const name = await dialogs.prompt({
      title: "重命名相册",
      label: "相册名称",
      value: place.album.name,
      confirm: "重命名",
      maxLength: 100,
    });
    if (!name || name === place.album.name) return;
    try {
      const album = await renameAlbum(place.album.id, name);
      setPlaceState({ ...place, album });
      setAlbumsKey((value) => value + 1);
    } catch (caught) {
      reportError(messageOf(caught));
    }
  };
  const deleteCurrentAlbum = async () => {
    if (place?.kind !== "album") return;
    if (
      !(await dialogs.confirm({
        title: `删除相册“${place.album.name}”？`,
        message: "只删除这个分组，其中的照片会留在图库和其他相册里。",
        confirm: "删除相册",
        danger: true,
      }))
    )
      return;
    try {
      await deleteAlbum(place.album.id);
      setAlbumsKey((value) => value + 1);
      setPlace({ kind: "albums", libraryId: place.libraryId });
      toast({ text: `已删除相册“${place.album.name}”` });
    } catch (caught) {
      reportError(messageOf(caught));
    }
  };
  const emptyTrash = async () => {
    if (place?.kind !== "trash" || emptying) return;
    const visit = currentVisit.current;
    const signedIn = watchSession();
    const current = () => signedIn() && currentVisit.current === visit;
    setEmptying(true);
    try {
      // Keep the revision and the count together across the confirmation.
      const { items, revision } = await listPhotoTrash(place.libraryId);
      if (!current()) return;
      if (typeof revision !== "string" || !revision.trim()) throw new APIError(0, "trash_unverified");
      if (!items.length) {
        setRefreshKey((value) => value + 1);
        toast({ text: "回收站是空的" });
        return;
      }
      const confirmed = await dialogs.confirm({
        title: "清空回收站？",
        message: `将永久删除回收站中的 ${assetsLabel(items)}，无法恢复。`,
        confirm: "清空回收站",
        danger: true,
      });
      if (!confirmed || !current()) return;
      const purged = await emptyPhotoTrash(place.libraryId, revision);
      if (!current()) return;
      if (purged !== items.length) throw new APIError(200, "malformed_response");
      selection.clear();
      setRefreshKey((value) => value + 1);
      toast({ text: `已永久删除 ${assetsLabel(items)}` });
    } catch (caught) {
      if (!current()) return;
      setRefreshKey((value) => value + 1);
      reportError(messageOf(caught));
    } finally {
      setEmptying(false);
    }
  };
  const stopViewing = async () => {
    if (!viewingLibrary?.viewing) return;
    try {
      await endViewing(viewingLibrary.viewing.grantId);
      await loadLibraries();
      if (mine) setPlace({ kind: "timeline", libraryId: mine.id });
    } catch (caught) {
      reportError(messageOf(caught));
    }
  };

  // Photos dragged onto the sidebar.
  const assetsFor = (ids: string[]) =>
    ids.map((id) => byId.get(id)).filter((asset): asset is PhotoAsset => Boolean(asset));
  const dropOnAlbum = (album: PhotoAlbum, ids: string[]) => {
    const assets = assetsFor(ids);
    if (assets.length) void addTo(album, assets);
  };
  const dropOnLibrary = (library: PhotoLibrary, ids: string[]) => {
    const assets = assetsFor(ids).filter((asset) => asset.libraryId !== library.id);
    if (assets.length) void copyTo(library, assets);
  };

  return {
    chosen,
    busy,
    picker,
    setPicker,
    babies,
    channelPicker,
    setChannelPicker,
    addedToChannel,
    photoPicker,
    setPhotoPicker,
    merging,
    setMerging,
    aiSettings,
    setAISettings,
    restore,
    trash,
    addTo,
    createAndAdd,
    copyTo,
    removeFromCurrentAlbum,
    takeOutOfCluster,
    takeOutOfPerson,
    changePerson,
    namePerson,
    mergeInto,
    setAISwitch,
    untag,
    purge,
    download,
    newAlbum,
    renameCurrentAlbum,
    deleteCurrentAlbum,
    emptyTrash,
    emptying,
    stopViewing,
    dropOnAlbum,
    dropOnLibrary,
  };
}

export type PhotoActions = ReturnType<typeof usePhotoActions>;
