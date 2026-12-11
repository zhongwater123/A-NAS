import { useEffect, useRef, useState } from "react";

import type { ActivityCategory } from "../../api.generated";
import { messageOf } from "../parts";

const exportLimit = 5000;

export async function collectLogPages<Item>(
  read: (
    before: string | undefined,
    limit: number,
  ) => Promise<{
    items: Item[];
    next?: string;
    unavailable?: ActivityCategory[];
  }>,
  pageSize: number,
  signal: AbortSignal,
  progress: (count: number) => void,
) {
  const items: Item[] = [];
  const unavailable = new Set<ActivityCategory>();
  const cursors = new Set<string>();
  let before: string | undefined;
  while (true) {
    signal.throwIfAborted();
    const remaining = exportLimit - items.length;
    const page = await read(before, Math.min(pageSize, remaining));
    signal.throwIfAborted();
    for (const category of page.unavailable ?? []) unavailable.add(category);
    items.push(...page.items.slice(0, remaining));
    progress(items.length);
    if (page.next && cursors.has(page.next)) throw new Error("日志分页游标重复，请刷新后重试。");
    if (!page.next || items.length === exportLimit)
      return { items, unavailable: [...unavailable], truncated: Boolean(page.next) || page.items.length > remaining };
    cursors.add(page.next);
    before = page.next;
  }
}

interface Notice {
  text: string;
  tone: "error" | "warning" | "success";
}

// Each export belongs to the filters and panel that started the download.
export function useLogExport(filters: object) {
  const active = useRef<AbortController | undefined>(undefined);
  const [state, setState] = useState<{ filters: object; count?: number; notice?: Notice }>();
  useEffect(
    () => () => {
      active.current?.abort();
      active.current = undefined;
    },
    [filters],
  );

  const cancel = () => {
    active.current?.abort();
    active.current = undefined;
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
