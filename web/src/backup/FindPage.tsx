import { ArchiveRestore, ChevronRight, Download, FileSearch, History, Layers, Search, X } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";

import { watchSession } from "../api/client";
import type { Space } from "../api.generated";
import { formatBytes } from "../lib/bytes";
import { spaceLabel } from "../lib/spaces";
import { EmptyState, EntryIcon, Notice, Spinner } from "../ui/workspace";
import workspaceStyles from "../ui/workspace.module.css";
import {
  listRemovedEntries,
  messageOf,
  type SnapshotMatch,
  type SnapshotVersion,
  searchSnapshots,
  snapshotDownloadURL,
} from "./api";
import { useBackup } from "./BackupCenter";
import styles from "./backup.module.css";
import { type FindProgress, type FindScope, useFindReads } from "./findReads";
import { formatCount, formatDateTime, formatDay, snapshotTitle } from "./format";

const collapsedVersions = 3;
const allSpaces = "all";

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

function ReadFeedback({ progress, search }: { progress: FindProgress; search: boolean }) {
  if (progress.expired) return <Notice tone="danger">登录已过期，请重新登录。</Notice>;
  const action = search ? "查找" : "比对";
  const result = search ? "文件" : "项目";
  const failed = progress.completed === 0 && !progress.pending.length;
  return (
    <>
      {progress.pending.length > 0 && (
        <div className={`${styles.bkLoading} ${styles.inline}`} role="status">
          <Spinner />
          <span>{search ? "正在查找…" : "正在比对快照与现在的空间…"}</span>
          <span>{progress.pending.map(spaceLabel).join("、")}</span>
        </div>
      )}
      {progress.failed.length > 0 && (
        <ReadNotice label={`重试${action}`} onRetry={progress.retry} failed={failed}>
          {progress.failed.map(({ space }) => spaceLabel(space)).join("、")}
          暂时无法{action}，结果中不含它的{result}。{failed && ` ${messageOf(progress.failed[0].reason)}`}
        </ReadNotice>
      )}
      {progress.unavailable.length > 0 && (
        <Notice>
          {progress.unavailable.map(spaceLabel).join("、")}当前不可读取，结果中不含它的{result}。
        </Notice>
      )}
    </>
  );
}

export function FindPage({ shown }: { shown: boolean }) {
  const { userId, queryClient, spaces, data, restoredBySpace } = useBackup();
  const [owner] = useState(() => ({ userId, sameSession: watchSession() }));
  // People rarely remember which space a lost file lived in, so finding
  // starts across all of them.
  const [chosen, setScope] = useState(allSpaces);
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState<string>();
  // Composition can settle after compositionend (including a final input
  // event). Only the settled field owns a search, never its phonetic text.
  const composition = useRef<"idle" | "composing" | "ended" | "retired">("idle");
  const settlement = useRef<number | undefined>(undefined);
  const cancelSettlement = useCallback(() => {
    window.clearTimeout(settlement.current);
    settlement.current = undefined;
  }, []);
  useEffect(() => cancelSettlement, [cancelSettlement]);
  const commit = (value: string) => {
    composition.current = "idle";
    cancelSettlement();
    setDraft(undefined);
    setQuery(value);
  };
  const cancelComposition = useCallback(() => {
    if (composition.current === "idle" || composition.current === "retired") return;
    composition.current = "retired";
    cancelSettlement();
    setDraft(undefined);
  }, [cancelSettlement]);
  useEffect(() => {
    if (!shown) cancelComposition();
  }, [shown, cancelComposition]);
  const scope = spaces.some(({ id }) => id === chosen) ? chosen : allSpaces;
  const targets = scope === allSpaces ? spaces : spaces.filter(({ id }) => id === scope);
  const changeScope = (id: string) => {
    if (id !== scope) cancelComposition();
    setScope(id);
  };
  const text = query.trim();
  // The input and scope can stay while the window is minimized. The result
  // owner cannot: opening, changing the term/range or switching account
  // must not reuse a settled or still-running lookup from the prior reader.
  const request = JSON.stringify([userId, scope, text, targets.map(({ id }) => id)]);
  const reading: FindScope = {
    client: queryClient,
    userId,
    spaces: targets,
    sameSession: owner.sameSession,
    // A restore renews only the reads of its destination space.
    revision: (spaceId) => restoredBySpace.get(spaceId) ?? 0,
  };
  const noSnapshots =
    targets.length > 0 && targets.every(({ id }) => !data[id]?.error && data[id]?.snapshots?.length === 0);
  const where = targets.length === 1 ? spaceLabel(targets[0]) : "所有空间";

  if (owner.userId !== userId || !owner.sameSession())
    return <Notice tone="danger">登录状态已更改，请重新打开。</Notice>;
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
                onClick={() => changeScope(allSpaces)}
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
                  onClick={() => changeScope(space.id)}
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
          value={draft ?? query}
          maxLength={100}
          placeholder="输入文件名的一部分，例如“合同”或“.pdf”"
          aria-label="在快照中查找"
          onCompositionStart={(event) => {
            cancelSettlement();
            composition.current = "composing";
            setDraft(event.currentTarget.value);
          }}
          onChange={(event) => {
            const input = event.nativeEvent;
            if (composition.current === "retired") {
              // A final composition input may arrive after an explicit clear
              // or scope change. Ignore only composition-marked input; the
              // next ordinary key or new composition starts normally.
              if (
                input instanceof InputEvent &&
                (input.isComposing ||
                  input.inputType === "insertCompositionText" ||
                  input.inputType === "deleteCompositionText" ||
                  input.inputType === "insertFromComposition")
              )
                return;
              composition.current = "idle";
            }
            if (
              composition.current === "composing" ||
              (composition.current === "idle" &&
                event.nativeEvent instanceof InputEvent &&
                event.nativeEvent.isComposing)
            ) {
              composition.current = "composing";
              setDraft(event.currentTarget.value);
            } else commit(event.currentTarget.value);
          }}
          onCompositionEnd={(event) => {
            if (composition.current !== "composing") return;
            composition.current = "ended";
            const input = event.currentTarget;
            setDraft(input.value);
            settlement.current = window.setTimeout(() => commit(input.value), 0);
          }}
          onBlur={(event) => {
            if (composition.current === "ended") commit(event.currentTarget.value);
            else cancelComposition();
          }}
        />
        {(draft ?? query) && (
          <button
            type="button"
            className={workspaceStyles.bkIconButton}
            aria-label="清除"
            onClick={() => {
              const interrupted = composition.current !== "idle";
              commit("");
              if (interrupted) composition.current = "retired";
            }}
          >
            <X />
          </button>
        )}
      </label>

      {shown &&
        (text ? (
          <SearchResults
            key={request}
            scope={reading}
            text={text}
            suggestAll={targets.length === 1 && spaces.length > 1}
          />
        ) : noSnapshots ? (
          <EmptyState icon={<FileSearch />} title={`${where}还没有快照`}>
            有了快照之后，就可以在这里找回过去的文件。
          </EmptyState>
        ) : (
          <RemovedList key={request} scope={reading} />
        ))}
    </div>
  );
}

function SearchResults({ scope, text, suggestAll }: { scope: FindScope; text: string; suggestAll: boolean }) {
  const result = useFindReads(scope, (spaceId, signal) => searchSnapshots(spaceId, text, signal), 280);
  const { progress } = result;
  const wanted = text.toLowerCase();
  const exact = (match: SnapshotMatch) => Number(match.name.toLowerCase() !== wanted);
  // Order depends on the spaces and matches, not the order responses arrived.
  const items = result.items.sort((a, b) => exact(a.item) - exact(b.item));
  const partial = progress.pending.length > 0 || progress.failed.length > 0 || progress.unavailable.length > 0;
  return (
    <>
      <ReadFeedback progress={progress} search />
      {items.length > 0 ? (
        <>
          <p className={styles.bkResultCount}>
            {partial ? "目前找到" : "找到"} {items.length} 项
            {result.truncated ? "，结果较多，只显示前一部分；请输入更完整的名称" : ""}
          </p>
          <ul className={styles.bkMatches} data-vnas-private="快照里找到的文件">
            {items.map(({ space, item }) => (
              <MatchCard key={`${space.id}:${item.path}`} space={space} match={item} query={text} />
            ))}
          </ul>
        </>
      ) : progress.completed > 0 && !progress.pending.length ? (
        <>
          {result.truncated && <Notice>只查找了部分结果，不能据此判断未查找的快照。</Notice>}
          <EmptyState
            icon={<FileSearch />}
            title={`${result.truncated ? "在已查找的快照中" : partial ? "在已查找的空间中" : ""}没有找到“${text}”`}
          >
            {suggestAll
              ? "换一个更短的关键词，或者在全部空间中查找。"
              : "换一个更短的关键词试试，例如只输入名称里的一两个字。"}
          </EmptyState>
        </>
      ) : null}
    </>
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
function RemovedList({ scope }: { scope: FindScope }) {
  const { restore, openTrash } = useBackup();
  const result = useFindReads(scope, listRemovedEntries);
  const { progress } = result;
  const items = result.items.sort((a, b) => b.item.lastSeenAt.localeCompare(a.item.lastSeenAt));
  const feedback = <ReadFeedback progress={progress} search={false} />;
  if (!items.length) {
    const title = result.truncated
      ? "已比对的快照中没有最近删除或移走的项目"
      : progress.failed.length || progress.unavailable.length
        ? "已比对的空间没有最近删除或移走的项目"
        : "快照里的文件都还在";
    return (
      <>
        {feedback}
        {result.truncated && <Notice>只比对了较新的快照，更早的快照未纳入结果。</Notice>}
        {progress.completed > 0 && !progress.pending.length && (
          <EmptyState icon={<FileSearch />} title={title}>
            想找改坏之前的版本，可以在上面输入文件名。
          </EmptyState>
        )}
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
          {formatCount(items.length)} 项{result.truncated ? "，只显示最近的一部分" : ""}
        </span>
      </header>
      {feedback}
      <ul className={styles.bkRemovedList}>
        {items.map(({ space, item }) => {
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
