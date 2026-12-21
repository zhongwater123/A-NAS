import { Download } from "lucide-react";
import { type ComponentProps, useEffect, useRef, useState } from "react";

import { Banner, messageOf } from "../parts";
import styles from "../settings.module.css";
import { type LogRead, sinceOf, type TimeRange } from "./api";

const exportLimit = 5000;

interface LogPage<Item, Missing> {
  items: Item[];
  next?: string;
  unavailable?: Missing[];
}

// collectLogPages reads up to exportLimit items from the newest, keeping the
// time range the export started with on every page. This one-shot download
// has its own cancellation and row budget. It must not reuse or populate
// the visible history's pages, which can have different sizes and bounds.
export async function collectLogPages<Filters extends { range: TimeRange }, Item, Missing = never>(
  list: (filters: Filters, read: LogRead) => Promise<LogPage<Item, Missing>>,
  filters: Filters,
  pageSize: number,
  signal: AbortSignal,
  progress: (count: number) => void,
) {
  const since = sinceOf(filters.range);
  const items: Item[] = [];
  const unavailable = new Set<Missing>();
  const cursors = new Set<string>();
  let before: string | undefined;
  while (true) {
    const remaining = exportLimit - items.length;
    const page = await list(filters, { before, since, limit: Math.min(pageSize, remaining), signal });
    signal.throwIfAborted();
    if (page.next && cursors.has(page.next)) throw new Error("日志分页游标重复，请刷新后重试。");
    for (const missing of page.unavailable ?? []) unavailable.add(missing);
    items.push(...page.items.slice(0, remaining));
    progress(items.length);
    if (!page.next || items.length === exportLimit)
      return { items, unavailable: [...unavailable], truncated: Boolean(page.next) || page.items.length > remaining };
    cursors.add(page.next);
    before = page.next;
  }
}

// exportedText says how much an export saved, as in 已导出 7 条记录。
export const exportedText = (count: number, truncated: boolean, noun: string) =>
  `${truncated ? "只导出了最新的" : "已导出"} ${count.toLocaleString("zh-CN")} ${noun}。`;

interface Notice {
  text: string;
  tone: ComponentProps<typeof Banner>["tone"];
}

function abortExport(active: { current?: AbortController }) {
  active.current?.abort();
  active.current = undefined;
}

// Each export belongs to the filters and panel that started the download.
export function useLogExport(filters: object) {
  const active = useRef<AbortController | undefined>(undefined);
  const [state, setState] = useState<{ filters: object; count?: number; notice?: Notice }>();
  useEffect(() => () => abortExport(active), [filters]);

  const cancel = () => {
    abortExport(active);
    setState(undefined);
  };
  const run = async (write: (signal: AbortSignal, progress: (count: number) => void) => Promise<Notice>) => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setState({ filters, count: 0 });
    try {
      const result = await write(controller.signal, (count) => setState({ filters, count }));
      if (!controller.signal.aborted) setState({ filters, notice: result });
    } catch (error) {
      if (!controller.signal.aborted)
        setState({ filters, notice: { tone: "error", text: `导出失败：${messageOf(error)}` } });
    } finally {
      if (active.current === controller) active.current = undefined;
    }
  };
  const current = state?.filters === filters ? state : undefined;
  return { count: current?.count, notice: current?.notice, run, cancel, dismiss: () => setState(undefined) };
}

type LogExport = ReturnType<typeof useLogExport>;

// ExportButtons start an export and, while it runs, show its progress in unit
// (行 or 条) and offer to cancel it.
export function ExportButtons({
  exporter,
  unit,
  disabled,
  onExport,
}: {
  exporter: LogExport;
  unit: string;
  disabled: boolean;
  onExport: () => void;
}) {
  return (
    <>
      <button className={styles.setBtn} disabled={exporter.count !== undefined || disabled} onClick={onExport}>
        <Download />
        {exporter.count !== undefined ? `正在导出 ${exporter.count.toLocaleString("zh-CN")} ${unit}…` : "导出"}
      </button>
      {exporter.count !== undefined && (
        <button className={styles.setBtn} onClick={exporter.cancel}>
          取消导出
        </button>
      )}
    </>
  );
}

export function ExportNotice({ exporter }: { exporter: LogExport }) {
  if (!exporter.notice) return null;
  return (
    <Banner tone={exporter.notice.tone} onClose={exporter.dismiss}>
      {exporter.notice.text}
    </Banner>
  );
}
