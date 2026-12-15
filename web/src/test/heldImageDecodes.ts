import { act, fireEvent } from "@testing-library/react";
import { vi } from "vitest";

// Let tests finish real picker image opens in the opposite order to selection.
export function holdImageDecodes() {
  const pending = new Map<string, DeferredImage>();
  class DeferredImage {
    naturalWidth = 500;
    naturalHeight = 400;
    decoding = "";
    onload?: () => void;
    onerror?: () => void;
    private source = "";

    get src() {
      return this.source;
    }
    set src(value: string) {
      this.source = value;
      pending.set(value, this);
    }
  }

  vi.stubGlobal("Image", DeferredImage);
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
    paste(picture: string | File) {
      const file = typeof picture === "string" ? new File(["picture"], picture, { type: "image/png" }) : picture;
      fireEvent.paste(window, { clipboardData: { files: [file] } });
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
