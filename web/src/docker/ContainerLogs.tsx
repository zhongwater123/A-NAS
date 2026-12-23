import { isCancelledError, useQuery } from "@tanstack/react-query";
import { CircleAlert, Download, RefreshCw, Search, X } from "lucide-react";
import { createRef, PureComponent, ReactNode, useLayoutEffect, useMemo, useState } from "react";

import { useLocalQueryClient } from "../ui/useLocalQueryClient";
import { ContainerLogLine, ContainerSummary, readContainerLogs } from "./api";
import styles from "./docker.module.css";
import { formatClock } from "./model";
import { IconAction } from "./parts";
import { type DockerReadWindow, readWhileShown } from "./readWindow";

export const logFollowInterval = 3_000;
const tailOptions = [200, 500];

interface LogRead {
  lines?: ContainerLogLine[];
  at?: number;
  failed: boolean;
}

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
  const client = useLocalQueryClient();
  const key = useMemo(() => ["docker", "logs", item.id, tail] as const, [item.id, tail]);
  const logs = useQuery(
    {
      queryKey: key,
      queryFn: async ({ signal }): Promise<LogRead> => {
        try {
          const lines = await readWhileShown(canRead, signal, (readSignal) =>
            readContainerLogs(item.id, tail, readSignal),
          );
          return { lines, at: Date.now(), failed: false };
        } catch (error) {
          if (isCancelledError(error)) throw error;
          // A settled failure still satisfies this view's initial read until a
          // manual refresh or the next interval. Only retain data owned by this
          // exact container/tail query; another tail is not this read's result.
          return { ...client.getQueryData<LogRead>(key), failed: true };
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
  const lines = logs.data?.lines;
  const updatedAt = logs.data?.at;
  const failure = logs.data?.failed ? "无法读取日志" : undefined;
  const loading = logs.isFetching;
  const load = () => {
    if (canRead()) void logs.refetch({ cancelRefetch: false });
  };
  const needle = query.trim().toLowerCase();
  const visible = useMemo(
    () => (lines && needle ? lines.filter((line) => line.text.toLowerCase().includes(needle)) : (lines ?? [])),
    [lines, needle],
  );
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
      <LogViewport
        label={`${item.name} 日志`}
        containerId={item.id}
        tail={tail}
        query={query}
        lines={lines}
        visible={visible}
        failure={failure}
      />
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

interface LogViewportProps {
  label: string;
  containerId: string;
  tail: number;
  query: string;
  lines?: ContainerLogLine[];
  visible: ContainerLogLine[];
  failure?: string;
}

type ScrollSnapshot = { kind: "bottom" } | { kind: "anchor"; index: number; offset: number } | null;

// Read the old viewport immediately before React mutates its rows, then
// restore an unambiguous retained line after the commit. A query may settle
// long after the user scrolled, so neither the request nor a scroll event
// itself is a reliable snapshot of that commit's previous layout.
class LogViewport extends PureComponent<LogViewportProps, Record<string, never>, ScrollSnapshot> {
  private body = createRef<HTMLDivElement>();
  private pinned = true;

  private onScroll = () => {
    const element = this.body.current;
    if (element) this.pinned = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
  };

  componentDidMount() {
    const element = this.body.current;
    if (element) element.scrollTop = element.scrollHeight;
  }

  getSnapshotBeforeUpdate(previous: LogViewportProps): ScrollSnapshot {
    const { lines, query, tail, containerId, visible } = this.props;
    if (
      previous.lines === lines &&
      previous.query === query &&
      previous.tail === tail &&
      previous.containerId === containerId
    )
      return null;
    if (this.pinned) return { kind: "bottom" };

    const element = this.body.current;
    if (
      !element ||
      previous.containerId !== containerId ||
      previous.tail !== tail ||
      previous.query !== query ||
      previous.visible.length === 0 ||
      visible.length === 0
    )
      return null;

    const viewport = element.getBoundingClientRect();
    const index = Array.from(element.children).findIndex((row) => {
      const rect = row.getBoundingClientRect();
      return rect.bottom > viewport.top && rect.top < viewport.bottom;
    });
    const anchor = previous.visible[index];
    if (!anchor) return null;

    // There is no per-line identifier. Never infer which occurrence of an
    // identical line survived a rolling tail, or where an expired line went.
    const sameLine = (line: ContainerLogLine) =>
      line.time === anchor.time && line.stream === anchor.stream && line.text === anchor.text;
    if (previous.visible.filter(sameLine).length !== 1 || visible.filter(sameLine).length !== 1) return null;

    return {
      kind: "anchor",
      index: visible.findIndex(sameLine),
      offset: element.children[index].getBoundingClientRect().top - viewport.top,
    };
  }

  componentDidUpdate(_previous: LogViewportProps, _state: Record<string, never>, snapshot: ScrollSnapshot) {
    const element = this.body.current;
    if (!element || !snapshot) return;
    // Do not call scrollIntoView: recent Chromium returns a Promise from it,
    // which once crashed the desktop on unmount.
    if (snapshot.kind === "bottom") {
      element.scrollTop = element.scrollHeight;
    } else {
      const row = element.children[snapshot.index];
      if (row)
        element.scrollTop += row.getBoundingClientRect().top - element.getBoundingClientRect().top - snapshot.offset;
    }
  }

  render() {
    const { label, lines, visible, failure, query } = this.props;
    const needle = query.trim().toLowerCase();
    return (
      <div className={styles.dkLog} role="log" aria-label={label} ref={this.body} onScroll={this.onScroll}>
        {lines === undefined && !failure && <p className={styles.dkLogEmpty}>正在读取日志…</p>}
        {lines?.length === 0 && <p className={styles.dkLogEmpty}>暂无日志输出</p>}
        {lines && lines.length > 0 && visible.length === 0 && (
          <p className={styles.dkLogEmpty}>没有包含“{query.trim()}”的行</p>
        )}
        {visible.map((line, index) => (
          <div className={`${styles.dkLogLine} ${styles[line.stream] ?? ""}`} key={index}>
            <time>{line.time ? formatClock(line.time) : ""}</time>
            <span>{highlight(line.text, needle)}</span>
          </div>
        ))}
      </div>
    );
  }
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
