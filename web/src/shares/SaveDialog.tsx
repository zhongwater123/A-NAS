import { useQuery } from "@tanstack/react-query";
import { ChevronRight, Folder, FolderPlus, HardDrive, LoaderCircle, Users, X } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { accessLost } from "../api/access";
import { APIError } from "../api/client";
import type { FileEntry, Space } from "../api.generated";
import { createDirectory, listEntries, listSpaces } from "../files/api";
import { foldersOnly } from "../files/usePickerEntries";
import { formatBytes } from "../lib/bytes";
import type { TransferLocation } from "../transfers/api";
import { type Job, type Share, saveShare } from "./api";
import { errorText, leaf } from "./format";
import palette from "./palette.module.css";
import { EntryTile } from "./parts";
import { sharesQueryClient } from "./queries";
import styles from "./shares.module.css";
import { useDialogAttempts } from "./useDialogAttempts";

// The spaces as the file manager names them: the shared space's stored name
// is "Shared", which the desktop shows as 共享空间 everywhere else.
const spaceName = (space: Space) => (space.kind === "shared" ? "共享空间" : "个人空间");

function summarizeSelection(entries: Share["entries"], entryIds: string[]) {
  const selected = new Set(entryIds);
  const chosen = entries.filter((entry) => selected.has(entry.id));
  if (!chosen.length) return { chosen, bytes: 0 };

  const paths = new Set(chosen.map((entry) => entry.path));
  const lengths = new Set<number>();
  let shortest = Infinity;
  let longest = 0;
  for (const path of paths) {
    lengths.add(path.length);
    shortest = Math.min(shortest, path.length);
    longest = Math.max(longest, path.length);
  }

  function hasSelectedAncestor(path: string) {
    // Cutting a deep path at every separator is slow: look up only the prefixes
    // as long as a selected path.
    for (
      let slash = path.indexOf("/", shortest);
      slash !== -1 && slash <= longest;
      slash = path.indexOf("/", slash + 1)
    ) {
      if (lengths.has(slash) && paths.has(path.slice(0, slash))) return true;
    }
    return false;
  }

  let bytes = 0;
  for (const entry of entries) {
    // Count each file once, even when both it and one or more of its ancestors are selected.
    if (!entry.isDir && (selected.has(entry.id) || hasSelectedAncestor(entry.path))) bytes += entry.size;
  }
  return { chosen, bytes };
}

// SaveDialog picks a folder the reader may write to and starts a save job on
// the NAS; it does not wait for the copy.
export function SaveDialog({
  share,
  entryIds,
  onClose,
  onSaved,
}: {
  share: Share;
  entryIds: string[];
  onClose: () => void;
  onSaved: (job: Job, place: TransferLocation) => void;
}) {
  const [discoveryClient] = useState(sharesQueryClient);
  const discovery = useQuery(
    {
      queryKey: ["shares", "save-spaces"],
      queryFn: ({ signal }) => listSpaces(signal),
      gcTime: 0,
      networkMode: "always",
    },
    discoveryClient,
  );
  const spaces = useMemo(
    () => (discovery.data ?? []).filter((space) => !space.viewing && space.writable !== false),
    [discovery.data],
  );
  const [selectedSpaceId, setSpaceId] = useState<string>();
  const firstSpaceId = discovery.isSuccess ? spaces[0]?.id : undefined;
  if (selectedSpaceId === undefined && firstSpaceId !== undefined) setSpaceId(firstSpaceId);
  const spaceId = selectedSpaceId ?? firstSpaceId ?? "";
  const space = spaces.find((item) => item.id === spaceId);
  const missingSpace = discovery.isSuccess && Boolean(selectedSpaceId) && !space;
  const [spaceProof, setSpaceProof] = useState<{ state: "unread" | "ready" | "retired"; epoch: number }>({
    state: "unread",
    epoch: 0,
  });
  const discoveryOutcome = discovery.isSuccess
    ? space
      ? "ready"
      : "retired"
    : accessLost(discovery.error)
      ? "retired"
      : undefined;
  if (discoveryOutcome && discoveryOutcome !== spaceProof.state) {
    setSpaceProof({
      state: discoveryOutcome,
      epoch: spaceProof.epoch + (discoveryOutcome === "retired" ? 1 : 0),
    });
  }
  const spaceReady = (discoveryOutcome ?? spaceProof.state) === "ready" && Boolean(space);
  const [trail, setTrail] = useState<FileEntry[]>([]);
  const [operationError, setError] = useState("");
  const [working, setWorking] = useState<"" | "save" | "create">("");
  const busy = working !== "";
  const [provenKey, setProvenKey] = useState<string>();
  const [naming, setNaming] = useState<string>();
  const begin = useDialogAttempts();
  const layer = useRef<HTMLDivElement>(null);
  const parentId = trail.at(-1)?.id ?? "";
  // A denied discovery retires the entire previous key lifetime. Even if the
  // observer still holds data, a successful discovery must get a new listing.
  const listing = useQuery(
    {
      queryKey: ["shares", "save-target", spaceId, parentId, spaceProof.epoch],
      queryFn: ({ signal }) => listEntries(spaceId, parentId, signal),
      enabled: spaceReady,
      select: foldersOnly,
      gcTime: 0,
      networkMode: "always",
    },
    discoveryClient,
  );
  const key = JSON.stringify([spaceId, parentId, spaceProof.epoch]);
  const revoked = accessLost(listing.error);
  const verified = spaceReady && !revoked && (listing.isSuccess || provenKey === key);
  const folders = verified ? (listing.data ?? []) : [];
  const loading = discovery.isLoading || listing.isLoading;
  const error =
    operationError || (discovery.error ? errorText(discovery.error) : listing.error ? errorText(listing.error) : "");
  // A transient retry may retain the current folder's last proof, but a
  // rejected destination is retired until this exact key succeeds again.
  const proven = revoked ? undefined : listing.isSuccess ? key : provenKey;
  if (proven !== provenKey) setProvenKey(proven);

  function navigate(next: FileEntry[]) {
    setError("");
    setNaming(undefined);
    setProvenKey(undefined);
    setTrail(next);
  }
  function retryRead() {
    setError("");
    if (discovery.isError || missingSpace) void discovery.refetch({ cancelRefetch: false });
    else void listing.refetch({ cancelRefetch: false });
  }
  const focusOwner = useRef<{ opener: Element | null; entered: boolean }>(undefined);
  useLayoutEffect(() => {
    focusOwner.current = { opener: layer.current?.ownerDocument.activeElement ?? null, entered: false };
  }, []);
  useEffect(() => {
    const dialog = layer.current;
    const owner = focusOwner.current;
    if (!dialog || !owner) return;
    const doc = dialog.ownerDocument;
    const active = doc.activeElement;
    const inside = active && active.isConnected && dialog.contains(active);
    // Discovery can add or replace spaces while the person is using another
    // control. Keep that focus; only place the default or recover lost focus.
    if (inside && !active.matches(":disabled")) {
      owner.entered = true;
      return;
    }
    if (active && active.isConnected && !inside && active !== doc.body && active !== doc.documentElement) {
      if (owner.entered || active !== owner.opener) return;
    }
    const first = dialog.querySelector<HTMLButtonElement>(`.${styles.shSaveSpaces} button:not(:disabled)`);
    if (!first) return;
    first.focus();
    owner.entered = true;
  }, [spaces]);

  const { chosen, bytes } = useMemo(() => summarizeSelection(share.entries, entryIds), [share.entries, entryIds]);
  const summary = chosen.length === 1 ? leaf(chosen[0].path) : `${leaf(chosen[0]?.path ?? "")} 等 ${chosen.length} 项`;
  const save = async () => {
    if (busy || !verified || !space || naming !== undefined) return;
    const request = begin();
    if (!request) return;
    const target = { rootId: spaceId, parentId };
    const signature = JSON.stringify({ shareId: share.id, entryIds, target });
    setWorking("save");
    setError("");
    try {
      const result = await request.send(signature, (requestId) => saveShare(share.id, { requestId, entryIds, target }));
      if (!request.current()) return;
      if (!result.submitted) {
        setError("本次保存未提交。已有多次提交结果未确认，仍可回到原目标重试；请先核对已有保存任务。");
        return;
      }
      onSaved(result.data, {
        spaceId,
        spaceKind: space.kind,
        folders: trail.map(({ id, name }) => ({ id, name })),
      });
    } catch (error) {
      if (request.current()) {
        setError(
          error instanceof APIError && error.code === "malformed_response"
            ? "保存结果待确认，请先核对已有保存任务，或在原目标重试。"
            : errorText(error),
        );
      }
    } finally {
      if (request.finish()) setWorking("");
    }
  };
  const create = async () => {
    const name = naming?.trim();
    if (!name || busy || !verified || !space) return;
    setWorking("create");
    setError("");
    try {
      const folder = await createDirectory(spaceId, parentId, name);
      if (
        !folder?.id ||
        folder.kind !== "directory" ||
        folder.name !== name ||
        folder.spaceId !== spaceId ||
        (folder.parentId ?? "") !== parentId
      ) {
        throw new APIError(201, "malformed_response");
      }
      // The create receipt identifies the child; it does not list that child.
      navigate([...trail, folder]);
    } catch (error) {
      setError(errorText(error));
    } finally {
      setWorking("");
    }
  };
  return (
    <div
      ref={layer}
      className={`${palette.shPalette} ${styles.shLayer}`}
      onKeyDown={(event) => {
        if (event.key === "Escape" && naming === undefined && !busy) {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <section className={`${styles.shDialog} sh-save`} role="dialog" aria-modal="true" aria-labelledby="sh-save-title">
        <header className={styles.shDialogHead}>
          <div>
            <h2 id="sh-save-title">保存到我的空间</h2>
            <p className={styles.shSaveWhat}>
              {chosen[0] && <EntryTile name={chosen[0].path} isDir={chosen[0].isDir} size="sm" />}
              <span>{summary}</span>
              {bytes > 0 && <small>{formatBytes(bytes)}</small>}
            </p>
          </div>
          <button className={styles.shIconBtn} aria-label="关闭保存位置" disabled={busy} onClick={onClose}>
            <X />
          </button>
        </header>
        <div className={styles.shSaveBody}>
          <nav className={styles.shSaveSpaces} aria-label="目标空间">
            {spaces.map((item) => (
              <button
                key={item.id}
                aria-pressed={item.id === spaceId}
                disabled={busy || accessLost(discovery.error)}
                onClick={() => {
                  setSpaceId(item.id);
                  navigate([]);
                }}
              >
                {item.kind === "private" ? <HardDrive /> : <Users />}
                <span>{spaceName(item)}</span>
              </button>
            ))}
          </nav>
          <div className={styles.shSaveBrowser}>
            <nav className={styles.shCrumbs} aria-label="保存位置">
              <button disabled={!trail.length || busy} onClick={() => navigate([])}>
                {space ? spaceName(space) : "—"}
              </button>
              {trail.map((entry, index) => (
                <span key={entry.id}>
                  <ChevronRight />
                  <button
                    disabled={index === trail.length - 1 || busy}
                    onClick={() => navigate(trail.slice(0, index + 1))}
                  >
                    {entry.name}
                  </button>
                </span>
              ))}
            </nav>
            <div className={styles.shFolders} aria-busy={loading}>
              {naming !== undefined && (
                <form
                  className={styles.shFolderNew}
                  onSubmit={(event) => {
                    event.preventDefault();
                    void create();
                  }}
                >
                  <Folder />
                  <input
                    autoFocus
                    aria-label="新文件夹名称"
                    value={naming}
                    maxLength={255}
                    placeholder="新文件夹"
                    disabled={busy}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        event.stopPropagation();
                        setNaming(undefined);
                      }
                    }}
                    onChange={(event) => setNaming(event.target.value)}
                  />
                  <button
                    type="submit"
                    className={`${styles.shBtn} primary ${styles.small}`}
                    disabled={busy || !verified || !naming.trim()}
                  >
                    创建
                  </button>
                  <button
                    type="button"
                    className={`${styles.shBtn} ${styles.small}`}
                    disabled={busy}
                    onClick={() => setNaming(undefined)}
                  >
                    取消
                  </button>
                </form>
              )}
              {loading ? (
                <p className={styles.shFoldersNote}>
                  <LoaderCircle className={styles.shSpin} />
                  正在读取文件夹…
                </p>
              ) : missingSpace ? (
                <p className={styles.shFoldersNote}>当前目标已不在可写空间列表中</p>
              ) : discovery.isSuccess && !spaces.length ? (
                <p className={styles.shFoldersNote}>没有可以写入的个人空间或共享文件夹</p>
              ) : (
                folders.map((entry) => (
                  <button key={entry.id} disabled={busy} onClick={() => navigate([...trail, entry])}>
                    <Folder />
                    {entry.name}
                    <ChevronRight />
                  </button>
                ))
              )}
              {!loading && listing.isSuccess && verified && !folders.length && naming === undefined && (
                <p className={styles.shFoldersNote}>这里没有子文件夹</p>
              )}
            </div>
          </div>
        </div>
        {error && (
          <p role="alert" className={`${styles.shAlert} ${styles.shDialogAlert}`}>
            {error}
          </p>
        )}
        {(discovery.isError || missingSpace || listing.isError) && (
          <button
            type="button"
            className={styles.shBtn}
            disabled={busy || discovery.isFetching || listing.isFetching}
            onClick={retryRead}
          >
            {discovery.isError || missingSpace ? "重试读取目标空间" : "重试读取文件夹"}
          </button>
        )}
        <footer className={styles.shDialogFoot}>
          <button
            className={`${styles.shBtn} ${styles.ghost}`}
            disabled={!verified || busy || naming !== undefined}
            onClick={() => {
              setNaming("");
            }}
          >
            <FolderPlus />
            新建文件夹
          </button>
          <span className={styles.shFootNote}>同名文件会自动改名，不会覆盖</span>
          <button className={styles.shBtn} disabled={busy} onClick={onClose}>
            取消
          </button>
          <button
            className={`${styles.shBtn} primary`}
            disabled={busy || !verified || naming !== undefined}
            onClick={() => void save()}
          >
            {working === "save" && <LoaderCircle className={styles.shSpin} />}
            {working === "save" ? "正在创建任务…" : "保存到此文件夹"}
          </button>
        </footer>
      </section>
    </div>
  );
}
