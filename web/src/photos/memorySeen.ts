// Which of today's memories this device has told the member of, by the
// desktop's reminder or by the companion (docs/architecture/photo-memories.md#出口):
// each is told once on a device per memory and day, whichever tells it first.
import type { PhotoMemory } from "./api";

const SEEN = "memory-reminders-seen";

/**
 * Sent on window when this page tells a memory, so a reminder already on the
 * desktop closes; another tab of the device hears it as a storage event.
 */
export const MEMORY_TOLD = "anas:memory-told";

const key = (memory: PhotoMemory) => `${memory.libraryId}\u001f${memory.key}\u001f${memory.day}`;

function seen(): string[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(SEEN) ?? "[]");
    return Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export const memoryKey = key;

export const memoryTold = (memory: PhotoMemory) => seen().includes(key(memory));

export function rememberMemoryTold(memory: PhotoMemory) {
  try {
    localStorage.setItem(SEEN, JSON.stringify([...seen(), key(memory)].slice(-30)));
  } catch {
    // Without storage the memory may be told again on the next visit, the same day only.
  }
  window.dispatchEvent(new CustomEvent(MEMORY_TOLD, { detail: key(memory) }));
}

/** Calls toldElsewhere whenever this page or another tab of the device tells a memory. */
export function onMemoryTold(toldElsewhere: () => void): () => void {
  const fromStorage = (event: StorageEvent) => {
    if (event.key === SEEN) toldElsewhere();
  };
  window.addEventListener(MEMORY_TOLD, toldElsewhere);
  window.addEventListener("storage", fromStorage);
  return () => {
    window.removeEventListener(MEMORY_TOLD, toldElsewhere);
    window.removeEventListener("storage", fromStorage);
  };
}
