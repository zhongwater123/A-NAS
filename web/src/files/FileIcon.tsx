import { FileText, Film, FolderClosed, Image, Music2 } from "lucide-react";
import { memo } from "react";

import { isPreviewableImage, isVideoFile } from "../lib/fileTypes";
import { FileBrowserItem } from "./model";
import { fileVisualURL } from "./preview";

// A row can change its selection, name or thumbnail without needing a new
// drawing of the same icon. These elements have no per-item properties.
const folderIcon = <FolderClosed />;
const fileIcon = <FileText />;
const resourceIcons = { photos: <Image />, music: <Music2 />, movies: <Film /> };

export function FileIcon({ item }: { item: FileBrowserItem }) {
  return item.kind === "directory"
    ? folderIcon
    : item.kind === "file"
      ? fileIcon
      : resourceIcons[item.resource ?? "movies"];
}

// FileArtwork is an item's icon with the thumbnail of an image or video over it.
// Selection and drag state only change the surrounding row, not this item.
export const FileArtwork = memo(function FileArtwork({ item }: { item: FileBrowserItem }) {
  const thumbnail =
    item.entry?.kind === "file" && (isPreviewableImage(item.name) || isVideoFile(item.name))
      ? fileVisualURL(item.entry, "thumbnail")
      : undefined;
  return (
    <>
      <FileIcon item={item} />
      {thumbnail && (
        <img
          key={thumbnail}
          src={thumbnail}
          alt=""
          loading="lazy"
          onError={(event) => {
            event.currentTarget.hidden = true;
          }}
        />
      )}
    </>
  );
});
