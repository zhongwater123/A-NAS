import { describe, expect, it, vi } from "vitest";

import { deferred } from "../test/deferred";
import { chooseFiles, DropReadError, pickedFromDrop } from "./pickedFiles";

// The file system entries a browser gives for a drop; a folder reads its
// contents in the pieces given.
const fileEntry = (file: File) =>
  ({ isFile: true, isDirectory: false, name: file.name, file: (done: (file: File) => void) => done(file) }) as never;
function folderEntry(name: string, ...pieces: unknown[][]) {
  return {
    isFile: false,
    isDirectory: true,
    name,
    createReader: () => {
      const left = [...pieces];
      return { readEntries: (done: (entries: unknown[]) => void) => done(left.shift() ?? []) };
    },
  } as never;
}
const item = (entry: unknown, file: File | null = null) =>
  ({ kind: "file", webkitGetAsEntry: () => entry, getAsFile: () => file }) as unknown as DataTransferItem;
const drop = (items: DataTransferItem[], files: File[] = []) => ({ items, files }) as unknown as DataTransfer;
const text = (name: string) => new File([name], name);

describe("pickedFromDrop", () => {
  it("reads folders with the folders above each file, in the order dropped", async () => {
    const holiday = folderEntry(
      "假期",
      [fileEntry(text("a.jpg")), folderEntry("第二天", [fileEntry(text("b.jpg"))])],
      [fileEntry(text("c.jpg"))],
    );
    const picked = await pickedFromDrop(drop([item(holiday), item(fileEntry(text("d.txt")))]));
    expect(picked.map(({ file, directories }) => [...directories, file.name].join("/"))).toEqual([
      "假期/a.jpg",
      "假期/第二天/b.jpg",
      "假期/c.jpg",
      "d.txt",
    ]);
  });

  it("limits callbacks for a 2,000-file drop while keeping its original order", async () => {
    const names = Array.from({ length: 2_000 }, (_, index) => `file-${index}.txt`);
    const waiting: Array<() => void> = [];
    const finished: string[] = [];
    let peak = 0;
    let duringDrop = true;
    const items = names.map((name) => {
      const file = text(name);
      const entry = {
        isFile: true,
        name,
        file: (done: (file: File) => void) => {
          if (!waiting.length)
            queueMicrotask(() =>
              waiting
                .splice(0)
                .reverse()
                .forEach((complete) => complete()),
            );
          waiting.push(() => {
            finished.push(name);
            done(file);
          });
          peak = Math.max(peak, waiting.length);
        },
      };
      return {
        ...item(entry),
        webkitGetAsEntry() {
          if (!duringDrop) throw new Error("drop items can only be captured during the event");
          return entry;
        },
      } as unknown as DataTransferItem;
    });
    const reading = pickedFromDrop(drop(items));
    duringDrop = false;
    const picked = await reading;
    expect(picked.map(({ file }) => file.name)).toEqual(names);
    expect(finished).toHaveLength(names.length);
    expect(finished[0]).not.toBe(names[0]);
    expect(peak).toBeLessThanOrEqual(32);
  });

  it("shares the callback limit across sibling directories and retains depth-first paths", async () => {
    const waiting: Array<() => void> = [];
    let peak = 0;
    function admit(callback: () => void) {
      if (!waiting.length)
        queueMicrotask(() =>
          waiting
            .splice(0)
            .reverse()
            .forEach((complete) => complete()),
        );
      waiting.push(callback);
      peak = Math.max(peak, waiting.length);
    }
    const paths: string[] = [];
    const folders = Array.from({ length: 40 }, (_, index) => {
      const name = `folder-${index}`;
      const file = text(`${index}.txt`);
      const leaf = { isFile: true, name: file.name, file: (done: (value: File) => void) => admit(() => done(file)) };
      const inner = folderEntry("nested", [leaf]);
      paths.push(`${name}/nested/${file.name}`);
      return item({
        isDirectory: true,
        name,
        createReader: () => {
          const pages = [[inner], []];
          return { readEntries: (done: (entries: unknown[]) => void) => admit(() => done(pages.shift() ?? [])) };
        },
      });
    });
    const files = await pickedFromDrop(drop([...folders, item(fileEntry(text("last.txt")))]));
    expect(files.map(({ file, directories }) => [...directories, file.name].join("/"))).toEqual([...paths, "last.txt"]);
    expect(peak).toBeLessThanOrEqual(32);
  });

  it("starts the next callback without waiting for the other 31 slots", async () => {
    const releases: Array<() => void> = [];
    const slowDirectory = item({
      isDirectory: true,
      name: "held directory",
      createReader: () => ({ readEntries: (done: (entries: unknown[]) => void) => releases.push(() => done([])) }),
    });
    const files = Array.from({ length: 32 }, (_, index) => text(`file-${index}.txt`));
    const items = files.map((file) =>
      item({
        isFile: true,
        name: file.name,
        file: (done: (value: File) => void) => releases.push(() => done(file)),
      }),
    );
    const reading = pickedFromDrop(drop([slowDirectory, ...items]));
    try {
      await vi.waitFor(() => expect(releases).toHaveLength(32));
      releases[1]();
      // The directory and 30 other file callbacks are still outstanding.
      await vi.waitFor(() => expect(releases).toHaveLength(33));
    } finally {
      for (const release of releases) release();
    }
    expect((await reading).map(({ file }) => file)).toEqual(files);
  });

  it("rejects early without starting remaining reads or waiting for held callbacks", async () => {
    const cause = new DOMException("synthetic", "NotReadableError");
    const pending: Array<() => void> = [];
    const started = deferred<(reason: unknown) => void>();
    let reads = 0;
    const items = Array.from({ length: 2_000 }, (_, index) => {
      const file = text(`file-${index}.txt`);
      return item({
        isFile: true,
        name: file.name,
        file: (done: (file: File) => void, fail: (reason: unknown) => void) => {
          reads++;
          if (index === 0) started.resolve(fail);
          else pending.push(() => done(file));
        },
      });
    });
    const reading = pickedFromDrop(drop(items));
    try {
      (await started.promise)(cause);
      await expect(reading).rejects.toMatchObject({ cause });
      expect(reads).toBeLessThanOrEqual(32);
    } finally {
      pending.forEach((complete) => complete());
    }
    const before = reads;
    await Promise.resolve();
    expect(reads).toBe(before);
  });

  it("starts no more reads after a synchronous failure in another branch", async () => {
    const cause = { name: "NotReadableError" };
    let finishPage: ((entries: unknown[]) => void) | undefined;
    const readEntries = vi.fn((done: (entries: unknown[]) => void) => {
      if (finishPage) done([]);
      else finishPage = done;
    });
    const first = { isDirectory: true, name: "held", createReader: () => ({ readEntries }) };
    const fails = {
      isFile: true,
      name: "first-bad",
      file: (_done: unknown, fail: (reason: unknown) => void) => fail(cause),
    };
    const later = vi.fn();
    const reading = pickedFromDrop(drop([item(first), item(fails), item({ isFile: true, file: later })]));
    await expect(reading).rejects.toMatchObject({ cause });
    expect(finishPage).toBeTypeOf("function");
    finishPage?.([fileEntry(text("not read.txt"))]);
    await Promise.resolve();
    expect(readEntries).toHaveBeenCalledOnce();
    expect(later).not.toHaveBeenCalled();
  });

  it("keeps a dropped file the browser has no entry for", async () => {
    let duringDrop = true;
    const withoutEntry = {
      ...item(null),
      getAsFile: () => {
        if (!duringDrop) throw new Error("plain dropped files must be captured during the event");
        return text("附件.pdf");
      },
    };
    const reading = pickedFromDrop(drop([item(folderEntry("假期", [fileEntry(text("a.jpg"))])), withoutEntry]));
    duringDrop = false;
    const picked = await reading;
    expect(picked.map(({ file, directories }) => [...directories, file.name].join("/"))).toEqual([
      "假期/a.jpg",
      "附件.pdf",
    ]);
  });

  it.each(["file", "directory"])("marks a browser %s failure callback, retaining its cause", async (kind) => {
    const cause = { name: "NotReadableError" };
    const cannotRead = (_done: unknown, fail: (error: unknown) => void) => fail(cause);
    const entry =
      kind === "file"
        ? { isFile: true, name: "a.txt", file: cannotRead }
        : { isDirectory: true, name: "folder", createReader: () => ({ readEntries: cannotRead }) };
    const result = pickedFromDrop(drop([item(fileEntry(text("readable.txt"))), item(entry)]));
    await expect(result).rejects.toBeInstanceOf(DropReadError);
    await expect(result).rejects.toHaveProperty("cause", cause);
  });

  it("keeps an unexpected exception distinct from a browser failure callback", async () => {
    const unexpected = new TypeError("unexpected test error");
    const entry = {
      isFile: true,
      name: "a.txt",
      file: () => {
        throw unexpected;
      },
    };
    await expect(pickedFromDrop(drop([item(entry)]))).rejects.toBe(unexpected);
  });

  it("rejects a mixed batch when the browser provides neither entry nor file", async () => {
    const mixed = drop([item(fileEntry(text("ok.mp4"))), item(null)]);
    await expect(pickedFromDrop(mixed)).rejects.toBeInstanceOf(DropReadError);
  });

  it("falls back to the matching file only when the browser gives a complete list", async () => {
    const a = text("one.mp4");
    const b = text("two.mp4");
    const picked = await pickedFromDrop(drop([item(fileEntry(a)), item(null)], [a, b]));
    expect(picked.map(({ file }) => file)).toEqual([a, b]);
  });

  it("takes the plain file list when the drop has no items", async () => {
    const picked = await pickedFromDrop(drop([], [text("a.txt")]));
    expect(picked).toEqual([{ file: expect.objectContaining({ name: "a.txt" }), directories: [] }]);
  });
});

describe("choosing files", () => {
  it("keeps the input in the page while the picker is open and removes it after", () => {
    const click = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    const chosen = vi.fn();
    chooseFiles({ accept: "image/*" }, chosen);
    const first = document.querySelector<HTMLInputElement>("body > input[type=file]")!;
    expect(first.hidden).toBe(true);
    // A browser that never said the first pick was cancelled: the next pick removes it.
    chooseFiles({ accept: "image/*", multiple: true }, chosen);
    expect(document.querySelectorAll("body > input[type=file]")).toHaveLength(1);
    const second = document.querySelector<HTMLInputElement>("body > input[type=file]")!;
    Object.defineProperty(second, "files", { value: [new File(["x"], "a.jpg", { type: "image/jpeg" })] });
    second.dispatchEvent(new Event("change"));
    expect(chosen).toHaveBeenCalledWith([expect.objectContaining({ name: "a.jpg" })]);
    expect(document.querySelector("body > input[type=file]")).toBeNull();
    expect(click).toHaveBeenCalledTimes(2);
    click.mockRestore();
  });

  it("removes the input and hands over nothing when the pick is cancelled or empty", () => {
    const click = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    const chosen = vi.fn();
    chooseFiles({ accept: "image/*" }, chosen);
    document.querySelector("body > input[type=file]")!.dispatchEvent(new Event("cancel"));
    expect(document.querySelector("body > input[type=file]")).toBeNull();

    chooseFiles({ accept: "image/*" }, chosen);
    const input = document.querySelector<HTMLInputElement>("body > input[type=file]")!;
    Object.defineProperty(input, "files", { value: [] });
    input.dispatchEvent(new Event("change"));
    expect(document.querySelector("body > input[type=file]")).toBeNull();
    expect(chosen).not.toHaveBeenCalled();
    click.mockRestore();
  });

  it("says the picker closed, chosen or cancelled, before handing files over", () => {
    const click = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    const order: string[] = [];
    const chosen = () => order.push("chosen");
    const closed = () => order.push("closed");
    chooseFiles({ accept: "image/*" }, chosen, closed);
    document.querySelector("body > input[type=file]")!.dispatchEvent(new Event("cancel"));
    expect(order).toEqual(["closed"]);

    chooseFiles({ accept: "image/*" }, chosen, closed);
    const input = document.querySelector<HTMLInputElement>("body > input[type=file]")!;
    Object.defineProperty(input, "files", { value: [new File(["x"], "a.jpg", { type: "image/jpeg" })] });
    input.dispatchEvent(new Event("change"));
    expect(order).toEqual(["closed", "closed", "chosen"]);
    click.mockRestore();
  });
});
