// Pair only an unambiguous same-directory basename in one selection. The
// server additionally checks original Apple identifiers when they exist. A
// video on its own, a MOV among them, is uploaded as it is: the server
// completes the stills in the library still waiting for that Live Photo
// video, by Apple's identifier, and keeps any other video as a video.
export interface UploadGroup {
  file: File;
  motion?: File;
  video?: boolean;
  error?: string;
}

const ambiguousName = "同名文件不唯一，请分开选择每组 Live Photo 原件";
const videoName = /\.(mp4|m4v|mov|qt|3gp|3g2|mkv|webm|avi|mts|m2ts)$/i;

export const isVideoFile = (file: File) => file.type.startsWith("video/") || videoName.test(file.name);

interface MovieMatch {
  movie: File;
  movies: number;
  stills: number;
  resolution?: "paired" | "ambiguous";
}

export function groupPhotoUploads(files: File[]): UploadGroup[] {
  const key = (file: File) => {
    // Only fold the filename. A selection can contain both A/ and a/.
    const path = file.webkitRelativePath;
    const folder = path ? path.slice(0, path.lastIndexOf("/") + 1) : "";
    return folder + file.name.slice(0, file.name.lastIndexOf(".")).toLowerCase();
  };
  const isMovie = (file: File) => /\.mov$/i.test(file.name);
  const isStill = (file: File) => /\.(jpe?g|heic|heif)$/i.test(file.name);

  // Index the MOVs first. An ordinary selection of only stills needs no
  // pairing keys at all, and repeated basenames only need counts.
  const matches = new Map<string, MovieMatch>();
  if (files.some((file) => isStill(file) && !isVideoFile(file))) {
    for (const file of files) {
      if (!isMovie(file)) continue;
      const base = key(file);
      const match = matches.get(base);
      if (match) match.movies += 1;
      else matches.set(base, { movie: file, movies: 1, stills: 0 });
    }
  }
  if (matches.size) {
    for (const file of files) {
      if (!isStill(file)) continue;
      const match = matches.get(key(file));
      if (match) match.stills += 1;
    }
  }

  const groups: UploadGroup[] = [];
  for (const file of files) {
    if (isVideoFile(file)) continue;
    const match = matches.size && isStill(file) ? matches.get(key(file)) : undefined;
    if (match && (match.movies !== 1 || match.stills !== 1)) {
      groups.push({ file, error: ambiguousName });
      match.resolution = "ambiguous";
    } else {
      if (match) match.resolution = "paired";
      groups.push({ file, motion: match?.movie });
    }
  }
  for (const file of files) {
    if (!isVideoFile(file)) continue;
    const resolution = matches.size && isMovie(file) ? matches.get(key(file))?.resolution : undefined;
    if (resolution === "paired") continue;
    groups.push(resolution === "ambiguous" ? { file, error: ambiguousName } : { file, video: true });
  }
  return groups;
}
