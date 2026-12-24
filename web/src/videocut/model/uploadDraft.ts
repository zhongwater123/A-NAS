import { requestKey } from "../../api/requestKey";
import type { ProjectSummary } from "../api/client";

// Normal pagehide fires on refresh as well as tab close. Give the tab a
// receipt that survives refresh, and leave just its opaque marker locally.
// On this browser a new session hides the draft. Never touch a NAS project,
// leave a filename here, or hide a project that has advanced in the meantime.
function key(work: ProjectSummary) {
  return `venus:departed-upload:${work.id}`;
}

export function markDeparture(work: ProjectSummary) {
  try {
    const marker = `${work.updatedAt}/${requestKey()}`;
    sessionStorage.setItem(key(work), marker);
    localStorage.setItem(key(work), marker);
  } catch {
    // Without durable browser storage, favor recoverability.
  }
}

export function uploadDraftVisible(work: ProjectSummary) {
  if (work.state !== "uploading" && work.state !== "upload_interrupted") return true;
  try {
    const marker = localStorage.getItem(key(work));
    return !marker?.startsWith(`${work.updatedAt}/`) || marker === sessionStorage.getItem(key(work));
  } catch {
    return true;
  }
}

// Once the originating tab has reloaded or a user explicitly left within
// Venus, the saved draft is ordinary again, even if that tab closes later.
export function keepDraft(work: ProjectSummary) {
  try {
    const marker = localStorage.getItem(key(work));
    if (marker && marker === sessionStorage.getItem(key(work))) localStorage.removeItem(key(work));
    sessionStorage.removeItem(key(work));
  } catch {
    // Storage is optional.
  }
}
