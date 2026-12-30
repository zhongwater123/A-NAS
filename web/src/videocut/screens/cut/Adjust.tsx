import { Check, MoveHorizontal, Search, SlidersHorizontal, X } from "lucide-react";
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";

import { HintButton } from "../../../ui/HintButton";
import type { Candidates, Shot, Timeline } from "../../api/client";
import {
  ASSISTANT_TIMEOUT,
  type Selection,
  type Trial,
  useCandidates,
  useCut,
  useCutScreen,
  useImported,
  useSearch,
} from "../../app/cut";
import { frameURL, useWork } from "../../app/shell";
import { filmPosition } from "../../lib/time";
import { ActionButton } from "../../ui/ActionButton";
import { messages as m } from "../../ui/messages";
import { numberOfShot as num, filmText as t } from "../../ui/messages/refine";
import { useToast } from "../../ui/Toast";
import s from "./refine.module.css";
import type { TrackDrag } from "./useTrackDrag";

type Candidate = Candidates["items"][number];
const PLACES = 6; // the candidates shown at most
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
  const field = useRef<HTMLInputElement>(null);
  // The candidates' pictures that came: a shot turned back to shows them at once.
  const [pictures] = useState(() => new Set<string>());
  const [slot, setSlot] = useState(shot.slot);
  if (slot !== shot.slot) {
    setSlot(shot.slot);
    setTyped("");
    setQuery("");
    setComposing(false);
    setApplied("");
  }
  const memory = useRef(new Map<string, number>());
  const recommendation = useCandidates(workId, typed.trim() ? null : shot.slot, true);
  const search = useSearch(workId, shot.slot, query, shot.assetId);
  const assets = useImported(workId);
  const result = query ? search : recommendation;
  const items = query ? search.data : recommendation.data?.items;
  const pending = result.isPending || typed.trim() !== query || composing;
  const choices = items
    ?.filter(
      (item, index, all) => item.assetId !== shot.assetId && index === all.findIndex((c) => c.assetId === item.assetId),
    )
    .slice(0, PLACES);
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
      <div className={s.adjustBody}>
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
        <div className={s.results} aria-busy={pending}>
          {pending ? (
            <>
              <div className={s.choices} data-count={PLACES}>
                {Array.from({ length: PLACES }, (_, i) => (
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
              key={JSON.stringify([query, shot.assetId, choices.map((c) => [c.assetId, c.from])])}
              workId={workId}
              choices={choices}
              selected={trial?.candidate?.assetId}
              available={(item) => (lengthOf(item.assetId) ?? 0) > 0}
              fetching={assets.isFetching}
              retryAssets={() => void assets.refetch()}
              choose={choose}
              drag={drag}
              pictures={pictures}
              replace={replace}
            />
          ) : query ? (
            <span>
              {query === applied ? t.noMore : t.noHits}
              <button type="button" onClick={clear}>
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

function Choices({
  workId,
  choices,
  selected,
  available,
  fetching,
  retryAssets,
  choose,
  drag,
  pictures,
  replace,
}: {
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
  const missing = choices.some((c) => !available(c));
  // The parent keys this batch by query and ordered source frames.
  const [assetIds] = useState(() => choices.map((c) => c.assetId));
  useEffect(() => {
    const timer = setTimeout(
      () =>
        setStatus((prev) => {
          const next = { ...prev };
          for (const id of assetIds) next[id] ??= "failed";
          return next;
        }),
      ASSISTANT_TIMEOUT,
    );
    return () => clearTimeout(timer);
  }, [attempt, assetIds]);
  const failed = choices.filter((item) => status[item.assetId] === "failed");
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
  const pending = choices.some((c) => !status[c.assetId]) || (missing && fetching);
  const shown = (c: Candidate) => status[c.assetId] === "ok" && available(c);
  const waits = (c: Candidate) => !status[c.assetId] || (!available(c) && fetching && status[c.assetId] === "ok");
  const count = choices.filter(shown).length;
  return (
    <>
      <div className={s.choices} data-count={choices.filter((c) => shown(c) || waits(c)).length}>
        {choices.map((c, i) => (
          <Fragment key={c.assetId}>
            {waits(c) && <div className={s.blank} />}
            <ActionButton
              hidden={!shown(c)}
              disabled={!available(c)}
              aria-label={t.option(i + 1)}
              aria-pressed={c.assetId === selected}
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
              {selected === c.assetId && <Check />}
            </ActionButton>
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
