import type { FileEntry } from "../api.generated";

const nameEncoder = new TextEncoder();

// withSuffix puts suffix before a file's extension, or after a folder's whole
// name, and shortens the rest when that would pass the 255-byte limit, as the
// server does for uploads (internal/files/upload.go).
export function withSuffix({ name, kind }: Pick<FileEntry, "name" | "kind">, suffix: string): string {
  const dot = kind === "file" ? name.lastIndexOf(".") : -1;
  const extension = dot > 0 ? name.slice(dot) : "";
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const tail = suffix + extension;
  // encodeInto stops at a complete character. If even the first character
  // cannot fit beside the extension, treat the entire name as a stem.
  const remaining = 255 - nameEncoder.encode(tail).length;
  if (remaining > 0) {
    const { read } = nameEncoder.encodeInto(stem, new Uint8Array(remaining));
    if (read) return stem.slice(0, read) + tail;
  }
  const { read } = nameEncoder.encodeInto(name, new Uint8Array(255 - nameEncoder.encode(suffix).length));
  return name.slice(0, read) + suffix;
}
