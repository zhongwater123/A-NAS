// 添加素材 (M7-4), under the candidates: a 640-wide dialog, 添加素材 ·
// 放进镜头 N · 段落名, with the project's videos already uploaded and
// analysed, by the day they were shot (the prototype's renderAddLib). One
// click closes it and puts that video in the slot, from its middle (PRD 3.1:
// useEditor's place), as the prototype's addFromLib does; the slot becomes an
// anchor and the beat taken out leads its candidates (the contract's place).
// Videos already in the film are listed too (the prototype lists them all),
// marked 已在片中 (#952 P2-4): putting one in again is refused unless it is
// the slot's own video, and the server's reason is then said.
//
// ActionButton greys 添加素材 and the videos while an edit is made, while the
// film is made or exported, and for the sample, without saying why (PRD
// A.5). The button is in 分镜, which shows only with a shot selected, so
// there is always a slot to put the video in.
//
// 本机文件 (#880), the second tab: the prototype's drop zone opens the
// system's picker, or takes a video dropped on it; the dialog closes and the
// video uploads, is analysed and goes in the slot by itself
// (app/localFootage.ts), the shot card saying 上传中, then 分析中. One video
// for a slot: of several dropped, the first that can be uploaded (the
// prototype's addLocalFile puts one in, however many were picked; 待产品确认).
// One that cannot (not a video Venus takes, over 4 GiB) is said as the start
// page says it. Shown only once VideoCut takes such a video
// (localFootageServed), so that none is uploaded for nothing.
import { Plus } from "lucide-react";
import { Dialog, Tabs } from "radix-ui";
import { type DragEvent, useState } from "react";

import { carriesFiles, chooseFiles, pickedFromDrop } from "../../../lib/pickedFiles";
import { useEditor } from "../../app/editor";
import { useImported, useTimeline } from "../../app/features";
import { localFootageServed, useLocalFootage } from "../../app/localFootage";
import { frameURL } from "../../app/media";
import { dayOf } from "../../lib/days";
import { ACCEPT, refusal } from "../../lib/localRead";
import { ActionButton } from "../../ui/ActionButton";
import { Empty } from "../../ui/Empty";
import { messages } from "../../ui/messages";
import { useToast } from "../../ui/Toast";
import venus from "../../ui/venus.module.css";
import { useWindowRoot } from "../../ui/windowRoot";
import styles from "./cut.module.css";

type Video = NonNullable<ReturnType<typeof useImported>["data"]>[number];

const weekday = new Intl.DateTimeFormat("zh-CN", { weekday: "short", timeZone: "UTC" });

// 11-02 周六, as the prototype and the prepare page write a day; 未知日期 without one.
const dayLabel = (day: string | undefined) =>
  day ? `${day.slice(5)} ${weekday.format(new Date(`${day}T00:00:00Z`))}` : messages.unknownDay;

const shotAt = (video: Video) => (video.takenAt ? Date.parse(video.takenAt) : 0) || 0;

// byDay groups the analysed videos by the day they were shot, in the order
// they were shot, 未知日期 last, as the prepare page's 按天概览 does. A video
// still analysed, or skipped, cannot be placed (the contract's place).
export function byDay(videos: readonly Video[]): { day?: string; videos: Video[] }[] {
  const placeable = videos
    .filter((video) => video.analysis === "done")
    // By the moment shot, whatever offset each was written in.
    .sort((a, b) => shotAt(a) - shotAt(b) || Date.parse(a.addedAt) - Date.parse(b.addedAt));
  const days = new Map<string | undefined, Video[]>();
  for (const video of placeable) {
    const day = dayOf(video.takenAt);
    days.set(day, [...(days.get(day) ?? []), video]);
  }
  return [...days.entries()]
    .sort(([a], [b]) => (a === undefined ? 1 : b === undefined ? -1 : a.localeCompare(b)))
    .map(([day, list]) => ({ day, videos: list }));
}

export function AddFootage({ workId, slot, part }: { workId: string; slot: number; part: string }) {
  const [open, setOpen] = useState(false);
  const editor = useEditor(workId);
  const footage = useLocalFootage();
  const toast = useToast();
  const root = useWindowRoot();
  const place = (assetId: string) => {
    setOpen(false);
    void editor.place(slot, assetId);
  };
  const upload = (files: File[]) => {
    const file = files.find((f) => refusal(f) === undefined);
    if (!file) {
      const why = files.map(refusal);
      if (why.includes("format")) toast(messages.skippedFormat(why.filter((r) => r === "format").length));
      if (why.includes("too_large")) toast(messages.skippedLarge(why.filter((r) => r === "too_large").length));
      return;
    }
    setOpen(false);
    footage.add(slot, file);
  };
  return (
    <>
      <ActionButton className={styles.addFootage} onClick={() => setOpen(true)}>
        <Plus size={16} strokeWidth={1.5} aria-hidden="true" />
        {messages.addFootage}
      </ActionButton>
      <Dialog.Root open={open} onOpenChange={setOpen}>
        {/* Inside the window, as the page's other dialogs (WindowRoot). */}
        <Dialog.Portal container={root?.current}>
          <Dialog.Overlay className={venus.dialogBackdrop} />
          <Dialog.Content className={styles.addDialog} aria-describedby={undefined}>
            <div className={styles.addHead}>
              <Dialog.Title>{messages.addFootage}</Dialog.Title>
              <span>{messages.placeInto(slot, part)}</span>
              <Dialog.Close className={styles.addClose} aria-label={messages.close} title={messages.close}>
                ×
              </Dialog.Close>
            </div>
            {/* 已导入素材 first, each time it opens (the prototype's openAdd). */}
            <Tabs.Root defaultValue="imported">
              <Tabs.List className={styles.addTabs} aria-label={messages.addFootage}>
                <Tabs.Trigger value="imported" className={styles.addTab}>
                  {messages.importedFootage}
                </Tabs.Trigger>
                {localFootageServed.value && (
                  <Tabs.Trigger value="local" className={styles.addTab}>
                    {messages.localFiles}
                  </Tabs.Trigger>
                )}
              </Tabs.List>
              <Tabs.Content value="imported">
                <Imported workId={workId} onPick={place} />
              </Tabs.Content>
              {localFootageServed.value && (
                <Tabs.Content value="local">
                  <LocalFiles onPick={upload} />
                </Tabs.Content>
              )}
            </Tabs.Root>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}

// LocalFiles: the prototype's drop zone (拖放视频或文件夹到此处，或点击选择)
// and its hint; a click opens the system's picker for one video, and a drop
// takes files and folders (pickedFromDrop walks them).
function LocalFiles({ onPick }: { onPick: (files: File[]) => void }) {
  const [over, setOver] = useState(false);
  const dragOver = (event: DragEvent) => {
    if (!carriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    setOver(true);
  };
  const drop = (event: DragEvent) => {
    if (!carriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    setOver(false);
    void pickedFromDrop(event.dataTransfer).then((picked) => onPick(picked.map(({ file }) => file)));
  };
  return (
    <section className={styles.localFiles} aria-label={messages.localFiles}>
      <button
        type="button"
        className={styles.localDrop}
        data-over={over}
        onClick={() => chooseFiles({ accept: ACCEPT }, onPick)}
        onDragOver={dragOver}
        onDragLeave={() => setOver(false)}
        onDrop={drop}
      >
        {messages.dropFootage}
      </button>
      <p className={styles.importedHint}>{messages.placeAfterUpload}</p>
    </section>
  );
}

// A day shows its first five videos and +N for the rest, as the prototype's
// row of six; +N shows the whole day (the user's decision of 12-04,
// confirmed 12-06; the prototype's +N does nothing).
const SHOWN = 5;

// Imported: 这趟已导入的素材，按天, each day's videos at the middle frame, the
// piece that goes in. A video whose preview proxy could not be made
// (proxy = failed) is still listed, greyed and marked 无法预览, and cannot be
// put in: the shot would only ever say 这段画面加载失败 (the user's decision
// of 12-06, #848).
function Imported({ workId, onPick }: { workId: string; onPick: (assetId: string) => void }) {
  const imported = useImported(workId);
  const timeline = useTimeline(workId, false);
  const used = new Set(timeline.data?.shots.map((shot) => shot.assetId));
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  return (
    <section className={styles.imported} aria-label={messages.importedFootage}>
      <p className={styles.importedHint}>{messages.importedByDay}</p>
      {imported.isPending && <p className={styles.importedHint}>{messages.loading}</p>}
      {imported.isError && (
        <Empty
          text={messages.importedFailed}
          action={
            <button type="button" onClick={() => void imported.refetch()}>
              {messages.retry}
            </button>
          }
        />
      )}
      {imported.data &&
        byDay(imported.data).map(({ day, videos }) => {
          const label = dayLabel(day);
          const key = day ?? "unknown";
          const more = opened.has(key) ? 0 : Math.max(0, videos.length - SHOWN);
          const shown = more > 0 ? videos.slice(0, SHOWN) : videos;
          return (
            <div key={key} className={styles.importedDay}>
              <p className={styles.importedDate}>
                {label}
                <br />
                <span>{messages.footageCount(videos.length)}</span>
              </p>
              <div className={styles.importedGrid}>
                {shown.map((video, i) => {
                  const failed = video.proxy === "failed";
                  const inFilm = !failed && used.has(video.assetId);
                  return (
                    <ActionButton
                      key={video.assetId}
                      className={styles.importedVideo}
                      aria-label={
                        failed
                          ? messages.footageUnpreviewable(label, i + 1)
                          : inFilm
                            ? messages.footageUsedItem(label, i + 1)
                            : messages.footageItem(label, i + 1)
                      }
                      disabled={failed}
                      onClick={() => onPick(video.assetId)}
                    >
                      <img src={frameURL(workId, video.assetId, (video.duration ?? 0) / 2)} alt="" />
                      {failed && (
                        <span className={styles.unpreviewable} aria-hidden>
                          {messages.unpreviewable}
                        </span>
                      )}
                      {inFilm && (
                        <span className={styles.footageUsed} aria-hidden>
                          {messages.footageUsed}
                        </span>
                      )}
                    </ActionButton>
                  );
                })}
                {more > 0 && (
                  <button
                    type="button"
                    className={styles.importedMore}
                    aria-label={messages.footageMore(label, more)}
                    onClick={() => setOpened(new Set([...opened, key]))}
                  >
                    {messages.footageMoreCount(more)}
                  </button>
                )}
              </div>
            </div>
          );
        })}
    </section>
  );
}
