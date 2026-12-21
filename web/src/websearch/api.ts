import { APIError, call, client, failure, normalizeAPIError } from "../api/client";
import type {
  WebSearchCategory,
  WebSearchLicense,
  WebSearchQuery,
  WebSearchSettings,
  WebSearchStatus,
  WebSearchUpdate,
} from "../api.generated";

export type {
  WebSearchAnswer,
  WebSearchCategory,
  WebSearchInfobox,
  WebSearchLicense,
  WebSearchPausedEngine,
  WebSearchQuery,
  WebSearchResult,
  WebSearchStatus,
  WebSearchUpdate,
} from "../api.generated";

export const readWebSearch = (): Promise<WebSearchStatus> => call(client.GET("/api/v1/web-search"));

export const updateWebSearch = (settings: WebSearchSettings): Promise<WebSearchStatus> =>
  call(client.PUT("/api/v1/web-search", { body: settings }));

// Unlike a JSON response, each stream frame must be checked before being
// published. Check the fields the page uses to recognize results and progress.
type Row = Record<string, unknown>;
const object = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);
const strings = (value: unknown): boolean => Array.isArray(value) && value.every((item) => typeof item === "string");
const rows = (value: unknown, check: (row: Row) => boolean): boolean =>
  Array.isArray(value) && value.every((row) => object(row) && check(row));

function isUpdate(value: unknown): value is WebSearchUpdate {
  return (
    object(value) &&
    typeof value.pending === "number" &&
    Number.isInteger(value.pending) &&
    value.pending >= 0 &&
    rows(
      value.results,
      (row) =>
        typeof row.url === "string" &&
        typeof row.title === "string" &&
        typeof row.domain === "string" &&
        strings(row.engines),
    ) &&
    rows(value.found, (row) => typeof row.url === "string" && strings(row.engines)) &&
    rows(value.answers, (row) => typeof row.text === "string") &&
    (value.infobox === undefined || (object(value.infobox) && typeof value.infobox.title === "string")) &&
    strings(value.suggestions) &&
    strings(value.unresponsive) &&
    rows(
      value.paused,
      (row) => typeof row.engine === "string" && typeof row.reason === "string" && typeof row.until === "string",
    ) &&
    strings(value.busy)
  );
}

// searchWeb runs one search, handing onUpdate each part as the tab's engines
// answer (one JSON object a line); it ends with the last, which has no engine
// pending. The search text goes in the body, so no access log records it.
export async function searchWeb(
  query: WebSearchQuery,
  signal: AbortSignal,
  onUpdate: (update: WebSearchUpdate) => void,
): Promise<void> {
  const { data, error, response } = await client
    .POST("/api/v1/web-search/query", { body: query, signal, parseAs: "stream" })
    .catch((caught: unknown) => {
      throw normalizeAPIError(caught);
    });
  if (!response.ok || !data) throw failure(response.status, error);
  const reader = data.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let last: WebSearchUpdate | undefined;
  const take = (line: string) => {
    if (!line.trim()) return;
    signal.throwIfAborted();
    const update: unknown = JSON.parse(line);
    if (last?.pending === 0 || !isUpdate(update)) throw new APIError(0, "malformed_response");
    last = update;
    onUpdate(update);
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      const lines = text.split("\n");
      text = lines.pop() ?? "";
      lines.forEach(take);
    }
    take(text + decoder.decode());
    signal.throwIfAborted();
    // The connection ended before the engines all answered.
    if (last?.pending !== 0) throw new APIError(0, "search_interrupted", "搜索中断，请重试");
  } catch (caught) {
    void reader.cancel().catch(() => undefined);
    if (signal.aborted) throw caught;
    throw normalizeAPIError(caught);
  } finally {
    reader.releaseLock();
  }
}

export const readWebSearchLicense = (): Promise<WebSearchLicense> => call(client.GET("/api/v1/web-search/license"));

export const licenseTextURL = "/api/v1/web-search/license/text";
export const sourceURL = "/api/v1/web-search/source";

export const categoryLabels: Record<WebSearchCategory, string> = {
  web: "网页",
  images: "图片",
  videos: "视频",
  news: "资讯",
  music: "音乐",
  map: "地图",
  science: "学术",
  it: "IT",
  social: "社交",
  torrents: "种子",
};

// Every tab, in the window's order.
export const allCategories = Object.keys(categoryLabels) as WebSearchCategory[];
