// The start page's ViewModel (docs/specs/videocut-web-layers.md, step 6):
// one object of the page's state and commands, made once by <StartScreen>
// and read by any component of the page with useStartScreen().
import { createContext, type ReactNode, useContext } from "react";

import { useFeedback } from "../shell/feedback";
import { useRemoveWork } from "../shell/works";
import { leavePanel, useLocalImport } from "./localImport";

function useViewModel() {
  const importing = useLocalImport();
  const removeWork = useRemoveWork();
  const feedback = useFeedback();
  return {
    /** The import panel's files, 导入, 继续选择, 下一步, 重试 and ×; and the panel let go once generated. */
    importing: { ...importing, leavePanel },
    /** Deleting a work (M1-2). */
    removeWork,
    /** The desktop's 问题反馈, with the work filled in. */
    feedback,
  };
}

export type StartViewModel = ReturnType<typeof useViewModel>;

const Screen = createContext<StartViewModel | null>(null);

/** The start page's ViewModel, mounted once by the page. */
export function StartScreen({ children }: { children: ReactNode }) {
  return <Screen value={useViewModel()}>{children}</Screen>;
}

/** The start page's state and commands, for any component of the page. */
export function useStartScreen(): StartViewModel {
  const model = useContext(Screen);
  if (!model) throw new Error("useStartScreen needs <StartScreen>");
  return model;
}
