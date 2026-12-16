// 按天概览 (M3-3): the files by the day they were shot, each day's first
// frames side by side. A file or a whole day is selected or not (去掉的段不上传),
// one at least (至少保留1段), at most five are starred (a star selects its
// file), and 横拍 or 竖拍 puts that kind first in each day. Every change is
// saved as it is made (useSelection). Hovering a frame half a second plays
// the file, muted.
import { useEffect, useRef, useState } from "react";

import type { Project } from "../../api/client";
import { useProjectFiles, useSelection } from "../../app/features";
import type { LocalEntry } from "../../app/localImport";
import { fileThumbnailURL } from "../../app/media";
import { useObjectURL, usePreview } from "../../app/resources";
import type { SelectionChange } from "../../app/works";
import { dayOf } from "../../lib/days";
import { editable as isEditable } from "../../lib/pages";
import { clock } from "../../lib/time";
import { messages } from "../../ui/messages";
import { RetryImage } from "../../ui/RetryImage";
import { useToast } from "../../ui/Toast";
import styles from "./prepare.module.css";

type ProjectFile = Project["files"][number];
type Orientation = "landscape" | "portrait";

const MAX_STARS = 5;
const PREVIEW_AFTER = 500;
const weekday = new Intl.DateTimeFormat("zh-CN", { weekday: "short", timeZone: "UTC" });

const orientationOf = (file: ProjectFile): Orientation | undefined =>
  file.width && file.height ? (file.height > file.width ? "portrait" : "landscape") : undefined;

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
  day ? `${day.slice(5)} ${weekday.format(new Date(`${day}T00:00:00Z`))}` : messages.unknownDay;

export function DayOverview({ work }: { work: Project }) {
  const selection = useSelection(work.id);
  const files = useProjectFiles(work);
  const toast = useToast();
  const [first, setFirst] = useState<Orientation>();
  const editable = isEditable(work.state);
  // The files not found here, once a draw rather than searched for each thumbnail.
  const notHere = new Set(files.missing);
  const usable = work.files.filter((file) => !file.readFailed);
  const length = usable.reduce((sum, file) => sum + (file.duration ?? 0), 0);
  const groups = days(work.files);
  const counts = { landscape: 0, portrait: 0 };
  for (const file of usable) {
    const orientation = orientationOf(file);
    if (orientation) counts[orientation] += 1;
  }
  const stars = work.files.filter((file) => file.starred).length;
  const selected = work.files.filter((file) => file.selected).length;

  const save = (changes: SelectionChange[]) => selection.change(changes);
  // A file or a day selected or left out. Leaving out the last files
  // selected is refused (PRD A.3): the page says 至少保留1段 and nothing
  // changes.
  const setSelected = (list: ProjectFile[], on: boolean) => {
    const changing = list.filter((file) => file.selected !== on);
    if (changing.length === 0) return;
    if (!on && changing.length >= selected) return toast(messages.keepOne);
    void save(changing.map((file) => ({ fileId: file.id, selected: on })));
  };
  const star = (file: ProjectFile) => {
    const starring = !file.starred;
    if (starring && stars >= MAX_STARS) return toast(messages.tooManyStars);
    // The server selects a file it stars, and unstars one left out (星标自动勾选).
    // N is counted in the project as saved: two stars clicked before the
    // list is read again are 1/5 and 2/5 (#980 review).
    void save([{ fileId: file.id, starred: starring }]).then((saved) => {
      if (!saved) return;
      toast(starring ? messages.starred(saved.files.filter((f) => f.starred).length) : messages.unstarred);
    });
  };
  const toggle = (orientation: Orientation) => {
    const next = first === orientation ? undefined : orientation;
    if (next) toast(messages.firstInEachDay[next]);
    setFirst(next);
  };

  return (
    <section aria-label={messages.overviewLabel}>
      <header className={styles.overviewHead}>
        <h2>{messages.overview(groups.filter((g) => g.day).length, work.fileCount)}</h2>
        <span className={styles.muted}>{clock(length)}</span>
        <span className={styles.spacer} />
        <button type="button" aria-pressed={first === "landscape"} onClick={() => toggle("landscape")}>
          {messages.landscape(counts.landscape)}
        </button>
        <button type="button" aria-pressed={first === "portrait"} onClick={() => toggle("portrait")}>
          {messages.portrait(counts.portrait)}
        </button>
      </header>
      {groups.map(({ day, files: list }) => {
        const choosable = list.filter((file) => !file.readFailed && !file.missingOnResume);
        const chosen = choosable.filter((file) => file.selected).length;
        const ordered = first
          ? [...list].sort((a, b) => Number(orientationOf(b) === first) - Number(orientationOf(a) === first))
          : list;
        return (
          <div key={day ?? "unknown"} className={styles.day} data-excluded={chosen === 0 || undefined}>
            <div className={styles.dayHead}>
              <DayBox
                label={messages.selectDay(dayLabel(day))}
                checked={chosen > 0 && chosen === choosable.length}
                mixed={chosen > 0 && chosen < choosable.length}
                disabled={!editable || choosable.length === 0}
                onChange={(on) => setSelected(choosable, on)}
              />
              <span className={styles.dayName}>
                <span>{dayLabel(day)}</span>
                <small>{chosen === 0 ? messages.dayExcluded(list.length) : messages.dayFiles(list.length)}</small>
              </span>
            </div>
            <div className={styles.thumbs}>
              {ordered.map((file) => (
                <Thumb
                  key={file.id}
                  workId={work.id}
                  file={file}
                  entry={files.entryOf(file)}
                  missing={notHere.has(file)}
                  dimmed={first !== undefined && orientationOf(file) !== first}
                  editable={editable}
                  onSelect={() => setSelected([file], !file.selected)}
                  onStar={() => star(file)}
                  onRetry={(key) =>
                    void files.retry(key).then((ok) => {
                      if (!ok) toast(messages.retryStillFailed(1));
                    })
                  }
                  onSkip={() =>
                    void files.skip(file.id, files.entryOf(file)?.key).then((done) => {
                      if (done === "skipped") toast(messages.skippedFiles(1));
                    })
                  }
                />
              ))}
            </div>
          </div>
        );
      })}
    </section>
  );
}

function DayBox({
  label,
  checked,
  mixed,
  disabled,
  onChange,
}: {
  label: string;
  checked: boolean;
  mixed: boolean;
  disabled: boolean;
  onChange: (on: boolean) => void;
}) {
  const box = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (box.current) box.current.indeterminate = mixed;
  }, [mixed]);
  return (
    <input
      ref={box}
      type="checkbox"
      aria-label={label}
      checked={checked}
      disabled={disabled}
      onChange={() => onChange(!checked)}
    />
  );
}

function Thumb({
  workId,
  file,
  entry,
  missing,
  dimmed,
  editable,
  onSelect,
  onStar,
  onRetry,
  onSkip,
}: {
  workId: string;
  file: ProjectFile;
  entry?: LocalEntry;
  missing: boolean;
  dimmed: boolean;
  editable: boolean;
  onSelect: () => void;
  onStar: () => void;
  onRetry: (key: string) => void;
  onSkip: () => void;
}) {
  const localFrame = useObjectURL(entry?.frame);
  const frame = localFrame ?? (file.hasThumbnail ? fileThumbnailURL(workId, file.id) : undefined);
  const failed = file.readFailed;
  const unavailable = failed || file.missingOnResume;
  return (
    // Without a picture the card is a plain grey block, as the design draws
    // it; the name stays in the tooltip and the checkbox's label.
    <div
      className={styles.thumb}
      title={file.name}
      data-dimmed={dimmed || undefined}
      data-off={!file.selected || undefined}
    >
      {!unavailable && (entry || frame) ? <Preview entry={entry} frame={frame} /> : BLANK}
      <input
        type="checkbox"
        className={styles.select}
        aria-label={messages.selectFile(file.name)}
        checked={file.selected}
        disabled={!editable || unavailable}
        onChange={onSelect}
      />
      <button
        type="button"
        className={styles.star}
        aria-label={messages.starFile(file.name)}
        aria-pressed={file.starred}
        disabled={!editable || unavailable}
        onClick={onStar}
      >
        ★
      </button>
      {failed && editable && (
        <span className={styles.overlay}>
          {messages.readFailed}
          {entry?.state === "failed" && (
            <button type="button" onClick={() => onRetry(entry.key)}>
              {messages.retryFailed}
            </button>
          )}
          <button type="button" onClick={onSkip}>
            {messages.skip}
          </button>
        </span>
      )}
      {file.missingOnResume && <span className={styles.overlay}>{messages.resumeMissing}</span>}
      {missing && editable && (
        <span className={styles.overlay}>
          {messages.notFound}
          <button type="button" onClick={onSkip}>
            {messages.skip}
          </button>
        </span>
      )}
      {file.duration !== undefined && <span className={styles.length}>{clock(file.duration)}</span>}
    </div>
  );
}

// BLANK is the grey block of a card without a picture.
const BLANK = <span className={styles.blank} />;

// Preview shows the first frame: this tab's own, or the small image the NAS
// kept (hasThumbnail) once the file is no longer here; a grey block where
// there is neither or it does not load. Hovered half a second, it plays the
// file from the start, muted, looping, with a 2px line of how far it is;
// leaving stops it. Playing needs the file itself: without it the frame stays.
// Chrome without an HEVC decoder still plays such a file with no picture
// (videoWidth 0), so the line moves only once there is something to see.
function Preview({ entry, frame }: { entry?: LocalEntry; frame?: string }) {
  const player = usePreview("hover");
  const video = useRef<HTMLVideoElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [playing, setPlaying] = useState(false);
  const [share, setShare] = useState(0);
  const source = useObjectURL(playing ? entry?.file : undefined);
  useEffect(() => {
    if (playing && source && video.current) void player.play(video.current);
  }, [playing, source, player]);
  useEffect(() => () => clearTimeout(timer.current), []);
  const enter = () => {
    if (entry) timer.current = setTimeout(() => setPlaying(true), PREVIEW_AFTER);
  };
  const leave = () => {
    clearTimeout(timer.current);
    player.stop();
    setPlaying(false);
    setShare(0);
  };
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: hovering only previews; the frame stays as it was without it
    <span className={styles.preview} onMouseEnter={enter} onMouseLeave={leave}>
      {frame ? <RetryImage key={frame} src={frame} loading="lazy" fallback={BLANK} /> : BLANK}
      {playing && source && (
        <video
          ref={video}
          src={source}
          muted
          loop
          playsInline
          onTimeUpdate={(event) => {
            const { videoWidth, duration, currentTime } = event.currentTarget;
            setShare(videoWidth > 0 && duration ? currentTime / duration : 0);
          }}
        />
      )}
      {playing && <span className={styles.played} style={{ width: `${share * 100}%` }} />}
    </span>
  );
}
