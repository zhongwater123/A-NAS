// The reads the desktop shell makes on its own: sign-in, the status bar, the
// rail, the icons, notifications and what the signed-in desktop loads around
// the windows. Tests that render <App /> serve these and add what they open.
import { HttpResponse } from "msw";

import type {
  AppShortcut,
  AssistantStatus,
  HostStateResponse,
  MetricsResponse,
  Notification,
  Profile,
  ScoringMe,
  Session,
  SetupStatus,
  Wallpaper,
  WebSearchStatus,
} from "../../api.generated";
import { healthyState, metricsState, session as sessionFixture } from "../fixtures";
import { http, server } from "../server";
import { webSearchStatus } from "./websearch";

export const session = sessionFixture();

export interface ShellOptions {
  setup?: Partial<SetupStatus>;
  session?: Session;
  hostState?: HostStateResponse;
  metrics?: MetricsResponse;
  notifications?: Notification[];
  shortcuts?: AppShortcut[];
  profiles?: Profile[];
  wallpaper?: Wallpaper;
  assistant?: AssistantStatus;
  // Web search is off unless a test turns it on, so its icon is in no other test's way.
  webSearch?: WebSearchStatus;
  // Photo scoring is installed only when a test says what the account may do.
  scoring?: Pick<ScoringMe, "admin" | "rater">;
  // 剪辑中心 is off, as on a device without ANAS_MONTAGE_ENABLED, unless a test turns it on.
  montage?: boolean;
  // 共享工作区 is hidden, as for a member no administrator added, unless a test says otherwise.
  workspace?: { admin: boolean };
}

export function shellHandlers(options: ShellOptions = {}) {
  return [
    http.get("/api/v1/setup/status", ({ response }) =>
      response(200).json({ setupRequired: false, setupAllowed: true, ...options.setup }),
    ),
    http.get("/api/v1/session", ({ response }) => response(200).json(options.session ?? session)),
    http.get("/api/v1/host-state", ({ response }) => response(200).json(options.hostState ?? healthyState)),
    http.get("/api/v1/metrics", ({ response }) => response(200).json(options.metrics ?? metricsState)),
    http.get("/api/v1/notifications", ({ response }) => response(200).json({ items: options.notifications ?? [] })),
    http.get("/api/v1/app-shortcuts", ({ response }) => response(200).json({ items: options.shortcuts ?? [] })),
    http.get("/api/v1/profiles", ({ response }) => response(200).json({ items: options.profiles ?? [] })),
    http.get("/api/v1/wallpaper", ({ response }) => response(200).json(options.wallpaper ?? { style: "fill" })),
    http.get("/api/v1/assistant/status", ({ response }) =>
      response(200).json(options.assistant ?? { available: false }),
    ),
    http.get("/api/v1/web-search", ({ response }) => response(200).json(options.webSearch ?? webSearchStatus(false))),
    // Removable modules: none installed unless a test installs photo scoring.
    http.get("/api/v1/modules", ({ response }) =>
      response(200).json({ items: options.scoring ? [{ id: "scoring" }] : [] }),
    ),
    http.get("/api/v1/modules/scoring/me", ({ response }) =>
      response(200).json(options.scoring ?? { admin: false, rater: false }),
    ),
    http.get("/api/v1/montage", ({ response }) =>
      options.montage
        ? response(204).empty()
        : response(404).json({ error: { code: "not_found", message: "resource not found" } }),
    ),
    http.get("/api/v1/montage/projects", ({ response }) => response(200).json({ items: [] })),
    http.get("/api/v1/workspace", ({ response }) =>
      options.workspace
        ? response(200).json(options.workspace)
        : response(404).json({ error: { code: "not_found", message: "resource not found" } }),
    ),
    // The device keeps no film of its own for 剪辑中心's home page.
    http.get("/api/v1/montage/hero", ({ response }) =>
      response(404).json({ error: { code: "not_found", message: "resource not found" } }),
    ),
    http.get("/api/v1/montage/notices", ({ response }) => response(200).json({ items: [] })),
    // No memory to remind the member of today, nor for the companion to tell.
    http.get("/api/v1/photos/memories/reminder", ({ response }) => response(200).json({ memory: null })),
    http.get("/api/v1/photos/memories", ({ response }) => response(200).json({ items: [] })),
    // The share list and notices, the rail's count of new shares, the transfer
    // indicator and 问题反馈.
    http.get("/api/v1/shares", ({ response }) => response(200).json({ items: [] })),
    http.get("/api/v1/shares/notifications", ({ response }) => response(200).json({ items: [] })),
    http.get("/api/v1/shares/unread", ({ response }) => response(200).json({ received: 0, sent: 0 })),
    http.get("/api/v1/transfers", ({ response }) => response(200).json({ items: [] })),
    http.get("/api/v1/feedback", ({ response }) => response(200).json({ items: [] })),
    // 家庭中心's hints after signing in.
    http.get("/api/v1/family/hints", ({ response }) => response(200).json({ items: [] })),
    // 待办's reminders after signing in.
    http.get("/api/v1/todos/reminders", ({ response }) => response(200).json({ items: [] })),
    // The companion's animations, served beside the API (internal/webui): none installed.
    http.untyped.get(`/companion/animations`, () => HttpResponse.json({ pool: "", animations: {} })),
  ];
}

// serveDesktop serves the shell's reads; a test's own server.use comes after
// and wins.
export function serveDesktop(options: ShellOptions = {}) {
  server.use(...shellHandlers(options));
}
