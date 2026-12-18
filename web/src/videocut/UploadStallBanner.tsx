// UploadStallBanner says why the project's upload does not move, while it
// does not (app/'s useUploadStall), on whichever page the project shows, in
// the banner (PRD A.2). Not an announcement: it stays while the upload is
// stalled and goes when it moves, or when another project is opened.
import { useEffect } from "react";

import { useUploadStall } from "./app/features";
import { useBanner } from "./ui/Banner";
import { uploadFailureText } from "./ui/errors";
import { messages } from "./ui/messages";

export function UploadStallBanner({ workId }: { workId: string }) {
  const banner = useBanner();
  const stall = useUploadStall(workId);
  const text =
    stall === undefined
      ? undefined
      : "held" in stall
        ? messages.uploadHeld[stall.held]
        : messages.uploadRetrying(uploadFailureText(stall.failure));
  useEffect(() => {
    if (text) banner.show({ key: "stall", text });
    else banner.hide("stall");
  }, [banner, text]);
  useEffect(() => () => banner.hide("stall"), [banner, workId]);
  return null;
}
