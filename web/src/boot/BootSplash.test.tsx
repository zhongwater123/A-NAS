import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import App from "../App";
import { serveDesktop, session } from "../test/handlers/shell";
import { apiError, http, server } from "../test/server";
import { BootSplash, bootIdentSeenKey, shouldPlayBootIdent } from "./BootSplash";
import type { BootIdentHooks } from "./bootIdent";

const ident = vi.hoisted(() => ({
  hooks: undefined as BootIdentHooks | undefined,
  supported: true,
  skip: vi.fn(),
  stop: vi.fn(),
}));

vi.mock("./bootIdent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./bootIdent")>()),
  startBootIdent: (_canvas: HTMLCanvasElement, hooks: BootIdentHooks) => {
    ident.hooks = hooks;
    return ident.supported ? { skip: ident.skip, stop: ident.stop } : null;
  },
}));

beforeEach(() => {
  localStorage.clear();
  ident.hooks = undefined;
  ident.supported = true;
  ident.skip.mockClear();
  ident.stop.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const owner = "user:owner",
  alice = "user:alice";

// The splash is all a BootSplash renders, when it plays.
const splashIn = (container: HTMLElement) => container.firstElementChild as HTMLElement | null;

const signedOut = () =>
  HttpResponse.json(apiError("authentication_required", "authentication is required"), { status: 401 });

describe("boot splash", () => {
  it("plays once per account, counted from its first frame, and hands over to the desktop when it ends", async () => {
    const { container, unmount } = render(<BootSplash userId={owner} />);
    expect(splashIn(container)?.querySelector("canvas")).not.toBeNull();
    expect(localStorage.getItem(bootIdentSeenKey(owner))).toBeNull();

    await waitFor(() => expect(ident.hooks).toBeDefined());
    act(() => ident.hooks!.onShow());
    expect(localStorage.getItem(bootIdentSeenKey(owner))).toBe("1");

    act(() => ident.hooks!.onFade(0.4));
    expect(splashIn(container)!.style.opacity).toBe("0.4");

    act(() => ident.hooks!.onDone());
    expect(splashIn(container)).toBeNull();
    expect(ident.stop).toHaveBeenCalled();
    unmount();

    expect(shouldPlayBootIdent(owner)).toBe(false);
    expect(splashIn(render(<BootSplash userId={owner} />).container)).toBeNull();
  });

  it("does not count an ident that ends before its first frame", async () => {
    const { container } = render(<BootSplash userId={owner} />);
    await waitFor(() => expect(ident.hooks).toBeDefined());
    act(() => ident.hooks!.onDone());
    expect(splashIn(container)).toBeNull();
    expect(shouldPlayBootIdent(owner)).toBe(true);
  });

  it("still plays for another account in the same browser", async () => {
    localStorage.setItem(bootIdentSeenKey(owner), "1");
    expect(shouldPlayBootIdent(alice)).toBe(true);
    expect(splashIn(render(<BootSplash userId={alice} />).container)).not.toBeNull();
    await waitFor(() => expect(ident.hooks).toBeDefined());
    act(() => ident.hooks!.onShow());
    expect(localStorage.getItem(bootIdentSeenKey(alice))).toBe("1");
  });

  it("closes in a tab that has drawn nothing once another tab records it", async () => {
    const { container } = render(<BootSplash userId={owner} />);
    await waitFor(() => expect(ident.hooks).toBeDefined());
    const stored = (key: string | null) =>
      act(() => {
        window.dispatchEvent(new StorageEvent("storage", { key, newValue: key && "1" }));
      });
    // Another account's record, or a cleared store, leaves it playing.
    stored(bootIdentSeenKey(alice));
    stored(null);
    expect(splashIn(container)).not.toBeNull();

    stored(bootIdentSeenKey(owner));
    expect(splashIn(container)).toBeNull();
    expect(ident.stop).toHaveBeenCalled();
  });

  it("keeps playing in a tab that has drawn it when another tab records it too", async () => {
    const { container } = render(<BootSplash userId={owner} />);
    await waitFor(() => expect(ident.hooks).toBeDefined());
    act(() => ident.hooks!.onShow());
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: bootIdentSeenKey(owner), newValue: "1" }));
    });
    expect(splashIn(container)).not.toBeNull();
  });

  it("plays every time when the browser keeps no storage", async () => {
    // Seen before the storage fails, so only a failing read lets it play.
    localStorage.setItem(bootIdentSeenKey(owner), "1");
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("denied", "SecurityError");
    });
    expect(shouldPlayBootIdent(owner)).toBe(true);
    const { container } = render(<BootSplash userId={owner} />);
    await waitFor(() => expect(ident.hooks).toBeDefined());
    act(() => ident.hooks!.onShow());
    expect(splashIn(container)).not.toBeNull();
  });

  it("skips on a pointer or any key without letting keys reach the page", async () => {
    const { container } = render(<BootSplash userId={owner} />);
    await waitFor(() => expect(ident.hooks).toBeDefined());
    const pageKeys = vi.fn();
    document.body.addEventListener("keydown", pageKeys);

    fireEvent.pointerDown(splashIn(container)!);
    const key = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    document.body.dispatchEvent(key);

    expect(ident.skip).toHaveBeenCalledTimes(2);
    expect(key.defaultPrevented).toBe(true);
    expect(pageKeys).not.toHaveBeenCalled();
    document.body.removeEventListener("keydown", pageKeys);
  });

  it("goes straight to the desktop when the ident cannot start, and does not count it as seen", async () => {
    ident.supported = false;
    const { container } = render(<BootSplash userId={owner} />);
    await waitFor(() => expect(splashIn(container)).toBeNull());
    expect(localStorage.getItem(bootIdentSeenKey(owner))).toBeNull();
  });

  it("never plays for users who prefer reduced motion", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduce") }));
    expect(shouldPlayBootIdent(owner)).toBe(false);
    const { container } = render(<BootSplash userId={owner} />);
    await waitFor(() => expect(splashIn(container)).toBeNull());
    expect(localStorage.getItem(bootIdentSeenKey(owner))).toBeNull();
  });
});

describe("boot splash on the desktop", () => {
  it("opens the desktop after signing in, never the sign-in page", async () => {
    serveDesktop();
    server.use(
      http.get("/api/v1/session", ({ response }) => response.untyped(signedOut())),
      http.post("/api/v1/session", ({ response }) => response(200).json(session)),
    );
    const user = userEvent.setup();
    render(<App />);
    const signIn = await screen.findByRole("form", { name: "登录" });
    expect(ident.hooks).toBeUndefined();

    await user.type(screen.getByLabelText("账号"), "owner");
    await user.type(screen.getByLabelText("密码"), "correct horse battery staple");
    await user.click(screen.getByRole("button", { name: "登录" }));
    await screen.findByRole("region", { name: "桌面应用" });
    expect(signIn.isConnected).toBe(false);
    await waitFor(() => expect(ident.hooks).toBeDefined());
  });

  it("does not play when a page opens with the session of an account that has seen it", async () => {
    localStorage.setItem(bootIdentSeenKey(session.user.id), "1");
    serveDesktop();
    render(<App />);
    await screen.findByRole("region", { name: "桌面应用" });
    expect(ident.hooks).toBeUndefined();
  });

  it("waits until a member whose password was reset has set a new one", async () => {
    serveDesktop({ session: { ...session, user: { ...session.user, mustChangePassword: true } } });
    server.use(http.post("/api/v1/session/password", ({ response }) => response(204).empty()));
    const user = userEvent.setup();
    render(<App />);
    const form = await screen.findByRole("form", { name: "设置新密码" });
    expect(ident.hooks).toBeUndefined();

    await user.type(screen.getByLabelText("当前密码"), "temporary password 1");
    await user.type(screen.getByLabelText("新密码"), "member chosen password");
    await user.type(screen.getByLabelText("确认新密码"), "member chosen password");
    await user.click(screen.getByRole("button", { name: "保存新密码" }));
    await screen.findByRole("region", { name: "桌面应用" });
    expect(form.isConnected).toBe(false);
    await waitFor(() => expect(ident.hooks).toBeDefined());
  });
});
