import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { errorCodeText } from "../api/errorMessages";
import { maxPageBytes, readPage } from "./parts";

// The store's own test reads the same sample (internal/workspace/limit_test.go).
const sample = JSON.parse(readFileSync("../internal/workspace/testdata/page-limit.json", "utf8")) as {
  maxPageBytes: number;
  said: string;
};

const notUTF8 = errorCodeText("not_utf8", "workspace");

describe("the checks made before a file is sent as a page", () => {
  it("refuses a file over the store's limit and names the limit", async () => {
    expect(maxPageBytes).toBe(sample.maxPageBytes);
    expect(errorCodeText("request_too_large", "workspace")).toContain(sample.said);
    const big = new File(["<p>x</p>"], "大.html", { type: "text/html" });
    Object.defineProperty(big, "size", { value: maxPageBytes + 1 });
    expect(await readPage(big)).toEqual({ refused: errorCodeText("request_too_large", "workspace") });
    const fits = new File(["<p>x</p>"], "小.html", { type: "text/html" });
    expect(await readPage(fits)).toEqual({ page: expect.any(File) });
  });

  it("reads UTF-8 a slice at a time, a character across two slices included", async () => {
    // “页” is three bytes; here its first one ends the first 1 MiB slice.
    const prefix = new Uint8Array((1 << 20) - 1).fill(0x61);
    const across = new File([prefix, "页</p>"], "长.html", { type: "text/html" });
    expect(await readPage(across)).toEqual({ page: expect.any(File) });
    // Cut after the first byte of “页”, the page ends inside a character.
    const cut = new File([new Uint8Array([0x3c, 0x70, 0x3e, 0xe9])], "断.html", { type: "text/html" });
    expect(await readPage(cut)).toEqual({ refused: notUTF8 });
  });

  it("sends the bytes it checked, not the file read again", async () => {
    const file = new File(["<p>后来改成了 GBK</p>"], "改.html", { type: "text/html" });
    // What the check read; the file on disk may say something else by the time it is sent.
    const checked = new TextEncoder().encode("<p>检查时的内容</p>");
    file.arrayBuffer = () => Promise.resolve(checked.buffer as ArrayBuffer);
    const read = await readPage(file);
    if (!("page" in read)) throw new Error("refused");
    expect(read.page.name).toBe("改.html");
    expect(read.page.type).toBe("text/html");
    expect(await read.page.text()).toBe("<p>检查时的内容</p>");
  });
});
