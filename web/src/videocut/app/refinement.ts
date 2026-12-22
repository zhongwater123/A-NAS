import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useTransfers } from "../../transfers/store";
import { ask, type Project } from "../api/client";
import { useCut } from "./cutStore";
import { ASSISTANT_TIMEOUT } from "./features";
import { keyOf, projectFileKey } from "./localImport";
import { keys } from "./works";

export function useSearch(workId: string, slot: number, text: string, assetId: string) {
  const opening = useCut((s) => s.opening);
  return useQuery({
    queryKey: [...keys.work(workId), "search", opening, slot, text, assetId],
    enabled: !!text,
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const reply = await ask(
        workId,
        text,
        slot,
        opening,
        AbortSignal.any([signal, AbortSignal.timeout(ASSISTANT_TIMEOUT)]),
        true,
      );
      if (reply.kind !== "results" && reply.kind !== "none_found") throw new Error(reply.kind);
      return reply.group?.items ?? [];
    },
  });
}

export function useUploadEstimate(work: Project) {
  const { uploads } = useTransfers();
  // Ignore earlier attempts, other transfers, and anything already counted by the service.
  const active = new Map(
    uploads
      .filter((u) => u.target.destination?.resumeKey === work.id && u.phase !== "canceled")
      .map((u) => [keyOf(u.file, u.file.lastModified), u]),
  );
  let total = 0,
    done = 0,
    speed = 0;
  for (const file of work.files) {
    if (!file.selected || file.readFailed || file.nasAssetId) continue;
    total += file.size;
    if (file.upload === "done") {
      done += file.size;
      continue;
    }
    const task = active.get(projectFileKey(file));
    if (!task) continue;
    done += Math.min(file.size, task.transferred);
    if (task.phase === "running") speed += task.speed;
  }
  return {
    percent: total ? Math.floor((done * 100) / total) : undefined,
    seconds: speed > 0 && total > done ? (total - done) / speed : undefined,
  };
}

export function useIncreasing(value: number | undefined) {
  const [max, setMax] = useState(value);
  if (value !== undefined && (max === undefined || value > max)) setMax(value);
  return max;
}
