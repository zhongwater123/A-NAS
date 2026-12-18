import { useQueries } from "@tanstack/react-query";
import { ArchiveRestore, ChevronRight, Download, FileSearch, History, Layers, Search, X } from "lucide-react";
import { ReactNode, useEffect, useMemo, useState } from "react";

import type { Space } from "../api.generated";
import { formatBytes } from "../lib/bytes";
import { spaceLabel } from "../lib/spaces";
import { EmptyState, EntryIcon, Notice, Spinner } from "../ui/workspace";
import workspaceStyles from "../ui/workspace.module.css";
import {
  listRemovedEntries,
  messageOf,
  type RemovedEntry,
  type SnapshotMatch,
  type SnapshotVersion,
  searchSnapshots,
  snapshotDownloadURL,
} from "./api";
import { useBackup } from "./BackupCenter";
import styles from "./backup.module.css";
import { formatCount, formatDateTime, formatDay } from "./format";
import { snapshotTitle } from "./SnapshotsPage";

const collapsedVersions = 3;
const allSpaces = "all";

interface Found<T> {
  space: Space;
  item: T;
}

// gather asks every space in scope and keeps what the reachable ones return:
// one space being unavailable should not hide the others' results.
async function gather<T>(spaces: Space[], load: (space: Space) => Promise<{ items: T[]; truncated: boolean }>) {
  const settled = await Promise.allSettled(spaces.map(async (space) => ({ space, ...(await load(space)) })));
  const reached = settled.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  const failed = settled.flatMap((result, index) =>
    result.status === "rejected" ? [{ space: spaces[index], reason: result.reason }] : [],
  );
  if (!reached.length && failed.length) throw failed[0].reason;
  return {
    items: reached.flatMap(({ space, items }) => items.map((item): Found<T> => ({ space, item }))),
    truncated: reached.some((result) => result.truncated),
    unreachable: failed.map((failure) => failure.space),
  };
}

function ReadNotice({
  children,
  label,
  onRetry,
  failed = false,
}: {
  children: ReactNode;
  label: string;
  onRetry: () => void;
  failed?: boolean;
}) {
  return (
    <Notice tone={failed ? "danger" : "warning"}>
      <span>{children}</span>
      <button type="button" className={workspaceStyles.bkLink} onClick={onRetry}>
        {label}
      </button>
    </Notice>
  );
}

export function FindPage() {
  const { spaces, data, restored, userId, queryClient } = useBackup();
  // People rarely remember which space a lost file lived in, so finding
  // starts across all of them.
  const [scope, setScope] = useState(allSpaces);
  const [query, setQuery] = useState("");
  const text = query.trim();
  const [settledText, setSettledText] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => setSettledText(text), 280);
    return () => window.clearTimeout(timer);
  }, [text]);
  const targets = useMemo(
    () => (scope === allSpaces ? spaces : spaces.filter((space) => space.id === scope)),
    [scope, spaces],
  );
  const noSnapshots = targets.every(({ id }) => !data[id]?.error && data[id]?.snapshots?.length === 0);
  const where = targets.length === 1 ? spaceLabel(targets[0]) : "所有空间";
  const reads = useQueries(
    {
      queries:
        text && text === settledText
          ? targets.map(({ id }) => ({
              queryKey: ["backup-search", userId, scope, restored, text, id],
              queryFn: ({ signal }: { signal: AbortSignal }) => searchSnapshots(id, text, signal),
              retry: false,
              gcTime: 0,
              refetchOnWindowFocus: false,
              refetchOnReconnect: false,
            }))
          : [],
    },
    queryClient,
  );
  const pending = reads.filter((read) => read.isPending || read.isFetching).length;
  const loading = Boolean(text && (text !== settledText || pending));
  const failed = reads.flatMap((read, index) =>
    read.isError && !read.isFetching ? [{ read, space: targets[index] }] : [],
  );
  const retry = () => {
    for (const { read } of failed) void read.refetch({ cancelRefetch: false });
  };
  const reached = reads.flatMap((read, index) =>
    read.isSuccess && read.data ? [{ space: targets[index], ...read.data }] : [],
  );
  const error = !loading && !reached.length && failed.length ? messageOf(failed[0].read.error) : "";
  const exact = (match: SnapshotMatch) => (match.name.toLowerCase() === text.toLowerCase() ? 0 : 1);
  const items: Found<SnapshotMatch>[] = reached
    .flatMap(({ space, items }) => items.map((item) => ({ space, item })))
    .sort((a, b) => exact(a.item) - exact(b.item));
  const result = reached.length
    ? {
        query: text,
        items,
        truncated: reached.some((read) => read.truncated),
        unreachable: failed.map(({ space }) => space),
      }
    : undefined;

  if (!spaces.length) return null;
  return (
    <div className={`${styles.bkPage} bk-find-page`}>
      <header className={styles.bkPageHead}>
        <div>
          <h2>找回文件</h2>
          <p>在{where}的快照里按名称查找；想不起名字，就看下面最近删除的项目。</p>
        </div>
        {spaces.length > 1 && (
          <div className={styles.bkHeadActions}>
            <div
              className={`${styles.bkSegmented} ${workspaceStyles.bkSegmented}`}
              role="radiogroup"
              aria-label="查找范围"
            >
              <button
                type="button"
                role="radio"
                aria-checked={scope === allSpaces}
                className={scope === allSpaces ? `${styles.active} ${workspaceStyles.active}` : ""}
                onClick={() => setScope(allSpaces)}
              >
                <Layers />
                全部空间
              </button>
              {spaces.map((space) => (
                <button
                  key={space.id}
                  type="button"
                  role="radio"
                  aria-checked={scope === space.id}
                  className={scope === space.id ? `${styles.active} ${workspaceStyles.active}` : ""}
                  onClick={() => setScope(space.id)}
                >
                  {spaceLabel(space)}
                </button>
              ))}
            </div>
          </div>
        )}
      </header>

      <label className={styles.bkSearch}>
        <Search />
        <input
          autoFocus
          value={query}
          maxLength={100}
          placeholder="输入文件名的一部分，例如“合同”或“.pdf”"
          aria-label="在快照中查找"
          onChange={(event) => setQuery(event.target.value)}
        />
        {loading && <Spinner small />}
        {query && (
          <button type="button" className={workspaceStyles.bkIconButton} aria-label="清除" onClick={() => setQuery("")}>
            <X />
          </button>
        )}
      </label>

      {error ? (
        <ReadNotice failed label="重试查找" onRetry={retry}>
          {error}
        </ReadNotice>
      ) : !query.trim() ? (
        noSnapshots ? (
          <EmptyState icon={<FileSearch />} title={`${where}还没有快照`}>
            有了快照之后，就可以在这里找回过去的文件。
          </EmptyState>
        ) : (
          <RemovedList key={scope} spaces={targets} />
        )
      ) : result && result.query === query.trim() ? (
        <>
          {result.unreachable.length > 0 && (
            <ReadNotice label="重试查找" onRetry={retry}>
              {result.unreachable.map(spaceLabel).join("、")}暂时无法查找，结果中不含它的文件。
            </ReadNotice>
          )}
          {loading && <Notice tone="warning">还有空间正在查找，以下结果暂不完整。</Notice>}
          {result.items.length === 0 && loading ? null : result.items.length === 0 ? (
            <EmptyState
              icon={<FileSearch />}
              title={`${result.unreachable.length ? "在已查找的空间中" : ""}没有找到“${result.query}”`}
            >
              {targets.length === 1 && spaces.length > 1
                ? "换一个更短的关键词，或者在全部空间中查找。"
                : "换一个更短的关键词试试，例如只输入名称里的一两个字。"}
            </EmptyState>
          ) : (
            <>
              <p className={styles.bkResultCount}>
                找到 {result.items.length} 项{result.truncated ? "，结果较多，只显示前一部分；请输入更完整的名称" : ""}
              </p>
              <ul className={styles.bkMatches} data-vnas-private="快照里找到的文件">
                {result.items.map(({ space, item }) => (
                  <MatchCard key={`${space.id}:${item.path}`} space={space} match={item} query={result.query} />
                ))}
              </ul>
            </>
          )}
        </>
      ) : (
        <div className={`${styles.bkLoading} ${styles.inline}`}>
          <Spinner />
          正在查找…
        </div>
      )}
    </div>
  );
}

function MatchCard({ space, match, query }: { space: Space; match: SnapshotMatch; query: string }) {
  const { restore } = useBackup();
  const [expanded, setExpanded] = useState(false);
  const folders = match.path.split("/").slice(0, -1);
  const versions = expanded ? match.versions : match.versions.slice(0, collapsedVersions);
  const restoreVersion = (version: SnapshotVersion) =>
    restore({
      space,
      snapshot: {
        id: version.snapshotId,
        name: snapshotTitle({ name: version.snapshotName, origin: version.origin }),
        createdAt: version.createdAt,
      },
      entry: { id: version.entryId, name: match.name, kind: match.kind },
      folders,
    });
  return (
    <li className={styles.bkMatch}>
      <header>
        <EntryIcon kind={match.kind} />
        <div className={styles.bkMatchTitle}>
          <strong>{highlight(match.name, query)}</strong>
          <small title={match.path}>{[spaceLabel(space), ...folders].join(" / ")}</small>
        </div>
        {!match.inSpace && (
          <span className={`${styles.bkBadge} ${workspaceStyles.bkBadge} ${styles.danger} ${workspaceStyles.danger}`}>
            已不在空间中
          </span>
        )}
        {match.kind === "file" && (
          <span className={`${styles.bkBadge} ${workspaceStyles.bkBadge} ${workspaceStyles.neutral}`}>
            {match.versions.length} 个版本
          </span>
        )}
      </header>
      <ol className={styles.bkVersions}>
        {versions.map((version, index) => (
          <li key={`${version.snapshotId}:${version.entryId}`}>
            <span className={`${styles.bkVersionDot}${index === 0 ? ` ${styles.newest}` : ""}`} aria-hidden="true" />
            <div className={styles.bkVersionCopy}>
              <strong>
                {match.kind === "directory"
                  ? "文件夹"
                  : version.modifiedAt
                    ? `修改于 ${formatDateTime(version.modifiedAt)}`
                    : "版本"}
                {match.kind === "file" && <span> · {formatBytes(version.sizeBytes)}</span>}
                {version.current ? (
                  <em className={styles.current}>当前版本</em>
                ) : (
                  index === 0 && match.versions.length > 1 && <em>最新</em>
                )}
              </strong>
              <small>
                {version.snapshots > 1
                  ? `保存在 ${version.snapshots} 份快照中 · ${formatDay(version.oldestAt)} 至 ${formatDay(version.createdAt)}`
                  : `保存在${snapshotTitle({ name: version.snapshotName, origin: version.origin }) === "定时快照" ? "定时快照" : `快照“${version.snapshotName}”`} · ${formatDateTime(version.createdAt)}`}
              </small>
            </div>
            <div className={styles.bkVersionActions}>
              {match.kind === "file" && (
                <a
                  className={workspaceStyles.bkIconButton}
                  href={snapshotDownloadURL(version.snapshotId, version.entryId)}
                  download={match.name}
                  aria-label={`下载这个版本的 ${match.name}`}
                  title="下载"
                >
                  <Download />
                </a>
              )}
              {/* The space already holds the current version; restoring it would only duplicate it. */}
              {!version.current && (
                <button
                  type="button"
                  className={workspaceStyles.bkRestoreButton}
                  onClick={() => restoreVersion(version)}
                >
                  <ArchiveRestore />
                  恢复
                </button>
              )}
            </div>
          </li>
        ))}
      </ol>
      {match.versions.length > collapsedVersions && (
        <button
          type="button"
          className={`${styles.bkLink} ${workspaceStyles.bkLink} ${styles.bkMore}`}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "收起" : `显示全部 ${match.versions.length} 个版本`}
        </button>
      )}
    </li>
  );
}

// RemovedList shows what the snapshots hold that is no longer in the spaces,
// most recently gone first: what people look for when they cannot recall a name.
function RemovedList({ spaces }: { spaces: Space[] }) {
  const { restore, restored, openTrash } = useBackup();
  const [result, setResult] = useState<{ items: Found<RemovedEntry>[]; truncated: boolean; unreachable: Space[] }>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const retry = () => {
    setResult(undefined);
    setError("");
    setAttempt((value) => value + 1);
  };

  // A restore brings items back into the space, so the list reloads.
  const [listedBefore, setListedBefore] = useState({ spaces, restored });
  if (listedBefore.spaces !== spaces || listedBefore.restored !== restored) {
    setListedBefore({ spaces, restored });
    setError("");
  }
  useEffect(() => {
    const controller = new AbortController();
    gather(spaces, (space) => listRemovedEntries(space.id, controller.signal))
      .then((found) => {
        if (controller.signal.aborted) return;
        // Each space lists its newest losses first; together they keep that order.
        found.items.sort((a, b) => b.item.lastSeenAt.localeCompare(a.item.lastSeenAt));
        setResult(found);
      })
      .catch((caught) => {
        if (!controller.signal.aborted) setError(messageOf(caught));
      });
    return () => controller.abort();
  }, [spaces, restored, attempt]);

  if (error)
    return (
      <ReadNotice failed label="重试比对" onRetry={retry}>
        {error}
      </ReadNotice>
    );
  if (!result)
    return (
      <div className={`${styles.bkLoading} ${styles.inline}`}>
        <Spinner />
        正在比对快照与现在的空间…
      </div>
    );
  const incomplete = result.unreachable.length > 0 && (
    <ReadNotice label="重试比对" onRetry={retry}>
      {result.unreachable.map(spaceLabel).join("、")}暂时无法比对，结果中不含它的项目。
    </ReadNotice>
  );
  if (!result.items.length) {
    const title = result.truncated
      ? "已比对的快照中没有最近删除或移走的项目"
      : incomplete
        ? "已比对的空间没有最近删除或移走的项目"
        : "快照里的文件都还在";
    return (
      <>
        {incomplete}
        {result.truncated && <Notice>只比对了较新的快照，更早的快照未纳入结果。</Notice>}
        <EmptyState icon={<FileSearch />} title={title}>
          想找改坏之前的版本，可以在上面输入文件名。
        </EmptyState>
      </>
    );
  }
  return (
    <section className="bk-removed" aria-label="最近删除或移走" data-vnas-private="快照里最近删除或移走的文件">
      <header className={styles.bkSectionHead}>
        <div>
          <h3>
            <History />
            最近删除或移走
          </h3>
          <p>快照里有、现在空间里找不到的文件和文件夹，最近不见的在前。</p>
        </div>
        <span>
          {formatCount(result.items.length)} 项{result.truncated ? "，只显示最近的一部分" : ""}
        </span>
      </header>
      {incomplete}
      <ul className={styles.bkRemovedList}>
        {result.items.map(({ space, item }) => {
          const folders = item.path.split("/").slice(0, -1);
          const size =
            item.kind === "directory"
              ? `${formatCount(item.fileCount)} 个文件 · ${formatBytes(item.sizeBytes)}`
              : formatBytes(item.sizeBytes);
          const seen = `${formatDateTime(item.lastSeenAt)} 还在`;
          const between = item.goneBy
            ? `${formatDateTime(item.lastSeenAt)} 的快照里还有，${formatDateTime(item.goneBy)} 的快照里已没有：在这之间被删除、移走或改了名`
            : `最近一份快照（${formatDateTime(item.lastSeenAt)}）之后被删除、移走或改了名`;
          return (
            <li key={`${space.id}:${item.path}`}>
              <EntryIcon kind={item.kind} />
              <div className={styles.bkRemovedCopy}>
                <strong title={item.name}>
                  {item.name}
                  {item.inTrash &&
                    (openTrash ? (
                      <button
                        type="button"
                        className={`${styles.bkBadge} ${workspaceStyles.bkBadge} ${workspaceStyles.neutral} ${workspaceStyles.link}`}
                        title="回收站里还有它，从回收站还原可以拿回删除前最后的样子"
                        onClick={openTrash}
                      >
                        在回收站中
                        <ChevronRight />
                      </button>
                    ) : (
                      <span
                        className={`${styles.bkBadge} ${workspaceStyles.bkBadge} ${workspaceStyles.neutral}`}
                        title="回收站里还有它，从回收站还原可以拿回删除前最后的样子"
                      >
                        在回收站中
                      </span>
                    ))}
                </strong>
                <small title={item.path}>{[spaceLabel(space), ...folders].join(" / ")}</small>
                <small className={styles.bkRemovedMeta}>
                  {size} · {seen}
                </small>
              </div>
              <span className={styles.bkRemovedSize}>{size}</span>
              <span className={styles.bkRemovedWhen} title={between}>
                {seen}
              </span>
              <div className={styles.bkVersionActions}>
                {item.kind === "file" && (
                  <a
                    className={workspaceStyles.bkIconButton}
                    href={snapshotDownloadURL(item.snapshotId, item.entryId)}
                    download={item.name}
                    aria-label={`下载 ${item.name}`}
                    title="下载"
                  >
                    <Download />
                  </a>
                )}
                <button
                  type="button"
                  className={workspaceStyles.bkRestoreButton}
                  aria-label={`恢复 ${item.name}`}
                  onClick={() =>
                    restore({
                      space,
                      folders,
                      inTrash: item.inTrash,
                      snapshot: {
                        id: item.snapshotId,
                        name: snapshotTitle({ name: item.snapshotName, origin: item.origin }),
                        createdAt: item.lastSeenAt,
                      },
                      entry: { id: item.entryId, name: item.name, kind: item.kind },
                    })
                  }
                >
                  <ArchiveRestore />
                  恢复
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

// highlight marks the first case-insensitive occurrence of query in text.
function highlight(text: string, query: string): ReactNode {
  const index = text.toLowerCase().indexOf(query.toLowerCase());
  if (index < 0 || !query) return text;
  return (
    <>
      {text.slice(0, index)}
      <mark>{text.slice(index, index + query.length)}</mark>
      {text.slice(index + query.length)}
    </>
  );
}
