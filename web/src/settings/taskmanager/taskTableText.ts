import type { Availability } from "./api";

export function taskCountText(status: Availability, matched: number, fetched: number): string {
  if (status === "partial") return `已读取 ${fetched} 项 · 当前匹配 ${matched} 项（数据不完整）`;
  return status === "available" ? `${matched} / ${fetched} 项` : "数量不可用";
}

export function taskEmptyText(status: Availability, searching: boolean, processes: boolean): string {
  if (status === "partial") {
    return searching
      ? `已读取的${processes ? "进程" : "服务"}中没有匹配项，数据不完整`
      : "当前未获取到列表，数据不完整";
  }
  if (searching) return processes ? "没有匹配的进程" : "没有匹配的服务";
  return processes ? "没有可显示的进程" : "没有运行中的服务";
}
