// VenusProviders is what a 剪辑中心 window gives its pages to tell the
// member things: toasts, the banner, and the channel the ViewModel's
// announcements come by, said by the Announcer (app/shell/announce.ts). The window
// (VideoCutPanel.tsx) and the component tests use the same.
import { type ReactNode, useState } from "react";

import { Announcer } from "./Announcer";
import { AnnouncementProvider, createAnnouncements } from "./app/shell";
import { BannerProvider } from "./ui/Banner";
import { ToastProvider } from "./ui/Toast";

export function VenusProviders({ children }: { children: ReactNode }) {
  const [channel] = useState(createAnnouncements);
  return (
    <ToastProvider>
      <BannerProvider>
        <AnnouncementProvider value={channel}>
          <Announcer />
          {children}
        </AnnouncementProvider>
      </BannerProvider>
    </ToastProvider>
  );
}
