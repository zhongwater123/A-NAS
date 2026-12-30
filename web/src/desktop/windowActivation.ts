import { createContext, use } from "react";

// The desktop owns activation. A panel hosted on its own has no siblings.
export const WindowActiveContext = createContext(true);
export const useWindowActive = () => use(WindowActiveContext);
