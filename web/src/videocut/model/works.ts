// Projects in the window's TanStack Query cache (#271): the keys every read
// and write of a project's data is kept under. app/ reads and writes the
// cache by these; the View never does.

export const keys = {
  all: ["videocut"] as const,
  works: ["videocut", "works"] as const,
  work: (id: string) => ["videocut", "work", id] as const,
  timeline: (id: string) => ["videocut", "work", id, "timeline"] as const,
  song: (id: string) => ["videocut", "work", id, "song"] as const,
  allCandidates: (id: string) => ["videocut", "work", id, "candidates"] as const,
  candidates: (id: string, slot: number) => ["videocut", "work", id, "candidates", slot] as const,
  imported: (id: string) => ["videocut", "work", id, "imported"] as const,
  catalog: ["videocut", "catalog"] as const,
};
