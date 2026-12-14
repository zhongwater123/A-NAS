import { useEffect, useEffectEvent, useState } from "react";

import { getPhoto, type PhotoAsset, thumbnailURL } from "../photos/api";
import { messageOf } from "../photos/model";
import { Slideshow } from "../photos/Slideshow";
import { type FamilyMemory, listMemories } from "./api";
import styles from "./family.module.css";

// A baby's memory (docs/architecture/photo-memories.md#宝宝月龄r7): the
// channel's photos of a span of the baby's life, such as the first month, the
// first hundred days or a year, that the photo service picked. The channel
// shows each baby's latest for seven days and AI 聚合 shows it on its day,
// both only to the family.

// useFamilyMemories lists them for a member of the family. Anyone else, and a
// family center or photo service that does not answer, gets none: a memory
// is a gift, and its absence needs no explaining.
export function useFamilyMemories(member: boolean, refreshKey = 0): FamilyMemory[] {
  const [memories, setMemories] = useState<FamilyMemory[]>([]);
  useEffect(() => {
    if (!member) return;
    const controller = new AbortController();
    listMemories(controller.signal).then(setMemories, () => {
      if (!controller.signal.aborted) setMemories([]);
    });
    return () => controller.abort();
  }, [member, refreshKey]);
  return member ? memories : [];
}

// BabyMemoryCard is a memory's cover, its title and why it is the baby's.
// AI 聚合 draws it as its own memory cards, with its classes.
export function BabyMemoryCard({
  memory,
  className = styles.fcMemory,
  textClassName,
  onOpen,
}: {
  memory: FamilyMemory;
  className?: string;
  textClassName?: string;
  onOpen: () => void;
}) {
  return (
    <button type="button" className={className} aria-label={`播放回忆 ${memory.title}`} onClick={onOpen}>
      <img src={thumbnailURL(memory.coverId)} alt="" loading="lazy" />
      <span className={textClassName}>
        <strong>{memory.title}</strong>
        <small>
          {memory.why} · {memory.photos.length} 张
        </small>
      </span>
    </button>
  );
}

// BabyMemoryShow plays a baby's memory over the whole screen, in the order
// the photos were taken. A photo deleted since it was picked is left out.
export function BabyMemoryShow({
  memory,
  onClose,
  onError,
}: {
  memory: FamilyMemory;
  onClose: () => void;
  onError: (message: string) => void;
}) {
  const [assets, setAssets] = useState<PhotoAsset[]>();
  const fail = useEffectEvent((caught: unknown) => {
    onError(messageOf(caught));
    onClose();
  });
  useEffect(() => {
    let live = true;
    Promise.allSettled(memory.photos.map((assetId) => getPhoto(assetId))).then((results) => {
      if (!live) return;
      const found = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
      if (found.length) setAssets(found);
      else fail(results.find((result) => result.status === "rejected")?.reason);
    });
    return () => {
      live = false;
    };
  }, [memory]);
  if (!assets?.length) return null;
  return (
    <Slideshow
      assets={assets}
      startId={assets[0].id}
      more={false}
      title={memory.title}
      onReveal={() => undefined}
      onExit={onClose}
    />
  );
}
