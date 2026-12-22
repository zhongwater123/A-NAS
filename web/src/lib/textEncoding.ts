// decodeText reads the bytes of a text file however it was saved: with a byte
// order mark, as UTF-8, or as GB18030, which older Windows Notepad and Excel
// write in Chinese Windows (GBK is a part of it). It is undefined when the
// bytes fit none of these.
export function decodeText(bytes: ArrayBuffer): string | undefined {
  const [first, second] = new Uint8Array(bytes, 0, Math.min(2, bytes.byteLength));
  const encodings =
    first === 0xff && second === 0xfe
      ? ["utf-16le"]
      : first === 0xfe && second === 0xff
        ? ["utf-16be"]
        : ["utf-8", "gb18030"];
  for (const encoding of encodings) {
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(bytes);
    } catch {
      // Not this one.
    }
  }
  return undefined;
}
