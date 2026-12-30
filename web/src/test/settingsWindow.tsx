// The settings window as the desktop shows it (Desktop.tsx): the desktop holds
// the section, the host state, the wallpaper and any storage plan, which
// outlive the window, and App takes an account its owner changed into the
// session.
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { expect } from "vitest";

import { setSession } from "../api/client";
import type { Session } from "../api.generated";
import { useHostState } from "../desktop/useHostState";
import { useWallpaperOwner, WallpaperContext } from "../desktop/wallpaper";
import { SettingsPanel, type SettingsSection } from "../settings/SettingsPanel";
import { useStoragePlanSlot } from "../settings/storagePlanSlot";
import { session } from "./fixtures";
import { personalizationHandlers, type SettingsOptions, settingsHandlers } from "./handlers/settings";
import { server } from "./server";

interface Shown {
  signedIn?: Session;
  open?: boolean;
  intent?: { anchor: string };
  onIntentHandled?: (handled: { anchor: string }) => void;
  onLogout?: () => void;
}

function SettingsWindow({
  start,
  signedIn,
  open = true,
  onLogout = () => undefined,
  ...asked
}: Shown & { start: SettingsSection; signedIn: Session }) {
  const [changed, setChanged] = useState<Session["user"]>();
  const [section, setSection] = useState(start);
  const host = useHostState(true);
  const storagePlan = useStoragePlanSlot();
  const wallpaper = useWallpaperOwner(signedIn.user.id, signedIn.csrfToken);
  if (!open) return null;
  return (
    <WallpaperContext value={wallpaper}>
      <SettingsPanel
        session={changed ? { ...signedIn, user: changed } : signedIn}
        host={host}
        section={section}
        onSectionChange={setSection}
        storagePlan={storagePlan}
        onUserChange={setChanged}
        onLogout={onLogout}
        {...asked}
      />
    </WallpaperContext>
  );
}

// openSettings opens the window on a section. show changes what the desktop
// gives it; without open the desktop goes on with the window closed.
export function openSettings(start: SettingsSection = "overview", signedIn = session()) {
  const settings = (shown: Shown) => <SettingsWindow start={start} signedIn={signedIn} {...shown} />;
  setSession(signedIn);
  const view = render(settings({}));
  return { show: (shown: Shown) => view.rerender(settings(shown)) };
}

// serveSettings answers what the window reads whatever section it shows, and
// the storage section; it returns what was sent to storage.
export function serveSettings(options: SettingsOptions = {}) {
  const settings = settingsHandlers(options);
  server.use(...settings.handlers, ...personalizationHandlers().handlers);
  return settings.sent;
}

export const sections = () => within(screen.getByRole("navigation", { name: "设置分区" }));
export const currentSection = () => sections().getByRole("button", { current: "page" });

// press waits for a button that can be pressed, and presses it.
export async function press(name: string | RegExp, role = "button") {
  const button = await screen.findByRole(role, { name });
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.click(button);
}
export const openSection = (name: string) => userEvent.click(sections().getByRole("button", { name }));
