// The companion on the desktop: 大肥鱼, dsh-pet's pet card (petCard.tsx, dsh-pet/README.md).
// This part only asks the Product Service which animations are installed, after the
// desktop has drawn; the card's code and animations load only when some are, so a NAS
// without them shows nothing and pays nothing. A list it could not read is asked for
// again, at longer and longer intervals: only an empty one means there is no companion.

import { Suspense, useEffect, useState } from "react";

import type { AssistantTaskNotice } from "../desktop/api";
import type { PhotoMemory } from "../photos/api";
import { lazyCode } from "../ui/lazyCode";
import { useGlassUnderCompanion } from "./glassUnder";
import type { DeviceTrouble } from "./health";
import { useCompanionMode } from "./quiet";

const CompanionCard = lazyCode(() => import("./petCard").then((module) => module.CompanionCard));

export type InstalledAnimations = Record<string, Partial<Record<"webm" | "mov", string>>>;

/** GET /companion/animations: the installed animations, and the pool they are from when the service says. */
export interface CompanionManifest {
  animations: InstalledAnimations;
  pool?: string;
}

/** After a list that could not be read, the next try is this long after, doubled every time up to the cap. */
const RETRY_MS = 2_000;
const RETRY_MAX_MS = 5 * 60_000;

/**
 * Reads GET /companion/animations. Rejects when the list could not be read (the fetch failed, an HTTP error,
 * a body that is not JSON), which is not the same as none installed.
 */
export async function loadInstalledAnimations(): Promise<CompanionManifest> {
  const response = await fetch("/companion/animations", { cache: "no-store" });
  if (!response.ok) throw new Error(`companion animations: HTTP ${response.status}`);
  const manifest = (await response.json()) as { animations?: unknown; pool?: unknown };
  return {
    animations:
      manifest.animations && typeof manifest.animations === "object"
        ? (manifest.animations as InstalledAnimations)
        : {},
    ...(typeof manifest.pool === "string" && manifest.pool ? { pool: manifest.pool } : {}),
  };
}

/**
 * What a click on the companion opens: the VNAS window, or a run of a scheduled task in it, or Settings'
 * overview where the device's health is, or one of today's memories in 相册 (petCard.tsx).
 */
export interface CompanionOpeners {
  /** Opens the VNAS window: at a conversation's cards that wait for the member, when one is given. */
  onOpenVnas?: (atCards?: { conversation: string }) => void;
  onOpenTaskRun?: (run: AssistantTaskNotice) => void;
  onOpenHealth?: () => void;
  /** Plays a memory in 相册 as the companion lists it (memory.ts). Left out, the companion tells none. */
  onOpenMemory?: (memory: PhotoMemory) => void;
  /**
   * Opens VNAS to talk to it: its window, small, beside the companion (whose box on the page is given), at
   * the latest conversation; a VNAS window already in view only comes to the front. Left out while VNAS is
   * not ready on this device for this account: a click then only plays the click response.
   */
  onOpenChat?: (beside: DOMRect | null) => void;
}

/**
 * trouble is the device's critical trouble (health.ts), for the dot at its feet; undefined while the device is
 * not in such trouble.
 */
export function Companion({ trouble, ...openers }: { trouble?: DeviceTrouble } & CompanionOpeners = {}) {
  // Hidden on this device: not even its animations are listed.
  const hidden = useCompanionMode() === "hidden";
  const [manifest, setManifest] = useState<CompanionManifest>();
  useEffect(() => {
    if (hidden) return;
    let current = true;
    let retry: number | undefined;
    let wait = RETRY_MS;
    const load = () =>
      void loadInstalledAnimations().then(
        (loaded) => {
          if (current && Object.keys(loaded.animations).length > 0) setManifest(loaded);
        },
        () => {
          if (!current) return;
          retry = window.setTimeout(load, wait);
          wait = Math.min(wait * 2, RETRY_MAX_MS);
        },
      );
    // After the desktop's first screen: the companion is never what the member waits for.
    const idle = window.requestIdleCallback?.(load, { timeout: 3000 });
    const timer = idle === undefined ? window.setTimeout(load, 1000) : undefined;
    return () => {
      current = false;
      if (idle !== undefined) window.cancelIdleCallback(idle);
      if (timer !== undefined) window.clearTimeout(timer);
      window.clearTimeout(retry);
    };
  }, [hidden]);
  useGlassUnderCompanion(!hidden && manifest !== undefined);
  if (hidden || !manifest) return null;
  return (
    <Suspense fallback={null}>
      <CompanionCard installed={manifest.animations} pool={manifest.pool} trouble={trouble} {...openers} />
    </Suspense>
  );
}
