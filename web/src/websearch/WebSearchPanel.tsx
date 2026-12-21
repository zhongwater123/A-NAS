import { ArrowDown, LoaderCircle, RotateCw, Search, X } from "lucide-react";
import { Tabs } from "radix-ui";
import { type CSSProperties, type FormEvent, Fragment, type ReactNode, useEffect, useRef, useState } from "react";

import { APIError, watchSession } from "../api/client";
import { errorText } from "../api/errorMessages";
import { WebSearchIcon } from "../desktop/AppIconArtwork";
import { useToasts } from "../ui/feedback";
import {
  categoryLabels,
  searchWeb,
  type WebSearchAnswer,
  type WebSearchCategory,
  type WebSearchInfobox,
  type WebSearchPausedEngine,
  type WebSearchQuery,
  type WebSearchResult,
  type WebSearchUpdate,
} from "./api";
import { EngineStatus } from "./EngineStatus";
import { ExternalLink, Infobox, ResultList } from "./ResultViews";
import { useWebSearch } from "./status";
import styles from "./websearch.module.css";

export { durationText } from "./ResultViews";

type TimeRange = NonNullable<WebSearchQuery["timeRange"]>;

const timeRanges: Array<{ value: TimeRange | ""; label: string }> = [
  { value: "", label: "不限时间" },
  { value: "day", label: "一天内" },
  { value: "week", label: "一周内" },
  { value: "month", label: "一月内" },
  { value: "year", label: "一年内" },
];

const maxPage = 20;

// Tabs whose results are tiles across the window rather than a column.
const tiled = new Set<WebSearchCategory>(["images", "videos"]);
// VNAS does not use web search (#359): it neither reads the window, whose
// results are outside text, nor types or clicks in it.
const VNAS_PRIVATE = "网页搜索";

// A page of results as its updates have come: engines still searching add
// theirs below.
interface Page {
  results: WebSearchResult[];
  answers: WebSearchAnswer[];
  infobox?: WebSearchInfobox;
  suggestions: string[];
  unresponsive: string[];
  // Engines the search left out: their site blocked them, or they had just
  // been asked too often.
  paused: WebSearchPausedEngine[];
  busy: string[];
  pending: number;
}

const emptyPage: Page = {
  results: [],
  answers: [],
  suggestions: [],
  unresponsive: [],
  paused: [],
  busy: [],
  pending: 0,
};

// withUpdate adds an update to its page: new results after the others, and
// the engines of results that more engines have found since.
export function withUpdate(page: Page, update: WebSearchUpdate): Page {
  const found = new Map(update.found.map((item) => [item.url, item.engines]));
  const results = [...page.results, ...update.results].map((result) => {
    const engines = found.get(result.url);
    return engines ? { ...result, engines } : result;
  });
  return {
    results,
    answers: [...page.answers, ...update.answers],
    infobox: page.infobox ?? update.infobox,
    suggestions: [...page.suggestions, ...update.suggestions],
    unresponsive: [...page.unresponsive, ...update.unresponsive],
    paused: [...page.paused, ...update.paused],
    busy: [...page.busy, ...update.busy],
    pending: update.pending,
  };
}

function silentEnginesMessage(page: Page | undefined, engines: readonly string[]): string | undefined {
  if (!page || !engines.length) return;
  const left = page.paused.length + page.busy.length;
  if (page.unresponsive.length + left < engines.length) return;
  return left > 0 ? "搜索引擎暂时不可用，请稍后再试" : "搜索引擎都没有响应，请稍后再试";
}

function accessDenied(error: unknown): boolean {
  return error instanceof APIError && (error.status === 401 || error.status === 403);
}

type SearchFailure = { error: Error } | { message: string };

// What the window shows for one search of one tab.
interface Shown {
  query: string;
  category: WebSearchCategory;
  timeRange: TimeRange | "";
  pages: Page[];
  // loading is the page still awaiting results or a complete end of stream.
  loading?: number;
  failure?: SearchFailure;
  failed?: number;
  // While showing the previous version of the retried page, show only this
  // attempt's engine notices. It has not yet supplied that page's replacement.
  retryStatus?: Page;
}

// WebSearchPanel is the 网页搜索 window (docs/specs/web-search.md): a search
// box, the tabs an administrator left on, and SearXNG's results in A-NAS's own
// layout. Nothing typed here is kept once the window closes.
export function WebSearchPanel() {
  const status = useWebSearch();
  const [text, setText] = useState("");
  const [chosen, setCategory] = useState<WebSearchCategory>("web");
  const [timeRange, setTimeRange] = useState<TimeRange | "">("");
  const [searched, setShown] = useState<Shown>();
  const [sameSession] = useState(watchSession);
  // A tab an administrator turns off while the window is open gives way to
  // the first one, and its results go; until the switches are read, any tab is.
  const categories = status?.categories ?? [];
  const allowed = (tab: WebSearchCategory) => !status || (status.enabled && categories.includes(tab));
  const category = allowed(chosen) ? chosen : (categories[0] ?? "web");
  const shown = searched && allowed(searched.category) ? searched : undefined;
  if (searched && !shown) setShown(undefined);
  const pending = useRef<{ controller: AbortController; category: WebSearchCategory }>(undefined);
  const input = useRef<HTMLInputElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const { toast, element: toasts } = useToasts();

  useEffect(() => () => pending.current?.controller.abort(), []);
  useEffect(() => {
    const attempt = pending.current;
    if (attempt && status && (!status.enabled || !status.categories.includes(attempt.category))) {
      attempt.controller.abort();
      pending.current = undefined;
    }
  }, [status]);

  const sessionActive = () => {
    if (sameSession()) return true;
    pending.current?.controller.abort();
    pending.current = undefined;
    setShown(undefined);
    setText("");
    return false;
  };

  const run = (
    query: string,
    nextCategory: WebSearchCategory,
    nextRange: TimeRange | "",
    page: number,
    retry = false,
  ) => {
    if (!sessionActive() || !allowed(nextCategory)) return;
    pending.current?.controller.abort();
    const controller = new AbortController();
    const attempt = { controller, category: nextCategory };
    pending.current = attempt;
    const scope = { query, category: nextCategory, timeRange: nextRange };
    const same = shown?.query === query && shown.category === nextCategory && shown.timeRange === nextRange;
    const earlier = page > 1 && same ? shown.pages.slice(0, page - 1) : [];
    // Results renders the first copy of each answer and the first infobox.
    // Repeating one from an earlier page does not visibly replace this page.
    const earlierAnswers = new Set(earlier.flatMap((item) => item.answers.map((answer) => answer.text)));
    const canShowInfobox = !tiled.has(nextCategory) && !earlier.some((item) => item.infobox);
    const isPresentable = (item: Page) =>
      (nextCategory === "images" ? item.results.some((result) => result.thumbnail) : item.results.length > 0) ||
      item.answers.some((answer) => !earlierAnswers.has(answer.text)) ||
      (canShowInfobox && item.infobox !== undefined);
    const previous = retry && same ? shown.pages[page - 1] : undefined;
    const retained = previous && isPresentable(previous) ? previous : undefined;
    const waiting = retained ? [...earlier, retained] : earlier;
    // Another search starts at the top, not a retry that is still showing
    // the same received page.
    if (page === 1 && !retained && body.current) body.current.scrollTop = 0;
    setShown({ ...scope, pages: waiting, loading: page, retryStatus: retained ? emptyPage : undefined });

    let current: Page | undefined;
    const active = () => pending.current === attempt && !controller.signal.aborted && sessionActive();
    const publish = (complete: boolean) => {
      if (!current) return;
      if (!isPresentable(current)) {
        if (!complete && (retained || current.pending === 0)) {
          setShown({ ...scope, pages: waiting, loading: page, retryStatus: retained ? current : undefined });
          return;
        }
        if (complete && retained) {
          const message = silentEnginesMessage(current, status?.engines[nextCategory] ?? []);
          if (message) {
            setShown({ ...scope, pages: waiting, retryStatus: current, failure: { message }, failed: page });
            return;
          }
        }
      }
      setShown({
        ...scope,
        pages: [...earlier, current],
        loading: !complete && current.pending === 0 ? page : undefined,
      });
    };

    void searchWeb(
      {
        q: query,
        category: nextCategory,
        page,
        ...(nextRange && nextCategory === "news" ? { timeRange: nextRange } : {}),
      },
      controller.signal,
      (update) => {
        if (!active()) return;
        current = withUpdate(current ?? emptyPage, update);
        publish(false);
      },
    )
      .then(() => {
        if (active()) publish(true);
      })
      .catch((cause: unknown) => {
        if (!active()) return;
        const error = cause instanceof Error ? cause : new Error(String(cause));
        const denied = accessDenied(error);
        const received = current && { ...current, pending: 0 };
        const keepPrevious = retained && (!received || !isPresentable(received));
        if (error instanceof APIError && error.status === 401) setText("");
        setShown({
          ...scope,
          pages: denied ? [] : keepPrevious || !received ? waiting : [...earlier, received],
          retryStatus: !denied && keepPrevious ? (received ?? emptyPage) : undefined,
          failure: { error },
          failed: page,
        });
      })
      .finally(() => {
        if (pending.current === attempt) pending.current = undefined;
      });
  };

  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    const query = text.trim();
    if (query) run(query, category, timeRange, 1);
  };
  // Another tab or time range searches what the box holds now, typed or not.
  const current = () => text.trim() || shown?.query;
  const chooseCategory = (next: WebSearchCategory) => {
    setCategory(next);
    const query = current();
    if (shown && query) run(query, next, timeRange, 1);
  };
  const chooseTimeRange = (next: TimeRange | "") => {
    setTimeRange(next);
    const query = current();
    if (shown && query) run(query, category, next, 1);
  };
  const searchFor = (query: string) => {
    setText(query);
    run(query, category, timeRange, 1);
  };

  if (status && !status.enabled) {
    return (
      <div className={styles.ws}>
        <div className={styles.wsOff} role="status">
          <WebSearchIcon className={styles.wsOffMark} size={64} />
          <strong>管理员已关闭网页搜索</strong>
        </div>
      </div>
    );
  }

  const box = (
    <form className={styles.wsBox} role="search" onSubmit={submit}>
      <Search className={styles.wsBoxIcon} aria-hidden />
      <input
        ref={input}
        type="search"
        value={text}
        onChange={(event) => setText(event.target.value)}
        placeholder="搜索网页、图片、视频"
        aria-label="搜索内容"
        maxLength={400}
        // biome-ignore lint/a11y/noAutofocus: the window opens to type a search.
        autoFocus
        enterKeyHint="search"
      />
      {text && (
        <button
          type="button"
          className={styles.wsClear}
          aria-label="清除"
          onClick={() => {
            setText("");
            input.current?.focus();
          }}
        >
          <X />
        </button>
      )}
      <button type="submit" className={styles.wsGo} disabled={!text.trim()}>
        搜索
      </button>
    </form>
  );

  // Arrow keys move between the tabs; Enter or a click searches one, so
  // passing a tab asks no engine. Radix chooses a tab on mousedown; a click
  // with none before it, as assistive technology sends, chooses it too.
  const tabs = (
    <div className={styles.wsTabs}>
      <Tabs.List aria-label="搜索分类">
        {categories.map((item) => (
          <Tabs.Trigger key={item} value={item} onClick={() => item !== category && chooseCategory(item)}>
            {categoryLabels[item]}
          </Tabs.Trigger>
        ))}
      </Tabs.List>
      {category === "news" && (
        <select
          className={styles.wsRange}
          aria-label="发布时间"
          value={timeRange}
          onChange={(event) => chooseTimeRange(event.target.value as TimeRange | "")}
        >
          {timeRanges.map((range) => (
            <option key={range.value} value={range.value}>
              {range.label}
            </option>
          ))}
        </select>
      )}
    </div>
  );

  return (
    <Tabs.Root
      className={styles.ws}
      data-vnas-private={VNAS_PRIVATE}
      value={category}
      onValueChange={(value) => chooseCategory(value as WebSearchCategory)}
      activationMode="manual"
    >
      {shown ? (
        <>
          <header className={styles.wsBar}>
            {box}
            {tabs}
          </header>
          <Tabs.Content
            value={category}
            ref={body}
            className={styles.wsBody}
            aria-busy={shown.loading !== undefined || Boolean(shown.pages.at(-1)?.pending) || undefined}
          >
            <Results
              shown={shown}
              engines={status?.engines[shown.category] ?? []}
              onMore={() => run(shown.query, shown.category, shown.timeRange, shown.pages.length + 1)}
              // Again the page that failed, or the last when no engine answered.
              onRetry={() =>
                run(shown.query, shown.category, shown.timeRange, shown.failed ?? Math.max(shown.pages.length, 1), true)
              }
              onSearch={searchFor}
              onCopied={(ok) =>
                toast(ok ? { text: "已复制磁力链接", tone: "done" } : { text: "无法复制，请手动复制", tone: "error" })
              }
            />
          </Tabs.Content>
        </>
      ) : (
        <div className={styles.wsHome}>
          <WebSearchIcon size={64} />
          {box}
          {tabs}
        </div>
      )}
      {toasts}
    </Tabs.Root>
  );
}

function Results({
  shown,
  engines,
  onMore,
  onRetry,
  onSearch,
  onCopied,
}: {
  shown: Shown;
  // The tab's engines, to tell no results from no engine answering.
  engines: string[];
  onMore: () => void;
  onRetry: () => void;
  onSearch: (query: string) => void;
  onCopied: (ok: boolean) => void;
}) {
  const { category, pages, loading, failure, retryStatus } = shown;
  const results = pages.flatMap((page) => page.results);
  const first = pages[0];
  const last = pages.at(-1);
  const infobox = tiled.has(category) ? undefined : pages.find((page) => page.infobox)?.infobox;
  // Each page can contribute an answer, including a page cut short.
  const answers = new Map<string, WebSearchAnswer>();
  for (const page of pages) {
    for (const answer of page.answers) if (!answers.has(answer.text)) answers.set(answer.text, answer);
  }
  const suggestions = first?.suggestions ?? [];
  const hasContent = results.length > 0 || answers.size > 0 || infobox !== undefined;
  const notices = retryStatus ?? last;
  const unresponsive = notices?.unresponsive ?? [];
  const paused = notices?.paused ?? [];
  const busy = notices?.busy ?? [];
  const pending = notices?.pending ?? 0;
  const silent = unresponsive.length + paused.length + busy.length;
  const engineStatus = <EngineStatus unresponsive={unresponsive} paused={paused} busy={busy} />;

  if (failure && !hasContent) return <Failure {...failure} onRetry={onRetry} />;
  // The first results take a moment: shapes stand where they will come.
  if (!hasContent && (loading === 1 || pending > 0)) {
    return (
      <div className={tiled.has(category) ? styles.wsPage : `${styles.wsPage} ${styles.wsColumns}`}>
        <StatusLine count={0} pending={pending} searching>
          {engineStatus}
        </StatusLine>
        <Skeleton category={category} />
      </div>
    );
  }
  if (first && !hasContent) {
    const message = silentEnginesMessage(last, engines);
    return message ? (
      <Failure message={message} onRetry={onRetry}>
        {engineStatus}
      </Failure>
    ) : (
      <div className={styles.wsEmpty} role="status">
        <p>没有找到与“{shown.query}”相关的结果</p>
        {silent > 0 && (
          <div className={styles.wsEmptyActions}>
            {engineStatus}
            <button type="button" className={styles.wsRetry} onClick={onRetry}>
              <RotateCw />
              重试
            </button>
          </div>
        )}
      </div>
    );
  }
  return (
    <div
      className={
        tiled.has(category) ? styles.wsPage : `${styles.wsPage} ${styles.wsColumns} ${infobox ? styles.withAside : ""}`
      }
    >
      <StatusLine count={results.length} pending={pending} searching={pending > 0}>
        {engineStatus}
      </StatusLine>
      {infobox && (
        <div className={styles.wsAside}>
          <Infobox infobox={infobox} />
        </div>
      )}
      <div className={styles.wsMain}>
        {answers.size > 0 && (
          <div className={styles.wsAnswers}>
            {Array.from(answers.values(), (answer) => (
              <p key={answer.text}>
                {answer.url ? <ExternalLink href={answer.url}>{answer.text}</ExternalLink> : answer.text}
              </p>
            ))}
          </div>
        )}
        {pages.map((page, index) => (
          <Fragment key={index}>
            {index > 0 && page.results.length > 0 && (
              <div className={styles.wsPageBreak} role="separator">
                第 {index + 1} 页
              </div>
            )}
            {page.results.length > 0 && <ResultList category={category} results={page.results} onCopied={onCopied} />}
          </Fragment>
        ))}
        {loading !== undefined && (
          <p className={styles.wsMoreLoading}>
            <LoaderCircle aria-hidden />
            {retryStatus ? `正在重试第 ${loading} 页，暂时显示上次收到的内容` : `正在加载第 ${loading} 页`}
          </p>
        )}
        {failure && pages.length > 0 && (
          <Failure {...failure} onRetry={onRetry} inline>
            {retryStatus && <span>仍显示本页上次收到的内容</span>}
          </Failure>
        )}
        {/* An answer or infobox alone, with engines that could still find links. */}
        {results.length === 0 && silent > 0 && loading === undefined && pending === 0 && !failure && (
          <div className={styles.wsEmptyActions}>
            <button type="button" className={styles.wsRetry} onClick={onRetry}>
              <RotateCw />
              重试
            </button>
          </div>
        )}
        {loading === undefined &&
          pending === 0 &&
          !failure &&
          last &&
          last.results.length > 0 &&
          pages.length < maxPage && (
            <button type="button" className={styles.wsMore} onClick={onMore}>
              <ArrowDown />
              更多结果
            </button>
          )}
        {suggestions.length > 0 && (
          <nav className={styles.wsSuggestions} aria-label="相关搜索">
            <h2>相关搜索</h2>
            <div>
              {suggestions.map((suggestion) => (
                <button key={suggestion} type="button" onClick={() => onSearch(suggestion)}>
                  <Search aria-hidden />
                  {suggestion}
                </button>
              ))}
            </div>
          </nav>
        )}
      </div>
    </div>
  );
}

// StatusLine counts the results so far and the engines still searching, with
// the engines that gave no answer beside them.
function StatusLine({
  count,
  pending,
  searching,
  children,
}: {
  count: number;
  pending: number;
  searching?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={styles.wsStatus}>
      <span className={styles.wsCount}>
        {searching && <LoaderCircle aria-hidden />}
        {[
          count > 0 ? `${count} 条结果` : searching ? "正在搜索" : "",
          pending > 0 ? `还有 ${pending} 个引擎在搜索` : "",
        ]
          .filter(Boolean)
          .join(" · ")}
      </span>
      {children}
    </div>
  );
}

function Failure({
  error,
  message,
  onRetry,
  inline,
  children,
}: {
  error?: Error;
  message?: string;
  onRetry: () => void;
  inline?: boolean;
  children?: ReactNode;
}) {
  const code = error instanceof APIError ? error.code : "";
  // Turned off is no failure the user can retry.
  const final = accessDenied(error) || code === "web_search_disabled" || code === "torrent_search_disabled";
  return (
    <div className={inline ? `${styles.wsFailure} ${styles.inline}` : styles.wsFailure} role="alert">
      <p>{message ?? errorText(error, "webSearch")}</p>
      {(!final || children) && (
        <div className={styles.wsEmptyActions}>
          {children}
          {!final && (
            <button type="button" className={styles.wsRetry} onClick={onRetry}>
              <RotateCw />
              重试
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// Skeleton holds the place of the first results in their tab's own shape.
function Skeleton({ category }: { category: WebSearchCategory }) {
  if (category === "images") {
    return (
      <div className={styles.wsSkeletonImages} aria-label="正在搜索">
        {[1.5, 1, 1.33, 0.75, 1.6, 1.2, 1, 1.4, 0.8, 1.33, 1.5, 1].map((shape, index) => (
          <span key={index} style={{ "--shape": shape } as CSSProperties} />
        ))}
      </div>
    );
  }
  if (category === "videos") {
    return (
      <div className={styles.wsSkeletonVideos} aria-label="正在搜索">
        {Array.from({ length: 8 }, (_, index) => (
          <span key={index}>
            <i />
            <i />
            <i />
          </span>
        ))}
      </div>
    );
  }
  return (
    <div className={styles.wsSkeletonList} aria-label="正在搜索">
      {Array.from({ length: 5 }, (_, index) => (
        <span key={index}>
          <i />
          <i />
          <i />
          <i />
        </span>
      ))}
    </div>
  );
}
