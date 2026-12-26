import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("../desktop/wallpaper", () => ({
  drawWallpaper: (_style: unknown, picture: { width: number; height: number }, scale: number) => ({
    backgroundSize: `${picture.width * scale}px ${picture.height * scale}px`,
  }),
}));

import { DesktopPreview } from "./DesktopPreview";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps its aspect ratio current when the viewport changes at the same preview width", () => {
  vi.stubGlobal("innerWidth", 1200);
  vi.stubGlobal("innerHeight", 800);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, 200));
  const add = vi.spyOn(window, "addEventListener");
  const remove = vi.spyOn(window, "removeEventListener");
  const { unmount } = render(<DesktopPreview style="center" label="preview" />);
  const preview = screen.getByRole("img", { name: "preview" });
  expect(preview.style.aspectRatio).toBe("1200 / 800");
  vi.stubGlobal("innerHeight", 600);
  fireEvent.resize(window);
  expect(preview.style.aspectRatio).toBe("1200 / 600");
  expect(preview.style.getPropertyValue("--pz-aspect")).toBe("2");
  vi.stubGlobal("innerWidth", 600);
  vi.stubGlobal("innerHeight", 1200);
  fireEvent.resize(window);
  expect(preview.style.aspectRatio).toBe("600 / 1200");
  const listener = add.mock.calls.find(([type]) => type === "resize")?.[1];
  expect(listener).toBeDefined();
  unmount();
  expect(remove).toHaveBeenCalledWith("resize", listener);
});

it("remeasures responsive preview width on viewport resize without ResizeObserver", () => {
  vi.stubGlobal("ResizeObserver", undefined);
  vi.stubGlobal("innerWidth", 1200);
  vi.stubGlobal("innerHeight", 800);
  let frameWidth = 300;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, frameWidth, 200));
  render(<DesktopPreview style="center" label="preview" picture={{ url: "", width: 1200, height: 600 }} />);
  const preview = screen.getByRole("img", { name: "preview" });
  expect(preview.style.backgroundSize).toBe("300px 150px");
  vi.stubGlobal("innerWidth", 600);
  frameWidth = 200;
  fireEvent.resize(window);
  expect(preview.style.backgroundSize).toBe("400px 200px");
});

it("measures the committed aspect-constrained width without ResizeObserver", () => {
  vi.stubGlobal("ResizeObserver", undefined);
  vi.stubGlobal("innerWidth", 1200);
  vi.stubGlobal("innerHeight", 600);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const aspect = Number(this.style.getPropertyValue("--pz-aspect"));
    return new DOMRect(0, 0, Math.min(440, 220 * aspect), 220);
  });
  render(<DesktopPreview style="center" label="preview" picture={{ url: "", width: 1200, height: 600 }} />);
  const preview = screen.getByRole("img", { name: "preview" });
  expect(preview.style.backgroundSize).toBe("440px 220px");
  vi.stubGlobal("innerWidth", 600);
  vi.stubGlobal("innerHeight", 1200);
  fireEvent.resize(window);
  expect(preview.style.aspectRatio).toBe("600 / 1200");
  expect(preview.style.backgroundSize).toBe("220px 110px");
});
