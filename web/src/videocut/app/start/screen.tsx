// The start page's ViewModel (docs/specs/videocut-web-layers.md, step 6):
// one object of the page's state and commands, made once by <StartScreen>
// and read by any component of the page with useStartScreen().
import { createContext, type ReactNode, useContext } from "react";

import { useRemoveWork } from "../shell/works";
import { useWorksList } from "./works";

function useViewModel() {
  const list = useWorksList();
  const removeWork = useRemoveWork();
  return {
    /** The member's works, as the page lists them, and reading them again. */
    list,
    /** Deleting a work (M1-2). */
    removeWork,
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
