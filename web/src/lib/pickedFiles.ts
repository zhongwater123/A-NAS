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

type DropEntry = {
  entry: FileSystemEntry;
  directories: string[];
  file?: File;
  children?: DropEntry[];
};

// Bound outstanding browser callbacks per drop, across files and directory
// pages. The transfer queue still controls uploads separately.
const dropReadConcurrency = 32;

// pickedFromDrop reads dropped files and folders, in the order they came.
// The entries and plain-file fallbacks must be taken while the drop event
// runs; only the captured entries are used after it. Empty folders carry
// no file and are not uploaded.
export async function pickedFromDrop(transfer: DataTransfer): Promise<PickedFile[]> {
  const items = Array.from(transfer.items ?? []).filter((item) => item.kind === "file");
  if (!items.length) return Array.from(transfer.files).map((file) => ({ file, directories: [] }));
  const dropped = items.map((item, index): DropEntry | PickedFile => {
    const entry = item.webkitGetAsEntry?.() ?? null;
    if (entry) return { entry, directories: [] };
    const file = item.getAsFile() ?? (transfer.files.length === items.length ? transfer.files[index] : undefined);
    if (!file) throw new DropReadError(null);
    return { file, directories: [] };
  });
  return readEntries(dropped);
}

async function readEntries(dropped: (DropEntry | PickedFile)[]): Promise<PickedFile[]> {
  let stopped = false;
  function read<T>(start: (done: (value: T) => void, fail: (cause: unknown) => void) => void) {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const fail = (error: unknown) => {
        if (settled) return;
        stopped = true;
        settled = true;
        reject(error);
      };
      try {
        start(
          (value) => {
            settled = true;
            resolve(value);
          },
          (cause) => fail(new DropReadError(cause)),
        );
      } catch (error) {
        fail(error);
      }
    });
  }

  async function load(node: DropEntry) {
    if (stopped) return;
    const { entry, directories } = node;
    try {
      if (entry.isFile) {
        node.file = await read<File>((done, fail) => (entry as FileSystemFileEntry).file(done, fail));
      } else if (entry.isDirectory) {
        const reader = (entry as FileSystemDirectoryEntry).createReader();
        const inside = [...directories, entry.name];
        node.children = [];
        // A directory's contents are not eligible until its last page
        // succeeds; a later readEntries failure invalidates the drop.
        while (!stopped) {
          const page = await read<FileSystemEntry[]>((done, fail) => reader.readEntries(done, fail));
          if (!page.length) break;
          for (const entry of page) node.children.push({ entry, directories: inside });
        }
      }
    } catch (error) {
      stopped = true;
      throw error;
    }
  }

  const pending = dropped.filter((node) => "entry" in node);
  let next = 0;
  let active = 0;
  await new Promise<void>((resolve, reject) => {
    function advance() {
      while (!stopped && active < dropReadConcurrency && next < pending.length) {
        const node = pending[next++];
        active++;
        // A directory uses a slot only while reading its own pages. Free
        // slots can read other nodes even if a file or directory is slow.
        void load(node).then(() => {
          active--;
          if (stopped) return;
          for (const child of node.children ?? []) pending.push(child);
          advance();
        }, reject);
      }
      if (!active && !stopped) resolve();
    }
    advance();
  });

  // Callback completion order has no effect on the depth-first result.
  const picked: PickedFile[] = [];
  const stack = [...dropped].reverse();
  while (stack.length) {
    const node = stack.pop()!;
    if (!("entry" in node)) picked.push(node);
    else if (node.file) picked.push({ file: node.file, directories: node.directories });
    else if (node.children) {
      for (let index = node.children.length - 1; index >= 0; index--) stack.push(node.children[index]);
    }
  }
  return picked;
}
