import { isCancelledError, useQuery } from "@tanstack/react-query";
import { CircleAlert, Download, RefreshCw, Search, X } from "lucide-react";
import { ReactNode, useLayoutEffect, useMemo, useRef, useState } from "react";

import { useLocalQueryClient } from "../ui/useLocalQueryClient";
import { ContainerLogLine, ContainerSummary, readContainerLogs } from "./api";
import styles from "./docker.module.css";
import { formatClock } from "./model";
import { IconAction } from "./parts";
import { type DockerReadWindow, readWhileShown } from "./readWindow";

export const logFollowInterval = 3_000;
const tailOptions = [200, 500];

export function ContainerLogs({
  item,
  readWindow: { shown, canRead },
}: {
  item: ContainerSummary;
  readWindow: DockerReadWindow;
}) {
  const [tail, setTail] = useState(tailOptions[0]);
  // A stopped container writes nothing new, so following starts off for it.
  const [follow, setFollow] = useState(item.state === "running");
  const [query, setQuery] = useState("");
  const body = useRef<HTMLDivElement>(null);
  // Whether the view sticks to the newest line; scrolling up to read releases it.
  const pinned = useRef(true);
  const client = useLocalQueryClient();
  const key = useMemo(() => ["docker", "logs", item.id, tail] as const, [item.id, tail]);
  // The last lines read, kept through a failed read and another tail.
  const [confirmed, setConfirmed] = useState<{ lines: ContainerLogLine[]; at: number }>();
  const logs = useQuery(
    {
      queryKey: key,
      queryFn: async ({ signal }) => {
        try {
          await readWhileShown(
            canRead,
            signal,
            (readSignal) => readContainerLogs(item.id, tail, readSignal),
            (lines) => setConfirmed({ lines, at: Date.now() }),
          );
          return { failed: false };
        } catch (error) {
          if (isCancelledError(error)) throw error;
          // A settled failure still satisfies this view's initial read until a
          // manual refresh or the next interval; keep the last confirmed lines.
          return { failed: true };
        }
      },
      enabled: shown,
      staleTime: follow ? 0 : Infinity,
      refetchInterval: follow ? logFollowInterval : false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
    client,
  );
  useLayoutEffect(() => {
    if (!shown) void client.cancelQueries({ queryKey: key, exact: true });
  }, [client, key, shown]);
  const lines = confirmed?.lines;
  const updatedAt = confirmed?.at;
  const failure = logs.data?.failed ? "无法读取日志" : undefined;
  const loading = logs.isFetching;
  const load = () => {
    if (canRead()) void logs.refetch({ cancelRefetch: false });
  };
  // Set scrollTop rather than call scrollIntoView: recent Chromium returns a
  // Promise from it, and the log view once crashed the desktop on unmount.
  useLayoutEffect(() => {
    if (pinned.current && body.current) body.current.scrollTop = body.current.scrollHeight;
  }, [lines, query]);

  const needle = query.trim().toLowerCase();
  const visible = lines && needle ? lines.filter((line) => line.text.toLowerCase().includes(needle)) : (lines ?? []);
  const keys = lineKeys(visible);
  const onScroll = () => {
    const element = body.current;
    if (element) pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
  };
  const download = () => {
    const text = visible.map((line) => `${line.time ?? ""}\t${line.stream}\t${line.text}`).join("\n");
    const url = URL.createObjectURL(new Blob([`${text}\n`], { type: "text/plain;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `${item.name}-${fileStamp(new Date())}.log`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
  };

  return (
    <div className={styles.dkLogs} role="tabpanel" aria-label="日志">
      <div className={styles.dkLogBar}>
        <label className={`${styles.dkSearch} ${styles.dkLogSearch}`}>
          <Search />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="筛选日志"
            aria-label="筛选日志"
          />
          {query && (
            <button className={styles.dkSearchClear} aria-label="清除筛选" onClick={() => setQuery("")}>
              <X />
            </button>
          )}
        </label>
        <select
          className={styles.dkSelect}
          aria-label="读取行数"
          value={tail}
          onChange={(event) => setTail(Number(event.target.value))}
        >
          {tailOptions.map((option) => (
            <option key={option} value={option}>
              最近 {option} 行
            </option>
          ))}
        </select>
        <button
          className={`${styles.dkToggle} ${follow ? styles.on : ""}`}
          aria-pressed={follow}
          onClick={() => setFollow(!follow)}
        >
          <i aria-hidden="true" />
          自动刷新
        </button>
        <IconAction label="下载日志" icon={<Download />} disabled={visible.length === 0} onClick={download} />
        <IconAction
          label="刷新日志"
          icon={<RefreshCw className={loading ? styles.dkSpin : ""} />}
          disabled={loading}
          onClick={() => void load()}
        />
      </div>
      {failure && (
        <div className={`${styles.dkNote} ${styles.error}`} role="alert">
          <CircleAlert />
          {failure}
        </div>
      )}
      <div className={styles.dkLog} role="log" aria-label={`${item.name} 日志`} ref={body} onScroll={onScroll}>
        {lines === undefined && !failure && <p className={styles.dkLogEmpty}>正在读取日志…</p>}
        {lines?.length === 0 && <p className={styles.dkLogEmpty}>暂无日志输出</p>}
        {lines && lines.length > 0 && visible.length === 0 && (
          <p className={styles.dkLogEmpty}>没有包含“{query.trim()}”的行</p>
        )}
        {visible.map((line, index) => (
          <div className={`${styles.dkLogLine} ${styles[line.stream] ?? ""}`} key={keys[index]}>
            <time>{line.time ? formatClock(line.time) : ""}</time>
            <span>{highlight(line.text, needle)}</span>
          </div>
        ))}
      </div>
      <footer className={styles.dkLogFoot}>
        <span>{lines ? (needle ? `${visible.length} / ${lines.length} 行匹配` : `共 ${lines.length} 行`) : ""}</span>
        {updatedAt !== undefined && (
          <span>
            {follow ? <i className={styles.dkLive} aria-hidden="true" /> : null}更新于 {formatClock(updatedAt)}
          </span>
        )}
      </footer>
    </div>
  );
}

// lineKeys names each line by what it is, not by its place: a line still in
// the log keeps its row when older ones expire above it, and the browser's
// scroll anchoring then holds it still for someone who scrolled up to read.
// Lines that are alike in everything are counted.
function lineKeys(lines: ContainerLogLine[]): string[] {
  const seen = new Map<string, number>();
  return lines.map((line) => {
    const key = `${line.time} ${line.stream} ${line.text}`;
    const count = seen.get(key) ?? 0;
    seen.set(key, count + 1);
    return `${key} ${count}`;
  });
}

// Marks each case-insensitive occurrence of needle; split keeps the matches at odd indexes.
function highlight(text: string, needle: string): ReactNode {
  if (!needle) return text;
  const pattern = new RegExp(`(${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "gi");
  return text.split(pattern).map((part, index) => (index % 2 === 1 ? <mark key={index}>{part}</mark> : part));
}

function fileStamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}
