import { Check, Star } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { chooseFiles } from "../../../lib/pickedFiles";
import type { Project } from "../../api/client";
import { exampleNumber } from "../../app/example";
import { useProjectFiles, useSelection } from "../../app/features";
import { keyOf, type LocalEntry, projectFileKey } from "../../app/localImport";
import { fileThumbnailURL } from "../../app/media";
import { useNasPreview } from "../../app/nas";
import { useObjectURL, usePreview } from "../../app/resources";
import { dayOf } from "../../lib/days";
import { ACCEPT } from "../../lib/localRead";
import { editable as isEditable } from "../../lib/pages";
import { clock } from "../../lib/time";
import { messages } from "../../ui/messages";
import { RetryImage } from "../../ui/RetryImage";
import { useToast } from "../../ui/Toast";
import { AddFiles } from "./AddFiles";
import styles from "./prepare.module.css";
import { useBrush } from "./useBrush";

type ProjectFile = Project["files"][number];
type Orientation = "landscape" | "portrait";

const PREVIEW_AFTER = 100;
const weekday = new Intl.DateTimeFormat("zh-CN", { weekday: "short", timeZone: "UTC" });

const orientationOf = (file: ProjectFile): Orientation | undefined =>
  file.width && file.height && file.width !== file.height
    ? file.height > file.width
      ? "portrait"
      : "landscape"
    : undefined;

// days groups the files by day, in the order they were shot, 未知日期 last.
function days(files: ProjectFile[]): { day?: string; files: ProjectFile[] }[] {
  const byDay = new Map<string | undefined, ProjectFile[]>();
  const sorted = [...files].sort((a, b) => (a.takenAt ?? "").localeCompare(b.takenAt ?? ""));
  for (const file of sorted) {
    const day = file.readFailed ? undefined : dayOf(file.takenAt);
    byDay.set(day, [...(byDay.get(day) ?? []), file]);
  }
  return [...byDay.entries()]
    .sort(([a], [b]) => (a === undefined ? 1 : b === undefined ? -1 : a.localeCompare(b)))
    .map(([day, list]) => ({ day, files: list }));
}

const dayLabel = (day: string | undefined) =>
  day
    ? `${dateLabel.format(new Date(`${day}T00:00:00Z`))} ${weekday.format(new Date(`${day}T00:00:00Z`))}`
    : messages.undatedClips;

const dateLabel = new Intl.DateTimeFormat("zh-CN", { month: "long", day: "numeric", timeZone: "UTC" });
const ready = (file: ProjectFile) => file.read && !file.readFailed && !file.missingOnResume;

export function DayOverview({ work, paused }: { work: Project; paused: boolean }) {
  const selection = useSelection(work.id);
  const toast = useToast();
  const starCount = work.files.filter((file) => file.starred).length;
  const toggleStar = async (file: ProjectFile) => {
    if (!file.starred && starCount >= 5) return toast(messages.starsFull);
    const saved = await selection.change([{ fileId: file.id, starred: !file.starred }]);
    if (saved)
      toast(file.starred ? messages.starRemoved : messages.starAdded(saved.files.filter((f) => f.starred).length));
  };
  const toggleClip = async (file: ProjectFile) => {
    const clear = file.selected && file.starred;
    const saved = await selection.change([
      { fileId: file.id, selected: !file.selected, ...(clear ? { starred: false } : {}) },
    ]);
    if (saved && clear) toast(messages.starRemoved);
  };
  const files = useProjectFiles(work);
  const [filter, setFilter] = useState<Orientation | "all">("all");
  const [hovered, setHovered] = useState<string>();
  const editable = isEditable(work.state);
  const missing = new Set(files.missing);
  const usable = work.files.filter(ready);
  const visible = work.files.filter((file) => !file.readFailed && (filter === "all" || orientationOf(file) === filter));
  const choices = visible.filter(ready);
  const apply = (ids: Set<string>, selected: boolean) => {
    const changes = choices
      .filter((file) => ids.has(file.id) && file.selected !== selected)
      .map((file) => ({ fileId: file.id, selected }));
    if (changes.length) void selection.change(changes);
  };
  const { area, begin, preview, skipClick } = useBrush(({ ids, selected }) => apply(ids, selected));
  const checked = (file: ProjectFile) => ready(file) && (preview?.ids.has(file.id) ? preview.selected : file.selected);
  const selected = usable.filter(checked).length;
  const all = choices.length > 0 && choices.every(checked);
  const labels = {
    all: messages.allClips(usable.length),
    landscape: messages.landscape(usable.filter((file) => orientationOf(file) === "landscape").length),
    portrait: messages.portrait(usable.filter((file) => orientationOf(file) === "portrait").length),
  };
  return (
    <section className={styles.overview} aria-label={messages.overviewLabel}>
      <header className={styles.overviewHead}>
        <h2>{messages.materialsTitle}</h2>
        <span className={styles.muted}>{messages.selectedClips(selected, usable.length)}</span>
        <button
          className={styles.bulk}
          type="button"
          disabled={!editable || !choices.length}
          onClick={() => apply(new Set(choices.map((file) => file.id)), !all)}
        >
          {all ? messages.clearVisible : messages.selectVisible}
        </button>
        <AddFiles work={work} />
      </header>
      <div className={styles.filters}>
        {(["all", "landscape", "portrait"] as const).map((key) => (
          <button
            type="button"
            key={key}
            aria-pressed={filter === key}
            onClick={() => {
              setFilter(key);
              setHovered(undefined);
            }}
          >
            {labels[key]}
          </button>
        ))}
      </div>
      <div ref={area} className={styles.groups}>
        {!visible.length && (
          <p className={styles.empty}>{filter === "all" ? messages.noUsableClips : messages.noMatchingClips}</p>
        )}
        {days(visible).map(({ day, files: list }) => (
          <div key={day ?? "unknown"} className={styles.day}>
            <div className={styles.dayHead}>
              <span>{dayLabel(day)}</span>
              <span className={styles.muted}>
                {list.some((file) => !file.read)
                  ? messages.dayReady(list.filter(ready).length, list.length)
                  : messages.dayFiles(list.length)}
              </span>
            </div>
            <div className={styles.thumbs}>
              {list.map((file) => {
                const entry = files.entryOf(file);
                const available = ready(file);
                const selected = checked(file);
                const example = exampleNumber(file);
                const reading = paused
                  ? messages.pausedClip
                  : entry?.state === "reading"
                    ? messages.readingClip
                    : messages.waitingClip;
                return (
                  <div
                    key={file.id}
                    className={styles.thumb}
                    title={file.name}
                    data-portrait={orientationOf(file) === "portrait" || undefined}
                    data-off={!selected || undefined}
                    data-reading={!file.read || undefined}
                  >
                    <Preview
                      workId={work.id}
                      file={file}
                      entry={entry}
                      hover={available && hovered === file.id && !preview}
                    />
                    <input
                      type="checkbox"
                      className={styles.select}
                      data-clip={file.id}
                      aria-label={messages.selectFile(file.name)}
                      checked={selected}
                      disabled={!editable || !available}
                      onPointerDown={begin}
                      onPointerEnter={(event) => {
                        if (event.pointerType === "mouse" && available) setHovered(file.id);
                      }}
                      onPointerLeave={() => setHovered(undefined)}
                      onChange={(event) => {
                        if (skipClick() && (event.nativeEvent as MouseEvent).detail > 0) return;
                        void toggleClip(file);
                      }}
                    />
                    {available && (
                      <span className={styles.tick} aria-hidden="true">
                        {selected && <Check size={14} strokeWidth={2.5} />}
                      </span>
                    )}
                    {available && (
                      <button
                        type="button"
                        aria-label={messages.starFile(file.name)}
                        aria-pressed={!!file.starred}
                        className={styles.star}
                        disabled={!editable}
                        onClick={() => void toggleStar(file)}
                      >
                        <Star size={20} strokeWidth={2} fill={file.starred ? "currentColor" : "none"} />
                      </button>
                    )}
                    {available &&
                      (selected || file.starred) &&
                      !entry &&
                      !file.assetId &&
                      !file.nasAssetId &&
                      editable && (
                        <button
                          type="button"
                          className={styles.reselect}
                          onClick={() => {
                            chooseFiles({ accept: ACCEPT, multiple: false }, (chosen) => {
                              const first = chosen[0];
                              if (!first) return;
                              if (keyOf(first, first.lastModified) !== projectFileKey(file))
                                return toast(messages.pickMatchingClip(file.name));
                              files.rechoose([first]);
                            });
                          }}
                        >
                          {messages.reselectClip}
                        </button>
                      )}
                    {file.missingOnResume && <span className={styles.overlay}>{messages.resumeMissing}</span>}
                    {missing.has(file) && editable && (
                      <span className={styles.overlay}>
                        {messages.notFound}
                        <button type="button" onClick={() => void files.skip(file.id, entry?.key)}>
                          {messages.skip}
                        </button>
                      </span>
                    )}
                    <span className={styles.length}>
                      {!file.read
                        ? reading
                        : example
                          ? messages.exampleClip(example)
                          : file.duration !== undefined
                            ? clock(file.duration)
                            : ""}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

function Preview({
  workId,
  file,
  entry,
  hover,
}: {
  workId: string;
  file: ProjectFile;
  entry?: LocalEntry;
  hover: boolean;
}) {
  const frame = useObjectURL(entry?.frame) ?? (file.hasThumbnail ? fileThumbnailURL(workId, file.id) : undefined);
  const blank = <span className={styles.blank} />;
  return (
    <span className={styles.preview}>
      {frame ? <RetryImage key={frame} src={frame} loading="lazy" fallback={blank} /> : blank}
      {hover && (entry?.file || file.nasAssetId) && <HoverVideo file={entry?.file} nasAsset={file.nasAssetId} />}
    </span>
  );
}

// Only the hovered clip owns a media element. Its unmount also cancels a
// pending preview when a drag starts, or the filter removes the clip.
function HoverVideo({ file, nasAsset }: { file?: File; nasAsset?: string }) {
  const player = usePreview("hover");
  const video = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [share, setShare] = useState<number>();
  const inline = useNasPreview(playing ? nasAsset : undefined);
  const src = useObjectURL(playing ? file : undefined) ?? inline;
  useEffect(() => {
    const timer = setTimeout(() => setPlaying(true), PREVIEW_AFTER);
    return () => clearTimeout(timer);
  }, []);
  useEffect(() => {
    if (!src || !video.current) return;
    let active = true;
    void player.play(video.current).then((ok) => {
      if (!ok && active) setPlaying(false);
    });
    return () => {
      active = false;
    };
  }, [player, src]);
  if (!src) return null;
  return (
    <>
      <video
        muted
        loop
        playsInline
        ref={video}
        src={src}
        onError={() => setPlaying(false)}
        style={{ visibility: share === undefined ? "hidden" : "visible" }}
        // The first timeupdate can lag the decoded picture by a quarter second.
        onLoadedData={(event) => {
          if (event.currentTarget.videoWidth > 0) setShare(0);
        }}
        onTimeUpdate={(event) => {
          const { duration, videoWidth, currentTime } = event.currentTarget;
          setShare(videoWidth > 0 && duration ? currentTime / duration : undefined);
        }}
      />
      <span className={styles.played} style={{ width: `${(share ?? 0) * 100}%` }} />
      {share !== undefined && <span className={styles.previewTag}>{messages.clipPreview}</span>}
    </>
  );
}
