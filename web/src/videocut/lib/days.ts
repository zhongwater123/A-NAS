// The day a clip belongs to as the pages show it (docs/specs/venus-start-prepare.md,
// 作品): the date of its takenAt, which the browser wrote in the offset where
// it was shot (lib/localRead.ts), so it is that place's day. The server
// names projects by the same rule (domain.VenusName).

/** The day a file was shot, as 2026-11-02; undefined without a time. */
export const dayOf = (takenAt: string | undefined) =>
  takenAt && /^\d{4}-\d\d-\d\d/.test(takenAt) ? takenAt.slice(0, 10) : undefined;
