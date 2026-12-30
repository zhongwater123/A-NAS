import { Check, MoveHorizontal, Search, SlidersHorizontal, X } from "lucide-react";
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";

import { HintButton } from "../../../ui/HintButton";
import type { Candidates, Shot, Tags, Timeline } from "../../api/client";
import {
  ASSISTANT_TIMEOUT,
  type Selection,
  type Trial,
  useCandidates,
  useCut,
  useCutScreen,
  useImported,
  useSearch,
  useTags,
} from "../../app/cut";
import { frameURL, useWork } from "../../app/shell";
import { tagNamed } from "../../lib/tags";
import { filmPosition } from "../../lib/time";
import { ActionButton } from "../../ui/ActionButton";
import { messages as m } from "../../ui/messages";
import { numberOfShot as num, filmText as t } from "../../ui/messages/refine";
import { useToast } from "../../ui/Toast";
import s from "./refine.module.css";
import type { TrackDrag } from "./useTrackDrag";

type Candidate = Candidates["items"][number];
const PLACES = 6; // the candidates shown at most, but for a tag's: all of those
const LOADED = 18; // the pictures of a tag loaded at once, before scrolling on
// One panel for every shot: another one chosen changes its pictures and
// their places, and nothing else is drawn anew (the user, 2026-12-29).
export function Adjust({
  workId,
  shot,
  timeline,
  drag,
  stay,
}: {
  workId: string;
  shot: Shot;
  timeline: Timeline;
  drag: TrackDrag;
  stay: Selection["stay"];
}) {
  const toast = useToast();
  const { store, editor } = useCutScreen();
  const trial = useCut((state) => (state.trial?.slot === shot.slot ? state.trial : undefined));
  const loaded = useCut((state) => state.loadedTrial);
  const canApply = trial && (!trial.candidate || loaded === trial);
  const files = useWork(workId, false).data?.files;
  const [typed, setTyped] = useState("");
  const [query, setQuery] = useState("");
  const [composing, setComposing] = useState(false);
  const [applied, setApplied] = useState("");
  // What is shown is what was done last (docs/specs/venus-candidate-tags.md):
  // a tag clicked, a text searched for, or the shot chosen.
  const [tag, setTag] = useState<string>();
  const field = useRef<HTMLInputElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const choosing = useRef<HTMLDivElement>(null);
  const results = useRef<HTMLDivElement>(null);
  // Scrolled on, the panel keeps room to stay so: a shorter list, as another
  // shot's, leaves the tags where they are.
  const [room, setRoom] = useState(0);
  const scrolled = () => {
    if (!body.current || !choosing.current) return;
    setRoom(body.current.scrollTop > 0 ? body.current.clientHeight - choosing.current.offsetHeight : 0);
  };
  // The candidates' pictures that came: a shot turned back to shows them at once.
  const [pictures] = useState(() => new Set<string>());
  // Shows a tag's pictures, or the shot's own candidates, in the place of a search.
  const show = (name?: string) => {
    setTyped("");
    setQuery("");
    setComposing(false);
    setApplied("");
    setTag(name);
  };
  const [slot, setSlot] = useState(shot.slot);
  if (slot !== shot.slot) {
    setSlot(shot.slot);
    show();
  }
  const memory = useRef(new Map<string, number>());
  const recommendation = useCandidates(workId, typed.trim() ? null : shot.slot, true, tag);
  const tags = useTags(workId);
  const search = useSearch(workId, shot.slot, query, shot.assetId);
  const assets = useImported(workId);
  const result = query ? search : recommendation;
  const items = query ? search.data?.items : recommendation.data?.items;
  const pending = result.isPending || typed.trim() !== query || composing;
  // The tag shown: clicked, or searched for by a word that names it, for which the server may have searched as a text.
  const named = tag ?? (search.data ? search.data.tag : tagNamed(query));
  const seen = new Set([shot.assetId]);
  const choices = items
    ?.filter(({ assetId }) => !seen.has(assetId) && seen.add(assetId))
    .slice(0, named ? undefined : PLACES);
  const places = Math.max(PLACES, tags.data?.items.find(({ name }) => name === named)?.count ?? 0);
  const duration = shot.end - shot.start;
  const current = trial ?? {
    assetId: shot.assetId,
    from: shot.from,
    sourceDuration: shot.sourceDuration,
    duration,
    slot: shot.slot,
    autoplay: false,
  };
  const keep = useRef(false);
  const reset = () => {
    memory.current.clear();
    store.set({ trial: undefined, trialPosition: undefined });
  };
  const clear = () => {
    setTyped("");
    setQuery("");
    setComposing(false);
    field.current?.focus();
  };
  const pick = (name: string) => {
    show(name === named ? undefined : name);
    // Scrolled on, the other list starts at its top, right under the tags.
    if (body.current && choosing.current && results.current)
      body.current.scrollTop = Math.min(
        body.current.scrollTop,
        results.current.offsetTop - choosing.current.offsetHeight - body.current.offsetTop,
      );
  };
  useEffect(() => {
    if (composing) return;
    const id = setTimeout(() => setQuery(typed.trim()), 260);
    return () => clearTimeout(id);
  }, [composing, typed]);
  useLayoutEffect(() => {
    memory.current.clear();
    keep.current = false;
  }, [shot.slot]);
  const revision = useRef(timeline.revision);
  useLayoutEffect(() => {
    if (timeline.revision === revision.current) return;
    revision.current = timeline.revision;
    memory.current.clear();
    if (!keep.current) {
      setTyped("");
      setQuery("");
      setApplied("");
      setTag(undefined);
    }
    keep.current = false;
  }, [timeline.revision]);
  const preview = (clip: Trial) => {
    stay();
    memory.current.set(clip.assetId, clip.from);
    store.set({ trial: clip, trialPosition: clip.from });
  };
  // A candidate describes a beat, not the whole source. A late assets
  // response must not permanently shorten the available in-point range.
  const lengthOf = (assetId: string) =>
    assets.data?.find((asset) => asset.assetId === assetId)?.duration ||
    files?.find((file) => file.assetId === assetId)?.duration ||
    timeline.shots.find((other) => other.assetId === assetId)?.sourceDuration;
  const choose = (candidate: Candidate) => {
    const { assetId } = candidate;
    if (trial?.candidate?.assetId === assetId) {
      reset();
      return;
    }
    const sourceDuration = lengthOf(assetId);
    if (!sourceDuration || sourceDuration <= 0) return;
    const from = Math.max(0, Math.min(sourceDuration - duration, memory.current.get(assetId) ?? candidate.from));
    preview({ candidate, from, slot: shot.slot, assetId, duration, sourceDuration, autoplay: true });
  };
  const replace = async (candidate: Candidate, target: Shot) => {
    const length = lengthOf(candidate.assetId);
    if (!length || !Number.isFinite(length) || length <= 0) {
      toast(t.badTrial);
      return;
    }
    const from = Math.max(
      0,
      Math.min(length - (target.end - target.start), memory.current.get(candidate.assetId) ?? candidate.from),
    );
    if (candidate.assetId === target.assetId) {
      toast(t.alreadyUsed);
      return;
    }
    keep.current = shot.slot === target.slot;
    const done = await editor.applyCandidate(target.slot, candidate.beat, from, candidate.at);
    if (store.get().selectedSlot !== shot.slot) return; // another shot's panel by now
    if (!done) {
      keep.current = false;
      if (query) void search.refetch();
    } else if (query && shot.slot === target.slot) setApplied(query);
  };
  const apply = async () => {
    if (!canApply) return;
    if (trial.candidate) return replace(trial.candidate, shot);
    keep.current = true;
    if (!(await editor.setInPoint(shot.slot, trial.from))) keep.current = false;
  };
  return (
    <aside className={s.adjust} aria-label={t.adjust}>
      <h2>
        <SlidersHorizontal size={16} />
        {t.adjust}
        <span>
          {m.shots} {num(shot.slot)}
        </span>
      </h2>
      <div className={s.adjustBody} ref={body} data-scrolls onScroll={scrolled}>
        <Axis workId={workId} clip={current} onMove={(from) => preview({ ...current, from, autoplay: false })}>
          {trial && (
            <span className={s.trimActions}>
              {trial.sourceDuration >= trial.duration && <small>{filmPosition(trial.from)}</small>}
              <ActionButton onClick={reset}>{t.reset}</ActionButton>
              <ActionButton className={s.primary} disabled={!canApply} onClick={() => void apply()}>
                {t.apply}
              </ActionButton>
            </span>
          )}
        </Axis>
        <div className={s.choosing} ref={choosing}>
          <h3>
            {t.choices}
            <span className={s.search}>
              <Search aria-hidden="true" />
              <input
                ref={field}
                aria-label={t.search}
                placeholder={t.search}
                value={typed}
                maxLength={100}
                onChange={(event) => {
                  setTyped(event.target.value);
                  setApplied("");
                  setTag(undefined);
                  if (!event.target.value) setQuery("");
                }}
                onCompositionStart={() => setComposing(true)}
                onCompositionEnd={() => setComposing(false)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || composing) return;
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    clear();
                  }
                  if (event.key === "Enter") setQuery(typed.trim());
                }}
              />
              {typed && (
                <button type="button" aria-label={t.clear} onClick={clear}>
                  <X />
                </button>
              )}
            </span>
          </h3>
          <TagRow tags={tags.data} waits={tags.isPending} shown={named} pick={pick} />
          <p className={s.showing}>{named ? t.ofTag(named) : query ? t.likeText(query) : t.likeShot}</p>
        </div>
        <div className={s.results} ref={results} aria-busy={pending} style={{ minHeight: room || undefined }}>
          {pending ? (
            <>
              <div className={s.choices} data-count={places}>
                {Array.from({ length: places }, (_, i) => (
                  <div key={i} className={s.blank} />
                ))}
              </div>
              <span className="sr-only">{t.loading}</span>
            </>
          ) : result.isError && (query || !items) ? (
            <span>
              {t.failedChoices}
              <button type="button" disabled={result.isFetching} onClick={() => void result.refetch()}>
                {m.retry}
              </button>
            </span>
          ) : choices?.length ? (
            <Choices
              key={JSON.stringify([tag, query, shot.assetId, choices.map((c) => [c.assetId, c.from])])}
              workId={workId}
              choices={choices}
              selected={trial?.candidate?.assetId}
              used={(item) => timeline.shots.some(({ assetId }) => assetId === item.assetId)}
              available={(item) => (lengthOf(item.assetId) ?? 0) > 0}
              fetching={assets.isFetching}
              retryAssets={() => void assets.refetch()}
              choose={choose}
              drag={drag}
              pictures={pictures}
              replace={replace}
            />
          ) : query || tag ? (
            <span>
              {tag || query === applied ? t.noMore : t.noHits}
              <button type="button" onClick={tag ? () => setTag(undefined) : clear}>
                {t.recommended}
              </button>
            </span>
          ) : (
            <span>{t.none}</span>
          )}
        </div>
      </div>
    </aside>
  );
}

// The tags, in the place they have whatever is shown: 精选 and four more, and
// the rest behind 更多. One searched for by its name shows though it is among
// the rest.
function TagRow({
  tags,
  waits,
  shown,
  pick,
}: {
  tags?: Tags;
  waits: boolean;
  shown?: string;
  pick: (name: string) => void;
}) {
  const [all, setAll] = useState(false);
  const items = tags?.items ?? [];
  const hidden = items.find(({ name, first }) => name === shown && !first)?.name;
  const [last, setLast] = useState<string>();
  if (last !== hidden) {
    setLast(hidden);
    if (hidden) setAll(true);
  }
  // Its height is kept while they are awaited, so that their coming moves nothing.
  if (!items.length) return waits || tags?.pending ? <div className={s.tags} /> : null;
  return (
    <div className={s.tags} role="group" aria-label={t.tags}>
      {items
        .filter(({ first }) => all || first)
        .map(({ name }) => (
          <button key={name} type="button" aria-pressed={name === shown} onClick={() => pick(name)}>
            {name}
          </button>
        ))}
      {items.some(({ first }) => !first) && (
        <button type="button" className={s.moreTags} aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? t.less : t.more}
        </button>
      )}
    </div>
  );
}

function Axis({
  workId,
  clip,
  onMove,
  children,
}: {
  children: React.ReactNode;
  workId: string;
  clip: Trial;
  onMove: (from: number) => void;
}) {
  const { assetId, from, duration, sourceDuration } = clip;
  const position = useCut((state) => (state.trial ? state.trialPosition : undefined));
  if (!sourceDuration) return <h3>{t.start}</h3>;
  const width = Math.min(1, duration / sourceDuration);
  const max = Math.max(0, sourceDuration - duration);
  const rate = sourceDuration / duration;
  return (
    <div className={s.trim}>
      <h3>
        {t.start}
        {rate < 1 && (
          <HintButton hint={t.slowReason} contentClassName={s.slowReason}>
            {Number(rate.toPrecision(3))}×
          </HintButton>
        )}
        {children}
      </h3>
      <div className={s.axis}>
        {/* By place: each keeps its picture until the next one's has come. */}
        {Array.from({ length: 6 }, (_, i) => (
          <img key={i} alt="" src={frameURL(workId, assetId, (sourceDuration * i) / 6)} />
        ))}
        <div className={s.range} style={{ width: `${width * 100}%`, left: `${(from / sourceDuration) * 100}%` }}>
          {max > 0 && <MoveHorizontal size={16} />}
        </div>
        {position !== undefined && <i style={{ left: `${(position / sourceDuration) * 100}%` }} />}
        <input
          type="range"
          aria-label={t.start}
          disabled={!max}
          min={0}
          max={max}
          step={0.01}
          value={from}
          onChange={(event) => onMove(event.target.valueAsNumber)}
          style={{ "--thumb": `${width * 100}%` } as React.CSSProperties}
        />
      </div>
      <div className={s.times}>
        {[0, 1, 2, 3, 4].map((index) => (
          <span key={index}>{Number(((sourceDuration * index) / 4).toFixed(2))}s</span>
        ))}
      </div>
    </div>
  );
}

// What scrolls node: the panel, or on a phone the page around it.
function scrollerOf(node: Element) {
  let at = node.parentElement;
  while (at && !(/auto|scroll/.test(getComputedStyle(at).overflowY) && at.scrollHeight > at.clientHeight))
    at = at.parentElement;
  return at;
}

function Choices({
  workId,
  choices,
  selected,
  used,
  available,
  fetching,
  retryAssets,
  choose,
  drag,
  pictures,
  replace,
}: {
  used: (c: Candidate) => boolean;
  drag: TrackDrag;
  pictures: Set<string>;
  replace: (candidate: Candidate, target: Shot) => Promise<void>;
  workId: string;
  choices: Candidate[];
  selected?: string;
  fetching: boolean;
  retryAssets: () => void;
  available: (c: Candidate) => boolean;
  choose: (c: Candidate) => void;
}) {
  const pictureOf = (c: Candidate) => frameURL(workId, c.assetId, c.from);
  const [status, setStatus] = useState<Record<string, "ok" | "failed">>(() =>
    Object.fromEntries(choices.filter((c) => pictures.has(pictureOf(c))).map((c) => [c.assetId, "ok"])),
  );
  const [attempt, setAttempt] = useState<Record<string, number>>({});
  // A tag has as many pictures as videos: those further down are loaded as
  // the panel is scrolled to them, blank until then.
  const [limit, setLimit] = useState(() => (typeof IntersectionObserver === "undefined" ? choices.length : LOADED));
  const loading = choices.slice(0, limit);
  const further = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!further.current) return;
    // Those passed by are loaded too, as when the list came anew scrolled on.
    // The margin only counts at the edges of the root: it must be what scrolls.
    const root = scrollerOf(further.current);
    const near = new IntersectionObserver(
      (entries) => entries.some((entry) => entry.isIntersecting) && setLimit(limit + LOADED),
      { root, rootMargin: "100000px 0px 200px" },
    );
    near.observe(further.current);
    return () => near.disconnect();
  }, [limit]);
  const missing = loading.some((c) => !available(c));
  // The parent keys this batch by query and ordered source frames.
  const [every] = useState(() => choices.map((c) => c.assetId));
  useEffect(() => {
    const timer = setTimeout(
      () =>
        setStatus((prev) => {
          const next = { ...prev };
          for (const id of every.slice(0, limit)) next[id] ??= "failed";
          return next;
        }),
      ASSISTANT_TIMEOUT,
    );
    return () => clearTimeout(timer);
  }, [attempt, every, limit]);
  const failed = loading.filter((item) => status[item.assetId] === "failed");
  const retry = () => {
    if (missing) retryAssets();
    const next = { ...attempt };
    const rest = { ...status };
    for (const { assetId } of failed) {
      next[assetId] = (next[assetId] ?? 0) + 1;
      delete rest[assetId];
    }
    setAttempt(next);
    setStatus(rest);
  };
  const pending = loading.some((c) => !status[c.assetId]) || (missing && fetching);
  const shown = (c: Candidate) => status[c.assetId] === "ok" && available(c);
  const waits = (c: Candidate) => !status[c.assetId] || (!available(c) && fetching && status[c.assetId] === "ok");
  const count = loading.filter(shown).length;
  const later = choices.length - loading.length;
  return (
    <>
      <div className={s.choices} data-count={loading.filter((c) => shown(c) || waits(c)).length + later}>
        {/* One place for each from the start: a blank that moved would take
            the scroll with it. */}
        {choices.map((c, i) => (
          <Fragment key={c.assetId}>
            {(i >= limit || waits(c)) && <div ref={i === limit ? further : undefined} className={s.blank} />}
            {i < limit && (
              <ActionButton
                hidden={!shown(c)}
                disabled={!available(c)}
                aria-label={t.option(i + 1)}
                aria-pressed={c.assetId === selected}
                aria-description={used(c) ? m.footageUsed : undefined}
                onPointerDown={(event) => drag.begin(event, { replace: (target) => void replace(c, target) })}
                onClick={(event) => {
                  if (!drag.ignoreClick(event)) choose(c);
                }}
              >
                <img
                  draggable={false}
                  key={attempt[c.assetId] ?? 0}
                  alt=""
                  src={pictureOf(c)}
                  onLoad={() => {
                    pictures.add(pictureOf(c));
                    setStatus((prev) => ({ ...prev, [c.assetId]: "ok" }));
                  }}
                  onError={() => {
                    pictures.delete(pictureOf(c));
                    setStatus((prev) => ({ ...prev, [c.assetId]: "failed" }));
                  }}
                />
                {used(c) && <small aria-hidden="true">{m.footageUsed}</small>}
                {selected === c.assetId && <Check />}
              </ActionButton>
            )}
          </Fragment>
        ))}
      </div>
      {pending ? (
        <span className="sr-only">{count ? t.waiting : t.loading}</span>
      ) : failed.length || missing ? (
        <span>
          {count ? t.partial : t.failedChoices}
          <button type="button" onClick={retry}>
            {m.retry}
          </button>
        </span>
      ) : null}
    </>
  );
}
