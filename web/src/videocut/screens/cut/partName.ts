// A part's name (the user's ask of 12-08): the song's section it is cut
// from, 前奏, 主歌, 副歌 or 尾奏, numbered in the film's order where the
// section comes more than once. Sections stay with the places when parts
// are reordered, so the names do too; the content word the timeline also
// keeps (VideoCutPart.label) is no longer shown.
import type { Timeline } from "../../api/client";
import { messages } from "../../ui/messages";

type Placed = Pick<Timeline["parts"][number], "index" | "section">;

export function partName(part: Placed, parts: readonly Placed[]): string {
  const name = messages.sections[part.section];
  const same = parts.filter((p) => p.section === part.section);
  if (same.length < 2) return messages.partName(name);
  return messages.partName(name, same.findIndex((p) => p.index === part.index) + 1);
}
