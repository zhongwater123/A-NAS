// Files chosen for upload, each with the folders above it inside what the
// user chose; plain files have none.
export interface PickedFile {
  file: File;
  directories: string[];
}

// chooseFiles opens the system's file picker and hands over what was chosen,
// if anything. The input waits in the page, hidden, while the picker is open:
// iOS Safari may never report the choice made in an input that is not part
// of the document. A browser without the cancel event never says a pick was
// cancelled; its input, with its listener and the onChosen that listener
// would call, stays in the page until the next pick removes it. onClosed
// runs when the files come or the pick is cancelled, before onChosen; a
// caller that says it is reading the files stops saying so then.
let waiting: HTMLInputElement | undefined;
export function chooseFiles(
  options: { accept: string; multiple?: boolean },
  onChosen: (files: File[]) => void,
  onClosed?: () => void,
) {
  waiting?.remove();
  const input = document.createElement("input");
  waiting = input;
  input.type = "file";
  input.accept = options.accept;
  input.multiple = options.multiple ?? false;
  input.hidden = true;
  const done = () => {
    input.remove();
    if (waiting === input) waiting = undefined;
    onClosed?.();
  };
  input.addEventListener(
    "change",
    () => {
      const files = Array.from(input.files ?? []);
      done();
      if (files.length) onChosen(files);
    },
    { once: true },
  );
  input.addEventListener("cancel", done, { once: true });
  document.body.append(input);
  input.click();
}

// pickedFromInput reads a file input; a folder input reports each file's
// path below the chosen folder, the folder included.
export function pickedFromInput(files: FileList | null): PickedFile[] {
  return Array.from(files ?? []).map((file) => {
    const path = file.webkitRelativePath || "";
    return { file, directories: path ? path.split("/").slice(0, -1) : [] };
  });
}

// carriesFiles tells whether a drag brings files from outside the page.
export function carriesFiles(transfer: DataTransfer | null): boolean {
  return Boolean(transfer && Array.from(transfer.types).includes("Files"));
}

// Browser read failures include file items with neither an entry nor a
// file. An exception thrown by the rest of the code keeps its identity.
export class DropReadError extends Error {
  constructor(cause: unknown) {
    super("Could not read dropped files", { cause });
  }
}

const rejectRead = (reject: (reason: unknown) => void) => (cause: unknown) => reject(new DropReadError(cause));

// pickedFromDrop reads dropped files and folders, in the order they came.
// The entries must be taken while the drop event runs; their contents are
// read afterwards, all at once. A dropped file the browser offers no entry
// for comes as it is, outside any folder. Empty folders carry no file and are
// not uploaded.
export async function pickedFromDrop(transfer: DataTransfer): Promise<PickedFile[]> {
  const items = Array.from(transfer.items ?? []).filter((item) => item.kind === "file");
  if (!items.length) return Array.from(transfer.files).map((file) => ({ file, directories: [] }));
  const dropped = items.map((item, index): FileSystemEntry | PickedFile => {
    const entry = item.webkitGetAsEntry?.() ?? null;
    if (entry) return entry;
    const file = item.getAsFile() ?? (transfer.files.length === items.length ? transfer.files[index] : undefined);
    if (!file) throw new DropReadError(null);
    return { file, directories: [] };
  });
  return (await Promise.all(dropped.map((item) => ("directories" in item ? [item] : walk(item, []))))).flat();
}

async function walk(entry: FileSystemEntry, directories: string[]): Promise<PickedFile[]> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) =>
      (entry as FileSystemFileEntry).file(resolve, rejectRead(reject)),
    );
    return [{ file, directories }];
  }
  if (!entry.isDirectory) return [];
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  const children: FileSystemEntry[] = [];
  // readEntries returns a directory in pieces until it returns none.
  for (;;) {
    const piece = await new Promise<FileSystemEntry[]>((resolve, reject) =>
      reader.readEntries(resolve, rejectRead(reject)),
    );
    if (!piece.length) break;
    children.push(...piece);
  }
  const inside = [...directories, entry.name];
  return (await Promise.all(children.map((child) => walk(child, inside)))).flat();
}
