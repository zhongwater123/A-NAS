import type { Space } from "../api.generated";

// spaceLabel is the one place the desktop names a space by its kind; renaming
// either space happens here. A space that has not loaded yet reads as the
// personal one.
export const spaceLabel = (space?: Pick<Space, "kind">): string => (space?.kind === "shared" ? "共享空间" : "个人空间");
