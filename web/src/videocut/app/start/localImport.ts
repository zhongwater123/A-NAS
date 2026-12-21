// The start page's import panel (M2): the files dropped on it, read in this
// tab (model/localImport.ts, 桌面级), and the project they make.
import { useQueryClient } from "@tanstack/react-query";

import type { Project } from "../../api/client";
import { localImport } from "../../model/localImport";
import { keys } from "../../model/works";
import { failureOf, useAnnounce } from "../shell/announce";
import { useAfterSkip, useLocalFiles } from "../shell/localFiles";
import { useSetWork } from "../shell/works";

/**
 * The files dropped on the start page (M2), read in the browser 4 at a time
 * (localImport.ts, 桌面级): files are the list's, add takes more (导入,
 * 继续选择) and says what it left, create is 下一步. Once the project is
 * made, the list's files are its own, and 继续选择 adds to it.
 */
export function useLocalImport() {
  const { creating, entries, panel, panelVersion } = useLocalFiles();
  const announce = useAnnounce();
  const setWork = useSetWork();
  const client = useQueryClient();
  const afterSkip = useAfterSkip();
  const listed = entries.filter((entry) => entry.projectId === panel);
  // A picker, directory scan or 下一步 can finish after its list was closed.
  const isCurrent = () => localImport.getSnapshot().panelVersion === panelVersion;
  return {
    entries: listed,
    project: panel,
    add: async (more: File[]) => {
      if (!isCurrent()) return;
      // 下一步 may have bound this list to a project during the scan.
      const projectId = localImport.getSnapshot().panel;
      // The project's count as last read: another tab may have added to it.
      return localImport.addToPanel(
        more,
        projectId ? client.getQueryData<Project>(keys.work(projectId))?.fileCount : undefined,
      );
    },
    create: () => localImport.create().then((work) => (setWork(work), work)),
    creating,
    isCurrent,
    isActive: (workId: string) => isCurrent() && localImport.getSnapshot().panel === workId,
    retry: (key: string) => localImport.retry(key, panel),
    // ×: off the list before 下一步, out of the project's list after (by
    // its fileId; without one there is nothing to take out yet). A refusal
    // is said here, never thrown at the page: once the project is generated
    // nothing comes off it, and it is read again so the panel lets it go.
    // Skipping the last file deleted the project (useAfterSkip).
    remove: async (key: string, fileId?: string) => {
      if (!panel) return localImport.forget(key);
      if (!fileId) return;
      try {
        afterSkip(panel, await localImport.skip(panel, fileId, key));
      } catch (error) {
        // The project is generated: its list takes nothing more.
        const pastImport = failureOf(error).code === "project_state";
        if (isCurrent()) announce({ kind: "removeFailed", tooLate: pastImport });
        if (!pastImport) return;
        await client.invalidateQueries({ queryKey: keys.work(panel) });
      }
    },
  };
}

/** Generated, a project is no longer the start page's list: the panel is empty again. */
export const leavePanel = (workId: string) => localImport.leavePanel(workId);
