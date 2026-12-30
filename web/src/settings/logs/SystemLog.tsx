import { QueryClient, useQuery } from "@tanstack/react-query";
import { ChevronDown, Radio, RefreshCw, ServerCog } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { APIError } from "../../api/client";
import { useWindowShown } from "../../ui/useWindowShown";
import { messageOf, Pill } from "../parts";
import styles from "../settings.module.css";
import {
  listSystemLogs,
  type SystemLogEntry,
  type SystemLogFilters,
  type SystemLogService,
  sinceOf,
  systemLogServices,
  type TimeRange,
  timeRanges,
} from "./api";
import { downloadText, fileStamp, SearchField, Select, useDebounced, useRemembered } from "./common";
import { formatDateTime, fullTime, levelLabels, logTime } from "./describe";
import { collectLogPages, ExportButtons, ExportNotice, exportedText, useLogExport } from "./logExport";

const pageSize = 200;
const followInterval = 5000;

const serviceLabels = Object.fromEntries(systemLogServices.map((service) => [service.id, service.label])) as Record<
  SystemLogService,
  string
>;

const levelOptions: Array<{ id: SystemLogFilters["level"] | "all"; label: string }> = [
  { id: "all", label: "全部" },
  { id: "warning", label: "警告及以上" },
  { id: "error", label: "仅错误" },
];

interface LogState {
  items: SystemLogEntry[];
  next?: string;
  scannedThrough?: string;
  simulated: boolean;
  loading: boolean;
  loaded: boolean;
  error: string;
  failedBefore?: string;
}

const initialState: LogState = { items: [], simulated: false, loading: true, loaded: false, error: "" };

export function SystemLog() {
  const [filters, setFilters] = useRemembered<SystemLogFilters>("system-log", { range: "all", q: "" });
  const [text, setText] = useState(filters.q);
  const settledText = useDebounced(text);
  const [state, setState] = useState<LogState>(initialState);
  const [following, setFollowing] = useState(false);
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const exporter = useLogExport(filters);
  const since = useRef<string | undefined>(undefined);
  // follow is where following continues: the latest cursor of the first page
  // or of the last live read.
  const follow = useRef<string | undefined>(undefined);
  const controller = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    setFilters((current) => (current.q === settledText ? current : { ...current, q: settledText }));
  }, [settledText, setFilters]);

  const load = useCallback(
    async (before?: string) => {
      controller.current?.abort();
      const abort = new AbortController();
      controller.current = abort;
      setState((current) => ({ ...current, loading: true, error: "" }));
      try {
        const lowerBound = before ? since.current : sinceOf(filters.range);
        const page = await listSystemLogs(filters, {
          before,
          since: lowerBound,
          limit: pageSize,
          signal: abort.signal,
        });
        if (abort.signal.aborted) return;
        since.current = lowerBound;
        if (!before) follow.current = page.latest;
        setState((current) => ({
          items: before ? [...current.items, ...page.items] : page.items,
          next: page.next,
          scannedThrough: page.scannedThrough,
          simulated: page.dataSource === "simulated",
          loading: false,
          loaded: true,
          error: "",
        }));
        if (!before) {
          setExpanded(new Set());
          setFresh(new Set());
        }
      } catch (caught) {
        if (abort.signal.aborted) return;
        setState((current) => ({
          ...current,
          loading: false,
          loaded: true,
          failedBefore: before,
          error: failure(caught),
        }));
      }
    },
    [filters],
  );
  useEffect(() => {
    setState(initialState);
    follow.current = undefined;
    void load();
    return () => controller.current?.abort();
  }, [load]);

  // Keep follow errors separate so a live read cannot erase a history retry.
  const [client] = useState(() => new QueryClient());
  useEffect(() => {
    client.mount();
    return () => client.unmount();
  }, [client]);
  const root = useRef<HTMLDivElement>(null);
  const live = useWindowShown(root) && following && state.loaded && !state.loading;
  const updates = useQuery(
    {
      queryKey: ["logs", "follow", filters, live],
      enabled: live,
      initialData: null,
      staleTime: Infinity,
      gcTime: 0,
      retry: false,
      refetchInterval: followInterval,
      queryFn: async ({ signal }) => {
        const after = follow.current;
        if (!after) {
          if (!state.failedBefore) await load();
          return null;
        }
        const page = await listSystemLogs(filters, {
          after,
          since: sinceOf(filters.range),
          limit: pageSize,
          signal,
        });
        if (signal.aborted || follow.current !== after) return null;
        if (page.overflow) {
          // A full reload would discard the cursor of a failed history read.
          if (!state.failedBefore) await load();
          return null;
        }
        follow.current = page.latest ?? after;
        if (page.items.length) {
          setState((current) => ({ ...current, items: [...page.items, ...current.items] }));
          setFresh(new Set(page.items.map((entry) => entry.cursor)));
        }
        return null;
      },
    },
    client,
  );
  const readError = state.error || (updates.error ? failure(updates.error) : "");

  const calendar = useLogCalendar();
  const toggle = useCallback(
    (cursor: string) =>
      setExpanded((current) => {
        const next = new Set(current);
        if (next.has(cursor)) next.delete(cursor);
        else next.add(cursor);
        return next;
      }),
    [],
  );
  const filtered = Boolean(filters.service || filters.level || filters.range !== "all" || filters.q);
  const clear = () => {
    setText("");
    setFilters({ range: "all", q: "" });
  };

  const exportText = () =>
    exporter.run(async (signal, progress) => {
      const { items, truncated } = await collectLogPages(listSystemLogs, filters, 500, signal, progress);
      const body = items
        .map((entry) => {
          const fields = Object.entries(entry.fields ?? {})
            .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
            .join(" ");
          return `${entry.time} ${entry.level.toUpperCase().padEnd(7)} ${(entry.unit ?? entry.service).padEnd(28)} ${entry.message}${fields ? ` ${fields}` : ""}`;
        })
        .join("\n");
      downloadText(`a-nas-system-log-${fileStamp()}.log`, `${body}\n`, "text/plain;charset=utf-8");
      return { tone: "success", text: exportedText(items.length, truncated, "行日志") };
    });

  const serviceOptions: Array<{ id: SystemLogService | ""; label: string }> = [
    { id: "", label: "全部服务" },
    ...systemLogServices,
  ];
  const level = filters.level ?? "all";
  // A scan can pass lines without a match and still have older ones to read.
  const scanned = state.items.length > 0 || state.next !== undefined;
  return (
    <div ref={root} className={styles.lgPanel}>
      <div className={styles.lgToolbar}>
        <div className={styles.lgToolbarRow}>
          <div className={styles.lgChips} role="radiogroup" aria-label="日志级别">
            {levelOptions.map((option) => (
              <button
                key={option.id}
                role="radio"
                aria-checked={level === option.id}
                className={`${styles.lgChip} ${styles[`level-${option.id}`] ?? ""} ${level === option.id ? styles.active : ""}`}
                onClick={() =>
                  setFilters((current) => ({ ...current, level: option.id === "all" ? undefined : option.id }))
                }
              >
                {option.id !== "all" && <i className={styles.lgChipDot} />}
                {option.label}
              </button>
            ))}
          </div>
          <span className={styles.lgControlsGap} />
          <button
            role="switch"
            aria-checked={following}
            className={`${styles.lgFollow} ${following ? styles.on : ""}`}
            onClick={() => setFollowing((value) => !value)}
          >
            <Radio />
            实时
          </button>
          <button
            className={`${styles.setIconBtn} ${styles.bordered}`}
            aria-label="刷新系统日志"
            disabled={state.loading}
            onClick={() => void load()}
          >
            <RefreshCw className={state.loading ? "spinning" : ""} />
          </button>
          <ExportButtons exporter={exporter} unit="行" disabled={!scanned} onExport={() => void exportText()} />
        </div>
        <div className={styles.lgControls}>
          <Select
            label="服务"
            value={filters.service ?? ""}
            options={serviceOptions}
            onChange={(service) => setFilters((current) => ({ ...current, service: service || undefined }))}
          />
          <Select<TimeRange>
            label="时间范围"
            value={filters.range}
            options={timeRanges}
            onChange={(range) => setFilters((current) => ({ ...current, range }))}
          />
          <SearchField label="搜索系统日志" placeholder="消息或字段" value={text} onChange={setText} />
        </div>
      </div>
      <ExportNotice exporter={exporter} />
      {readError && (
        <div className={`${styles.setBanner} ${styles.error} ${styles.lgRetry}`} role="alert">
          <span>无法读取系统日志：{readError}</span>
          <button
            className={styles.setBtn}
            onClick={() => void (state.error ? load(state.failedBefore) : updates.refetch())}
          >
            重试
          </button>
        </div>
      )}
      {!state.loaded ? (
        <div className={`${styles.setCard} ${styles.lgConsoleSkeleton}`} role="status" aria-label="正在读取日志">
          <span className="loader" />
        </div>
      ) : state.items.length === 0 ? (
        !readError &&
        !scanned && (
          <div className={`${styles.setCard} ${styles.lgEmpty}`}>
            <span className={`${styles.lgEmptyArt} ${styles.system}`}>
              <ServerCog />
            </span>
            <h3>{filtered ? "没有符合条件的日志" : "暂时没有日志"}</h3>
            <p>{filtered ? "换一个服务、级别或时间范围试试。" : "A-NAS 服务写下的运行日志会显示在这里。"}</p>
            {filtered && (
              <button className={styles.setBtn} onClick={clear}>
                清除筛选
              </button>
            )}
          </div>
        )
      ) : (
        <>
          <div className={styles.lgConsoleHead}>
            <span>
              {state.items.length} 行{following && <em className={styles.lgLiveDot}>实时跟随中</em>}
            </span>
            {state.simulated && <Pill tone="warning">模拟数据</Pill>}
          </div>
          <LogLines
            items={state.items}
            calendar={calendar}
            following={following}
            fresh={fresh}
            expanded={expanded}
            onToggle={toggle}
          />
        </>
      )}
      {state.loaded && scanned && (
        <div className={styles.lgFoot}>
          {state.scannedThrough && <span>已检查到 {formatDateTime(state.scannedThrough)}，更早的日志还没有检查。</span>}
          {state.next ? (
            <button className={styles.setBtn} disabled={state.loading} onClick={() => void load(state.next)}>
              {state.loading ? "正在读取…" : "加载更早的日志"}
            </button>
          ) : (
            <span>已到最早的日志</span>
          )}
        </div>
      )}
    </div>
  );
}

// failure explains why the logs could not be read.
function failure(caught: unknown): string {
  if (caught instanceof APIError && caught.code === "logs_unavailable")
    return "Host Agent 暂时没有响应，请确认它正在运行后重试。";
  return messageOf(caught);
}

// Time labels depend on the local calendar day and the time-zone rules, not
// the render's exact time. A different zone can share the current UTC
// offset but format historical timestamps differently. Recheck both on the
// existing renders, without a timer or work per unchanged row.
function useLogCalendar() {
  const now = new Date();
  const offset = now.getTimezoneOffset();
  const day = now.setHours(0, 0, 0, 0);
  const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  return useMemo(() => ({ today: new Date(day), zone, offset }), [day, zone, offset]);
}

type LogCalendar = ReturnType<typeof useLogCalendar>;

const LogLines = memo(function LogLines({
  items,
  calendar,
  following,
  fresh,
  expanded,
  onToggle,
}: {
  items: SystemLogEntry[];
  calendar: LogCalendar;
  following: boolean;
  fresh: Set<string>;
  expanded: Set<string>;
  onToggle: (cursor: string) => void;
}) {
  return (
    <ol
      className={`${styles.setCard} ${styles.lgConsole}`}
      role="log"
      aria-label="系统日志"
      aria-live={following ? "polite" : "off"}
    >
      {items.map((entry) => (
        <LogLine
          key={entry.cursor}
          entry={entry}
          calendar={calendar}
          fresh={fresh.has(entry.cursor)}
          open={expanded.has(entry.cursor)}
          onToggle={onToggle}
        />
      ))}
    </ol>
  );
});

// History append and live prepend retain the accepted entry objects. A
// replacement entry under the same cursor must still render its new content.
const LogLine = memo(function LogLine({
  entry,
  calendar,
  fresh,
  open,
  onToggle,
}: {
  entry: SystemLogEntry;
  calendar: LogCalendar;
  fresh: boolean;
  open: boolean;
  onToggle: (cursor: string) => void;
}) {
  const time = logTime(entry.time, calendar.today);
  const absolute = fullTime(entry.time);
  const fields = Object.entries(entry.fields ?? {});
  return (
    <li
      className={`${styles.lgLine} ${styles[entry.level] ?? ""} ${fresh ? styles.fresh : ""} ${open ? styles.open : ""}`}
    >
      <button className={styles.lgLineMain} aria-expanded={open} onClick={() => onToggle(entry.cursor)}>
        <time dateTime={entry.time} title={absolute}>
          <span>{time.day}</span>
          {time.clock}
        </time>
        <span className={`${styles.lgLevel} ${styles[entry.level] ?? ""}`}>{levelLabels[entry.level]}</span>
        <span className={styles.lgService} title={entry.unit}>
          {serviceLabels[entry.service] ?? entry.service}
        </span>
        <span className={styles.lgMessage}>
          {entry.message}
          {fields.length > 0 && (
            <span className={styles.lgFields}>
              {fields.map(([key, value]) => (
                <span key={key}>
                  <b>{key}</b>={value}
                </span>
              ))}
            </span>
          )}
        </span>
        <ChevronDown className={styles.lgChevron} aria-hidden="true" />
      </button>
      {open && (
        <dl className={`${styles.lgDetails} ${styles.console}`}>
          <div>
            <dt>时间</dt>
            <dd>{absolute}</dd>
          </div>
          <div>
            <dt>服务</dt>
            <dd>
              {serviceLabels[entry.service] ?? entry.service}
              {entry.unit && <code>{entry.unit}</code>}
            </dd>
          </div>
          {entry.pid ? (
            <div>
              <dt>进程</dt>
              <dd>
                <code>{entry.pid}</code>
              </dd>
            </div>
          ) : null}
          <div>
            <dt>消息</dt>
            <dd>
              <code className={styles.wrap}>{entry.message}</code>
              {entry.truncated && <small>消息超过 16 KiB，已截断</small>}
            </dd>
          </div>
          {fields.map(([key, value]) => (
            <div key={key}>
              <dt>{key}</dt>
              <dd>
                <code className={styles.wrap}>{value}</code>
              </dd>
            </div>
          ))}
          <div>
            <dt>日志游标</dt>
            <dd>
              <code className={styles.wrap}>{entry.cursor}</code>
            </dd>
          </div>
        </dl>
      )}
    </li>
  );
});
