import { ChevronRight, Folder, FolderPlus, HardDrive, LoaderCircle, Users, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { FileEntry, Space } from "../api.generated";
import { createDirectory, listEntries, listSpaces } from "../files/api";
import { formatBytes } from "../lib/bytes";
import { type Job, requestKey, type Share, saveShare } from "./api";
import { errorText, leaf } from "./format";
import palette from "./palette.module.css";
import { EntryTile } from "./parts";
import styles from "./shares.module.css";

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
    // With at most two lengths, check their exact boundaries without walking deep paths.
    if (lengths.size <= 2) {
      for (const length of lengths) {
        if (path[length] === "/" && paths.has(path.slice(0, length))) return true;
      }
      return false;
    }

    // For larger sets, visit actual separators and only look up prefixes that can match.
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
  onSaved: (job: Job, place: string) => void;
}) {
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [spaceId, setSpaceId] = useState("");
  const [trail, setTrail] = useState<FileEntry[]>([]);
  const [error, setError] = useState("");
  const [working, setWorking] = useState<"" | "save" | "create">("");
  const busy = working !== "";
  const [folders, setFolders] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [naming, setNaming] = useState<string>();
  const attempt = useRef<{ signature: string; key: string } | undefined>(undefined);
  const layer = useRef<HTMLDivElement>(null);
  const parentId = trail.at(-1)?.id ?? "";
  // Each folder opened shows no folders, and saving waits, until its own are listed.
  const [listedFor, setListedFor] = useState({ spaceId, parentId });
  if (listedFor.spaceId !== spaceId || listedFor.parentId !== parentId) {
    setListedFor({ spaceId, parentId });
    if (spaceId) {
      setLoading(true);
      setFolders([]);
    }
  }
  useEffect(() => {
    let stopped = false;
    void listSpaces()
      .then((items) => {
        if (stopped) return;
        const allowed = items.filter((space) => !space.viewing && space.writable !== false);
        setSpaces(allowed);
        setSpaceId(allowed[0]?.id ?? "");
        if (!allowed.length) setLoading(false);
      })
      .catch((error) => {
        if (!stopped) {
          setError(errorText(error));
          setLoading(false);
        }
      });
    return () => {
      stopped = true;
    };
  }, []);
  useEffect(() => {
    if (!spaceId) return;
    let stopped = false;
    void listEntries(spaceId, parentId)
      .then((items) => {
        if (stopped) return;
        setFolders(items.filter((entry) => entry.kind === "directory"));
        setError("");
      })
      .catch((error) => {
        if (!stopped) setError(errorText(error));
      })
      .finally(() => {
        if (!stopped) setLoading(false);
      });
    return () => {
      stopped = true;
    };
  }, [spaceId, parentId]);
  useEffect(() => {
    layer.current?.querySelector<HTMLElement>(`.${styles.shSaveSpaces} button`)?.focus();
  }, [spaces.length]);

  const { chosen, bytes } = summarizeSelection(share.entries, entryIds);
  const summary = chosen.length === 1 ? leaf(chosen[0].path) : `${leaf(chosen[0]?.path ?? "")} 等 ${chosen.length} 项`;
  const space = spaces.find((item) => item.id === spaceId);
  const place = [space ? spaceName(space) : "", ...trail.map((entry) => entry.name)].filter(Boolean).join(" / ");
  const save = async () => {
    if (busy || loading || !spaceId) return;
    const target = { rootId: spaceId, parentId };
    const signature = JSON.stringify({ entryIds, target });
    setWorking("save");
    setError("");
    try {
      if (attempt.current?.signature !== signature) attempt.current = { signature, key: requestKey() };
      onSaved(await saveShare(share.id, { requestId: attempt.current.key, entryIds, target }), place);
    } catch (error) {
      setError(errorText(error));
    } finally {
      setWorking("");
    }
  };
  const create = async () => {
    const name = naming?.trim();
    if (!name || busy) return;
    setWorking("create");
    setError("");
    try {
      const folder = await createDirectory(spaceId, parentId, name);
      setNaming(undefined);
      setTrail((previous) => [...previous, folder]);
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
                disabled={busy}
                onClick={() => {
                  setSpaceId(item.id);
                  setTrail([]);
                  setNaming(undefined);
                }}
              >
                {item.kind === "private" ? <HardDrive /> : <Users />}
                <span>{spaceName(item)}</span>
              </button>
            ))}
          </nav>
          <div className={styles.shSaveBrowser}>
            <nav className={styles.shCrumbs} aria-label="保存位置">
              <button disabled={!trail.length || busy} onClick={() => setTrail([])}>
                {space ? spaceName(space) : "—"}
              </button>
              {trail.map((entry, index) => (
                <span key={entry.id}>
                  <ChevronRight />
                  <button
                    disabled={index === trail.length - 1 || busy}
                    onClick={() => setTrail((previous) => previous.slice(0, index + 1))}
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
                    disabled={busy || !naming.trim()}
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
              ) : !spaces.length ? (
                <p className={styles.shFoldersNote}>没有可以写入的个人空间或共享文件夹</p>
              ) : (
                folders.map((entry) => (
                  <button
                    key={entry.id}
                    disabled={busy}
                    onClick={() => {
                      setNaming(undefined);
                      setTrail((previous) => [...previous, entry]);
                    }}
                  >
                    <Folder />
                    {entry.name}
                    <ChevronRight />
                  </button>
                ))
              )}
              {!loading && spaces.length > 0 && !folders.length && naming === undefined && (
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
        <footer className={styles.shDialogFoot}>
          <button
            className={`${styles.shBtn} ${styles.ghost}`}
            disabled={!spaceId || busy || naming !== undefined}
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
            disabled={busy || loading || !spaceId || naming !== undefined}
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
