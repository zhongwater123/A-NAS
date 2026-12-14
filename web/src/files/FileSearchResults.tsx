// FileSearchResults lists what File Search finds by name in every space the
// member sees (docs/specs/basic-storage-and-sharing.md). It stands in for the
// folder's list while the search box searches all spaces.
import { keepPreviousData, QueryClient, useQuery } from "@tanstack/react-query";
import { ReactNode } from "react";

import { APIError } from "../api/client";
import { formatBytes } from "../lib/bytes";
import { useDebounced } from "../lib/debounce";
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
  const settled = useDebounced(query.trim(), typingPause);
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

// fold matches text as the server does: compatibility forms (full-width
// letters among them) and case are folded.
const fold = (text: string) => text.normalize("NFKC").toLocaleLowerCase("zh-CN");

// highlight marks the first occurrence of each word of the query in the
// name, compared as the server compares them. Each character of the name is
// folded on its own, so a mark maps back to the characters it came from.
function highlight(name: string, query: string): ReactNode {
  const characters = Array.from(name);
  let folded = "";
  const from: number[] = [];
  characters.forEach((character, index) => {
    for (const unit of fold(character)) {
      folded += unit;
      for (let i = 0; i < unit.length; i++) from.push(index);
    }
  });
  from.push(characters.length);
  const marks: [number, number][] = [];
  for (const word of fold(query).split(/\s+/)) {
    const at = word ? folded.indexOf(word) : -1;
    if (at < 0) continue;
    const start = from[at];
    const end = from[at + word.length - 1] + 1;
    if (!marks.some(([s, e]) => start < e && end > s)) marks.push([start, end]);
  }
  if (!marks.length) return name;
  marks.sort((a, b) => a[0] - b[0]);
  const parts: ReactNode[] = [];
  let at = 0;
  for (const [start, end] of marks) {
    parts.push(characters.slice(at, start).join(""), <mark key={start}>{characters.slice(start, end).join("")}</mark>);
    at = end;
  }
  parts.push(characters.slice(at).join(""));
  return parts;
}
