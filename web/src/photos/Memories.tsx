import {
  BellOff,
  ChevronLeft,
  ChevronRight,
  Ellipsis,
  EyeOff,
  FolderPlus,
  Heart,
  ImageMinus,
  ThumbsDown,
} from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";

import type { FamilyMemory } from "../family/api";
import { BabyMemoryCard, useFamilyMemories } from "../family/BabyMemory";
import { type Toast, useToasts } from "../ui/feedback";
import { Menu, MenuItem } from "../ui/Menu";
import {
  deleteMemoryPreference,
  getMemory,
  listMemories,
  listYearMemories,
  type MemoryActionKind,
  type MemorySurface,
  type PhotoAsset,
  type PhotoMemory,
  recordMemoryAction,
  saveMemoryAsAlbum,
  setMemoryReminders,
  thumbnailURL,
} from "./api";
import { messageOf } from "./model";
import styles from "./photos.module.css";
import { Slideshow } from "./Slideshow";

// Memories (docs/architecture/photo-memories.md#界面): today's few stories
// of the caller's libraries, at the top of AI 聚合. Each card is a cover, a
// title and why it is today's; a day without memories shows no row at all.
// 回顾 turns the row to a year's memories (#出口, the year review): those
// the mornings of that year showed, as they are now, a year at a time. For a
// member of 家庭中心 a baby's memory leads the row on its day (#宝宝月龄r7).

// Shown is recorded once per memory and day while the page stays open, not
// each time AI 聚合 is drawn again.
const shownOnce = new Set<string>();

const record = (memory: PhotoMemory, kind: MemoryActionKind, assetId?: string) =>
  recordMemoryAction(memory.libraryId, memory.key, kind, assetId);

export function MemoriesRow({
  viewing,
  refreshKey,
  family = false,
  onOpen,
  onOpenBaby,
  onError,
}: {
  viewing: string;
  refreshKey: number;
  // Whether the caller is in 家庭中心 with a baby.
  family?: boolean;
  onOpen: (memory: PhotoMemory) => void;
  onOpenBaby?: (memory: FamilyMemory) => void;
  onError: (message: string) => void;
}) {
  const [memories, setMemories] = useState<PhotoMemory[]>([]);
  const babyMemories = useFamilyMemories(family, refreshKey).filter((memory) => memory.today);
  const [year, setYear] = useState<number>();
  const [yearMemories, setYearMemories] = useState<PhotoMemory[]>();
  // A year asked for shows nothing until its memories come.
  const [askedYear, setAskedYear] = useState<number>();
  if (year !== askedYear) {
    setAskedYear(year);
    setYearMemories(undefined);
  }
  const thisYear = new Date().getFullYear();
  const reportError = useEffectEvent(onError);
  useEffect(() => {
    if (year === undefined) return;
    let live = true;
    listYearMemories(year).then(
      (items) => {
        if (live) setYearMemories(items);
      },
      (caught) => {
        if (live) reportError(messageOf(caught));
      },
    );
    return () => {
      live = false;
    };
  }, [year, refreshKey]);
  useEffect(() => {
    let live = true;
    listMemories(viewing).then(
      (items) => {
        if (!live) return;
        setMemories(items);
        for (const memory of items) {
          const id = `${memory.libraryId}\u001f${memory.key}\u001f${memory.day}`;
          if (shownOnce.has(id)) continue;
          shownOnce.add(id);
          // A view that fails to record changes nothing the member sees.
          void record(memory, "shown").catch(() => undefined);
        }
      },
      (caught) => {
        if (live) reportError(messageOf(caught));
      },
    );
    return () => {
      live = false;
    };
  }, [viewing, refreshKey]);
  if (!memories.length && !babyMemories.length && year === undefined) return null;
  const shown = year === undefined ? memories : (yearMemories ?? []);
  return (
    <section className={`${styles.phBrowse} ${styles.phMemories}`} aria-label="回忆">
      <header>
        {year === undefined ? (
          <>
            <h3>回忆</h3>
            <button type="button" className={styles.phMemoryYear} onClick={() => setYear(thisYear)}>
              回顾 {thisYear} 年
            </button>
          </>
        ) : (
          <>
            <h3>{year} 年的回忆</h3>
            <span className={styles.phMemoryYearNav}>
              <button type="button" aria-label="前一年" onClick={() => setYear(year - 1)}>
                <ChevronLeft />
              </button>
              <button type="button" aria-label="后一年" disabled={year >= thisYear} onClick={() => setYear(year + 1)}>
                <ChevronRight />
              </button>
              <button type="button" className={styles.phMemoryYear} onClick={() => setYear(undefined)}>
                回到今天
              </button>
            </span>
          </>
        )}
      </header>
      {year !== undefined && yearMemories?.length === 0 && <p className={styles.phMemoryYearEmpty}>这一年还没有回忆</p>}
      <div className={styles.phMemoryCards}>
        {year === undefined &&
          babyMemories.map((memory) => (
            <BabyMemoryCard
              key={memory.key}
              memory={memory}
              className={styles.phMemoryCard}
              textClassName={styles.phMemoryText}
              onOpen={() => onOpenBaby?.(memory)}
            />
          ))}
        {shown.map((memory) => (
          <button
            type="button"
            key={`${memory.libraryId}:${memory.key}`}
            className={styles.phMemoryCard}
            aria-label={`播放回忆 ${memory.title}`}
            onClick={() => onOpen(memory)}
          >
            <img src={thumbnailURL(memory.coverId)} alt="" loading="lazy" />
            <span className={styles.phMemoryText}>
              <strong>{memory.title}</strong>
              <small>
                {memory.why} · {memory.photos} 张
              </small>
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}

// MemoryShow plays a memory over the whole screen. Playing to the end
// records it as finished; the menu in the corner saves it as an album,
// likes it, hides it, asks for fewer of its kind or takes the photo shown out
// of every memory. Hiding and fewer leave the slideshow; those three can be
// undone from the toast that follows.
export function MemoryShow({
  memory,
  surface = "app",
  onClose,
  onChanged,
  toast,
}: {
  memory: PhotoMemory;
  // Where it was opened from: the companion plays only what it may show.
  surface?: MemorySurface;
  onClose: () => void;
  // The member's decision changed which memories show.
  onChanged: () => void;
  toast: (toast: Toast) => void;
}) {
  const [assets, setAssets] = useState<PhotoAsset[]>();
  // What the menu did while the slideshow plays shows over it; hiding and
  // fewer leave it, so theirs show in the window.
  const inside = useToasts();
  // The slideshow starts again at this photo after one is taken out.
  const [start, setStart] = useState({ id: "", round: 0 });
  const fail = useEffectEvent((caught: unknown) => {
    toast({ text: messageOf(caught), tone: "error" });
    onClose();
  });
  useEffect(() => {
    let live = true;
    getMemory(memory.libraryId, memory.key, surface).then(
      (detail) => {
        if (!live) return;
        setAssets(detail.assets);
        setStart({ id: detail.assets[0]?.id ?? "", round: 0 });
        void record(memory, "open").catch(() => undefined);
      },
      (caught) => {
        if (live) fail(caught);
      },
    );
    return () => {
      live = false;
    };
  }, [memory, surface]);

  const undoable = (show: (toast: Toast) => void, text: string, preferenceId: string | undefined, undone: () => void) =>
    show({
      text,
      action: preferenceId
        ? {
            label: "撤销",
            run: () =>
              void deleteMemoryPreference(preferenceId).then(undone, (caught) =>
                show({ text: messageOf(caught), tone: "error" }),
              ),
          }
        : undefined,
    });

  const act = async (kind: "favorite" | "hide" | "less" | "album" | "remove" | "reminders", shown: PhotoAsset) => {
    try {
      switch (kind) {
        case "reminders":
          await setMemoryReminders(false);
          inside.toast({
            text: "以后不再在桌面提醒回忆，可以在本地 AI 设置里重新打开",
            action: {
              label: "撤销",
              run: () =>
                void setMemoryReminders(true).catch((caught) =>
                  inside.toast({ text: messageOf(caught), tone: "error" }),
                ),
            },
          });
          return;
        case "favorite":
          await record(memory, "favorite");
          inside.toast({ text: "已记下你喜欢这个回忆" });
          return;
        case "album": {
          const album = await saveMemoryAsAlbum(memory.libraryId, memory.key);
          inside.toast({ text: `已存成相册“${album.name}”` });
          return;
        }
        case "hide":
        case "less": {
          const preference = await record(memory, kind);
          onClose();
          onChanged();
          undoable(toast, kind === "hide" ? "这个回忆不会再出现" : "这一类回忆会少推一些", preference?.id, onChanged);
          return;
        }
        case "remove": {
          const preference = await record(memory, "remove", shown.id);
          const list = assets ?? [];
          const at = list.findIndex((asset) => asset.id === shown.id);
          const rest = list.filter((asset) => asset.id !== shown.id);
          onChanged();
          if (!rest.length) {
            undoable(toast, "这张照片不会再出现在你的回忆里", preference?.id, onChanged);
            onClose();
            return;
          }
          undoable(inside.toast, "这张照片不会再出现在你的回忆里", preference?.id, onChanged);
          setAssets(rest);
          setStart((value) => ({ id: rest[Math.min(Math.max(at, 0), rest.length - 1)].id, round: value.round + 1 }));
          return;
        }
      }
    } catch (caught) {
      inside.toast({ text: messageOf(caught), tone: "error" });
    }
  };

  if (!assets?.length) return null;
  return (
    <Slideshow
      key={start.round}
      assets={assets}
      startId={start.id}
      more={false}
      title={memory.title}
      onReveal={() => undefined}
      onExit={onClose}
      onEnd={() => void record(memory, "finish").catch(() => undefined)}
      overlay={inside.element}
      menu={(shown, container, hold) => (
        <Menu
          label="回忆的更多操作"
          trigger={<Ellipsis />}
          align="end"
          className={styles.phMemoryMenu}
          container={container}
          onOpenChange={hold}
        >
          <MenuItem className={styles.phMemoryMenuItem} onSelect={() => void act("album", shown)}>
            <FolderPlus />
            存成相册
          </MenuItem>
          <MenuItem className={styles.phMemoryMenuItem} onSelect={() => void act("favorite", shown)}>
            <Heart />
            喜欢这个回忆
          </MenuItem>
          <MenuItem className={styles.phMemoryMenuItem} onSelect={() => void act("remove", shown)}>
            <ImageMinus />
            把这张从回忆里去掉
          </MenuItem>
          <MenuItem className={styles.phMemoryMenuItem} onSelect={() => void act("less", shown)}>
            <ThumbsDown />
            少推这一类
          </MenuItem>
          <MenuItem className={styles.phMemoryMenuItem} onSelect={() => void act("hide", shown)}>
            <EyeOff />
            隐藏这个回忆
          </MenuItem>
          <MenuItem className={styles.phMemoryMenuItem} onSelect={() => void act("reminders", shown)}>
            <BellOff />
            不要回忆提醒
          </MenuItem>
        </Menu>
      )}
    />
  );
}
