import type { WindowID } from "./apps";

export interface WindowModel {
  id: WindowID;
  open: boolean;
  minimized: boolean;
  maximized: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  z: number;
  // Sequence number of the latest open, so the dock lists apps in the order they were launched.
  opened: number;
}

// DesktopArea is the size of the layer the windows are placed in.
export interface DesktopArea {
  width: number;
  height: number;
}

export type WindowAction =
  // area, when known, keeps the window inside the desktop.
  | { type: "open"; id: WindowID; area?: DesktopArea }
  | { type: "close"; id: WindowID }
  | { type: "minimize"; id: WindowID }
  | { type: "focus"; id: WindowID }
  | { type: "maximize"; id: WindowID }
  | { type: "move"; id: WindowID; x: number; y: number }
  | { type: "resize"; id: WindowID; width: number; height: number }
  | { type: "show-desktop" }
  | { type: "restore"; ids: WindowID[] }
  // The desktop changed size: open windows that stick out move and shrink back in.
  | { type: "fit"; area: DesktopArea };

// A maximized window fills the page less these margins, which keep the system rail and the dock clear.
export const MAXIMIZED_INSET = { left: 88, top: 12, right: 12, bottom: 90 };
// The smallest a window gets, by hand or to fit (also .app-window's min-width and min-height).
export const MIN_WINDOW = { width: 520, height: 330 };

type Bounds = Pick<WindowModel, "x" | "y" | "width" | "height">;

// fitBounds keeps a window within the area a maximized one fills, so its
// title bar, buttons and lower edge stay on screen: an app's default size
// suits a large screen, and a browser 1024 or 1366 pixels wide would
// otherwise open it with its close button past the edge. It only moves and
// shrinks; a window already inside keeps its place.
export function fitBounds(bounds: Bounds, area: DesktopArea): Bounds {
  const room = {
    width: area.width - MAXIMIZED_INSET.left - MAXIMIZED_INSET.right,
    height: area.height - MAXIMIZED_INSET.top - MAXIMIZED_INSET.bottom,
  };
  const width = Math.min(bounds.width, Math.max(MIN_WINDOW.width, room.width));
  const height = Math.min(bounds.height, Math.max(MIN_WINDOW.height, room.height));
  const x = Math.max(MAXIMIZED_INSET.left, Math.min(bounds.x, area.width - MAXIMIZED_INSET.right - width));
  const y = Math.max(MAXIMIZED_INSET.top, Math.min(bounds.y, area.height - MAXIMIZED_INSET.bottom - height));
  return { x, y, width, height };
}

function fitted(window: WindowModel, area?: DesktopArea): WindowModel {
  if (!area) return window;
  const bounds = fitBounds(window, area);
  return bounds.x === window.x &&
    bounds.y === window.y &&
    bounds.width === window.width &&
    bounds.height === window.height
    ? window
    : { ...window, ...bounds };
}

// closedWindow is an app's window before it is first opened.
export function closedWindow(id: WindowID, bounds: Pick<WindowModel, "x" | "y" | "width" | "height">): WindowModel {
  return { id, open: false, minimized: false, maximized: false, ...bounds, z: 0, opened: 0 };
}

// windowReducer returns the same state for an action that changes nothing, such
// as focusing the window already on top, so the desktop does not re-render.
export function windowReducer(windows: WindowModel[], action: WindowAction): WindowModel[] {
  const next = nextWindows(windows, action);
  return next.every((window, index) => window === windows[index]) ? windows : next;
}

function nextWindows(windows: WindowModel[], action: WindowAction): WindowModel[] {
  if (action.type === "fit") return windows.map((window) => (window.open ? fitted(window, action.area) : window));
  if (action.type === "show-desktop")
    return windows.map((window) => (window.open && !window.minimized ? { ...window, minimized: true } : window));
  if (action.type === "restore") {
    // Bring the windows back above the rest, keeping their stacking order.
    const base = Math.max(...windows.map((window) => window.z)) + 1;
    const order = windows
      .filter((window) => window.open && action.ids.includes(window.id))
      .sort((a, b) => a.z - b.z)
      .map((window) => window.id);
    return windows.map((window) =>
      order.includes(window.id) ? { ...window, minimized: false, z: base + order.indexOf(window.id) } : window,
    );
  }
  const top = Math.max(...windows.map((window) => window.z)) + 1;
  const nextOpened = Math.max(...windows.map((window) => window.opened)) + 1;
  const onTop = (window: WindowModel) => window.z === top - 1;
  return windows.map((window) => {
    if (window.id !== action.id) return window;
    switch (action.type) {
      case "open":
        if (window.open && !window.minimized && onTop(window)) return fitted(window, action.area);
        return fitted(
          { ...window, open: true, minimized: false, z: top, opened: window.open ? window.opened : nextOpened },
          action.area,
        );
      case "close":
        return window.open ? { ...window, open: false, minimized: false } : window;
      case "minimize":
        return window.minimized ? window : { ...window, minimized: true };
      case "focus":
        return onTop(window) ? window : { ...window, z: top };
      case "maximize":
        return { ...window, maximized: !window.maximized, z: top };
      case "move":
        return window.x === action.x && window.y === action.y ? window : { ...window, x: action.x, y: action.y };
      case "resize":
        return window.width === action.width && window.height === action.height
          ? window
          : { ...window, width: action.width, height: action.height };
    }
  });
}
