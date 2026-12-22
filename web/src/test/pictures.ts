import { act, fireEvent } from "@testing-library/react";
import { vi } from "vitest";

// stubPictures stands in for what jsdom lacks: it neither decodes images nor
// draws on a canvas. A picture opens at once; with hold, each one waits for
// complete, so a test chooses the order.
export function stubPictures({ width = 500, height = 400, hold = false } = {}) {
  const pending = new Map<string, StubImage>();
  class StubImage {
    naturalWidth = width;
    naturalHeight = height;
    decoding = "";
    onload?: () => void;
    onerror?: () => void;
    private source = "";

    get src() {
      return this.source;
    }
    set src(value: string) {
      this.source = value;
      if (hold) pending.set(value, this);
      else queueMicrotask(() => this.onload?.());
    }
  }

  vi.stubGlobal("Image", StubImage);
  const revoke = vi.fn();
  vi.stubGlobal(
    "URL",
    Object.assign(class extends URL {}, {
      createObjectURL: (file: File) => `blob:${file.name}`,
      revokeObjectURL: revoke,
    }),
  );
  const draw = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ fillRect: vi.fn(), drawImage: draw } as never);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) =>
    callback(new Blob(["jpeg"], { type: "image/jpeg" })),
  );
  return {
    draw,
    revoke,
    file: (name: string) => new File(["picture"], name, { type: "image/png" }),
    paste(target: HTMLElement, picture: string | File) {
      const file = typeof picture === "string" ? new File(["picture"], picture, { type: "image/png" }) : picture;
      target.focus();
      fireEvent.paste(target, { clipboardData: { files: [file] } });
    },
    async complete(name: string, decoded = true) {
      const url = `blob:${name}`;
      const image = pending.get(url);
      if (!image) throw new Error(`No pending image decode for ${name}`);
      pending.delete(url);
      await act(async () => {
        if (decoded) image.onload?.();
        else image.onerror?.();
      });
    },
  };
}
