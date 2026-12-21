// The desktop's notices of 剪辑中心 (docs/specs/videocut-center.md, 桌面提示):
// the read, asked once a minute while the page is visible (app/shell/notices.ts).
import { queryOptions } from "@tanstack/react-query";

import { listNotices } from "../api/client";

export const POLL_MS = 60_000;
export const noticesKey = ["videocut", "notices"] as const;

export const noticesQuery = () => queryOptions({ queryKey: noticesKey, queryFn: ({ signal }) => listNotices(signal) });
