// The start page's list of works: the member's own, last edited first.
import { useEffect } from "react";

import { keepDraft, uploadDraftVisible } from "../../model/uploadDraft";
import { useWorks } from "../shell/works";

/**
 * The works listed (docs/specs/venus-v2-import.md): without the sample, and
 * without a draft whose uploading tab was closed (model/uploadDraft.ts). A
 * draft this tab has read here is an ordinary one from then on. readAt is when
 * the list was last read, the now its relative times are written from: it
 * moves on even when a read brought the same works.
 */
export function useWorksList() {
  const { data, dataUpdatedAt, isError, isFetching, refetch } = useWorks();
  useEffect(() => {
    for (const work of data ?? []) {
      if (work.state === "upload_interrupted" || work.state === "uploading") keepDraft(work);
    }
  }, [data]);
  return {
    works: data
      ?.filter((work) => !work.sample && uploadDraftVisible(work))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
    readAt: dataUpdatedAt,
    failed: isError,
    reading: isFetching,
    readAgain: () => void refetch(),
  };
}
