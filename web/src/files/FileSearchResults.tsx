// FileSearchResults lists what File Search finds by name in every space the
// member sees (docs/specs/basic-storage-and-sharing.md). It stands in for the
// folder's list while the search box searches all spaces.
import { keepPreviousData, QueryClient, useQuery } from "@tanstack/react-query";
import { ReactNode, useEffect, useState } from "react";

import { APIError } from "../api/client";
import { formatBytes } from "../lib/bytes";
import { EntryIcon, Spinner } from "../ui/workspace";
import { type FileSearchMatch, searchFiles } from "./api";
import styles from "./files.module.css";
import { formatFileDate, messageOf } from "./model";

// A refused search (4xx) is not tried again; one the server could not answer
// is, once. Nothing is kept once the results are no longer shown.
const searchClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (failures, error) => failures < 1 && !(error instanceof APIError && error.status < 500),
      gcTime: 0,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
  },
});
searchClient.mount();

// The search waits for typing to pause.
const typingPause = 250;

function useSettled(value: string): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), typingPause);
    return () => window.clearTimeout(timer);
  }, [value]);
  return settled;
}

export function FileSearchResults({
  userID,
  query,
  spaceName,
  onOpen,
}: {
  userID: string;
  query: string;
  // spaceName names a space as the file manager does.
  spaceName: (spaceID: string) => string;
  onOpen: (match: FileSearchMatch) => void;
}) {
  const settled = useSettled(query.trim());
  const search = useQuery(
    {
      queryKey: ["file-search", userID, settled],
      queryFn: ({ signal }) => searchFiles(settled, signal),
      enabled: settled !== "",
      placeholderData: keepPreviousData,
    },
    searchClient,
  );
  const result = search.data;
  const waiting = settled !== query.trim() || search.isFetching;

  let body: ReactNode;
  if (search.isError && !result) {
    body = <p className={styles.fileSearchState}>{failure(search.error)}</p>;
  } else if (!result) {
    body = (
      <p className={styles.fileSearchState}>
        <Spinner small />
        正在搜索…
      </p>
    );
  } else if (result.items.length === 0) {
    body = <p className={styles.fileSearchState}>没有找到“{settled}”</p>;
  } else {
    body = (
      <ul className={styles.fileSearchList} aria-label="搜索结果">
        {result.items.map((match) => (
          <li key={match.id}>
            <button type="button" onClick={() => onOpen(match)} title={`打开所在位置：${place(match, spaceName)}`}>
              <EntryIcon kind={match.kind} className={styles.fileSearchIcon} />
              <span className={styles.fileSearchName}>{highlight(match.name, settled)}</span>
              <span className={styles.fileSearchPlace}>{place(match, spaceName)}</span>
              <span className={styles.fileSearchMeta}>
                {match.kind === "file" ? `${formatBytes(match.sizeBytes)} · ` : ""}
                {formatFileDate(match.modifiedAt)}
              </span>
            </button>
          </li>
        ))}
      </ul>
    );
  }
  return (
    <div className={styles.fileSearchResults} aria-busy={waiting}>
      {body}
      {result && (
        <p className={styles.fileSearchFooter} role="status">
          {result.items.length > 0 && `找到 ${result.items.length} 项`}
          {result.truncated && "；匹配的项目较多，只显示前面的，输入更多字可缩小范围"}
          {result.indexing && `${result.items.length > 0 ? "；" : ""}文件名索引尚未建完，结果可能不全`}
          {search.isError && `${result.items.length > 0 ? "；" : ""}${failure(search.error)}`}
        </p>
      )}
    </div>
  );
}

// failure says why a search failed; the server refuses only a query that is
// empty or longer than 100 characters.
function failure(error: unknown): string {
  return error instanceof APIError && error.code === "validation_failed"
    ? "搜索词需要 1 到 100 个字"
    : messageOf(error);
}

// place is where a match is: its space, then the folders down to it.
function place(match: FileSearchMatch, spaceName: (spaceID: string) => string): string {
  return [spaceName(match.spaceId), ...match.folders.map((folder) => folder.name)].join(" / ");
}

// highlight marks the first case-insensitive occurrence of each word of the
// query in the name.
function highlight(name: string, query: string): ReactNode {
  const lower = name.toLocaleLowerCase("zh-CN");
  const marks: [number, number][] = [];
  for (const word of query.toLocaleLowerCase("zh-CN").split(/\s+/)) {
    const at = word ? lower.indexOf(word) : -1;
    if (at >= 0 && !marks.some(([start, end]) => at < end && at + word.length > start))
      marks.push([at, at + word.length]);
  }
  if (!marks.length || lower.length !== name.length) return name;
  marks.sort((a, b) => a[0] - b[0]);
  const parts: ReactNode[] = [];
  let at = 0;
  for (const [start, end] of marks) {
    parts.push(name.slice(at, start), <mark key={start}>{name.slice(start, end)}</mark>);
    at = end;
  }
  parts.push(name.slice(at));
  return parts;
}
