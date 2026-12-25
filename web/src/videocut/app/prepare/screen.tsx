// The prepare page's ViewModel (docs/specs/videocut-web-layers.md, step 6):
// one object of the page's state and commands, made once by
// <PrepareScreen> and read by any component of the page with
// usePrepareScreen(). The files as they are read and the upload's progress
// change many times a second: they are useProjectFiles and useUpload, which
// the component that shows them subscribes to itself.
import { createContext, type ReactNode, useContext } from "react";

import type { Project } from "../../api/client";
import { useGenerate } from "../shell/making";
import { missingSelectedNow, useImporting, useMissingSelected, useSelection } from "./files";
import { lastSongOf, rememberSong, useSettings } from "./settings";

function useViewModel(work: Project) {
  const selection = useSelection(work.id);
  const settings = useSettings(work.id);
  const generate = useGenerate(work.id);
  const { importing, paused } = useImporting(work);
  const missingSelected = useMissingSelected(work);
  return {
    work,
    /** 勾选 and 星标, saved as they change. */
    selection,
    /** The song, aspect, length and style, saved as they change, and the last song of the catalog the project had ready. */
    settings: { ...settings, lastSongOf, rememberSong },
    /** 开始生成. */
    generate,
    /** Whether files are still to be read, and whether the member paused the reading. */
    importing,
    paused,
    /** How many of the files the project would upload this tab has not got; missingSelectedNow counts for a project just saved. */
    missingSelected,
    missingSelectedNow,
  };
}

export type PrepareViewModel = ReturnType<typeof useViewModel>;

const Screen = createContext<PrepareViewModel | null>(null);

/** The prepare page's ViewModel, mounted once by the page. */
export function PrepareScreen({ work, children }: { work: Project; children: ReactNode }) {
  return <Screen value={useViewModel(work)}>{children}</Screen>;
}

/** The prepare page's state and commands, for any component of the page. */
export function usePrepareScreen(): PrepareViewModel {
  const model = useContext(Screen);
  if (!model) throw new Error("usePrepareScreen needs <PrepareScreen>");
  return model;
}
