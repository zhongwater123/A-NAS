// The memories' reminder on the desktop (docs/architecture/photo-memories.md#出口):
// once in a while a member is reminded of one of today's memories, and
// clicking it plays the memory in 相册. The photo service decides whom, when
// and which (between 09:00 and 21:00, at most twice a week and three days
// apart, never of a person, not for a member who turned it off); the
// desktop only asks and shows it, once on this device per memory and day.
import { Images } from "lucide-react";
import { useEffect, useState } from "react";

import { DeskNotice } from "../ui/DeskNotice";
import { getMemoryReminder, type PhotoMemory } from "./api";
import styles from "./memoryNotice.module.css";

const POLL_MS = 10 * 60_000;
const SEEN = "memory-reminders-seen";

const key = (memory: PhotoMemory) => `${memory.libraryId}\u001f${memory.key}\u001f${memory.day}`;

function seen(): string[] {
  try {
    return JSON.parse(localStorage.getItem(SEEN) ?? "[]") as string[];
  } catch {
    return [];
  }
}

function remember(memory: PhotoMemory) {
  try {
    localStorage.setItem(SEEN, JSON.stringify([...seen(), key(memory)].slice(-30)));
  } catch {
    // Without storage the reminder may show again on the next visit, the same day only.
  }
}

export function MemoryNotice({ onOpen }: { onOpen: (memory: PhotoMemory) => void }) {
  const [memory, setMemory] = useState<PhotoMemory>();

  // Asked every ten minutes while the page is visible, and when it becomes
  // visible again; only the latest answer counts.
  useEffect(() => {
    let latest: AbortController | undefined;
    const load = () => {
      if (document.visibilityState !== "visible") return;
      latest?.abort();
      const asking = new AbortController();
      latest = asking;
      getMemoryReminder(asking.signal).then(
        (found) => {
          if (asking !== latest) return;
          setMemory(found && !seen().includes(key(found)) ? found : undefined);
        },
        () => undefined,
      );
    };
    load();
    const timer = window.setInterval(load, POLL_MS);
    document.addEventListener("visibilitychange", load);
    return () => {
      latest?.abort();
      latest = undefined;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", load);
    };
  }, []);

  if (!memory) return null;
  const dismiss = () => {
    remember(memory);
    setMemory(undefined);
  };
  return (
    <DeskNotice
      className={styles.phMemoryNotice}
      label="回忆提醒"
      source="相册 · 回忆"
      icon={<Images />}
      lines={[{ key: key(memory), text: memory.title, note: `${memory.photos} 张` }, memory.why]}
      onOpen={() => onOpen(memory)}
      onDismiss={dismiss}
    />
  );
}
