import {
  CSSProperties,
  KeyboardEvent,
  ReactNode,
  PointerEvent as ReactPointerEvent,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import styles from "./desktop.module.css";
import { ignoreRestOfClicks } from "./launchClick";
import { moveItem, useDesktopOrder } from "./useDesktopOrder";

export interface DesktopApp {
  id: string;
  label: string;
  ariaLabel: string;
  // Extra search terms for the launcher.
  keywords?: string;
  // The launcher's search finds it, but it has no icon of its own: it opens from elsewhere.
  searchOnly?: boolean;
  tone: string;
  icon: ReactNode;
  onClick?: () => void;
  active?: boolean;
  disabled?: boolean;
  // unavailable apps exist but cannot be opened now, such as an installed
  // app whose containers are stopped; note says why under the label.
  unavailable?: boolean;
  note?: string;
}

interface Position {
  left: number;
  top: number;
}

interface DragState {
  id: string;
  pointerID: number;
  startX: number;
  startY: number;
  grabX: number;
  grabY: number;
  pointerX: number;
  pointerY: number;
  width: number;
  height: number;
  started: boolean;
  originalCanonical: string[];
}

// Movement below this many pixels is a click, not a drag.
const dragThreshold = 6;
const keyboardSteps: Record<string, "previous" | "next" | "up" | "down"> = {
  ArrowLeft: "previous",
  ArrowRight: "next",
  ArrowUp: "up",
  ArrowDown: "down",
};

// One cell includes the shortcut and the space between it and its neighbours.
const cellWidth = 108;
const cellHeight = 120;

function fitGrid(count: number, width: number, height: number) {
  let best = { columns: 1, scale: 0 };
  for (let columns = 1; columns <= count; columns++) {
    const rows = Math.ceil(count / columns);
    const scale = Math.min(1, width / (columns * cellWidth), height / (rows * cellHeight));
    if (scale > best.scale) best = { columns, scale };
    // At full size prefer the fewest columns, leaving more wallpaper free.
    if (scale === 1) break;
  }
  return best;
}

export function DesktopGrid({ apps, phone }: { apps: DesktopApp[]; phone: boolean }) {
  const appIDs = apps.map((app) => app.id);
  const { order, canonical, setOrder, restoreOrder, save } = useDesktopOrder(appIDs);
  const membership = appIDs.slice().sort().join("\n");
  const appsByID = new Map(apps.map((app) => [app.id, app]));
  const gridRef = useRef<HTMLElement>(null);
  const [layout, setLayout] = useState({ columns: 1, scale: 1 });
  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (phone || !grid || !apps.length) return;
    const fit = () => {
      if (grid.clientWidth && grid.clientHeight) setLayout(fitGrid(apps.length, grid.clientWidth, grid.clientHeight));
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fit);
    observer.observe(grid);
    return () => observer.disconnect();
  }, [apps.length, phone]);
  const cellStyle = {
    "--grid-columns": layout.columns,
    "--cell-width": `${cellWidth * layout.scale}px`,
    "--cell-height": `${cellHeight * layout.scale}px`,
    "--shortcut-scale": layout.scale,
  } as CSSProperties;
  const slots = useRef(new Map<string, HTMLDivElement>());
  const previewRef = useRef<HTMLDivElement>(null);
  const positions = useRef(new Map<string, Position>());
  const orderRef = useRef(order);
  const drag = useRef<DragState | null>(null);
  const stopDrag = useRef<(cancelled: boolean, unmount?: boolean) => void>(undefined);
  const suppressClick = useRef(false);
  // The icon being dragged and the size of its preview.
  const [dragging, setDragging] = useState<{ id: string; width: number; height: number }>();
  const draggingID = dragging?.id;
  const [announcement, setAnnouncement] = useState("");
  useLayoutEffect(() => {
    orderRef.current = order;
  });

  const placePreview = useCallback(() => {
    const state = drag.current;
    const preview = previewRef.current;
    if (!state?.started || !preview) return;
    preview.style.transform = `translate3d(${state.pointerX - state.grabX}px, ${state.pointerY - state.grabY}px, 0)`;
  }, []);

  // Capture the current cells immediately before reordering: a resize may
  // have moved the icons since the last drag or key press.
  const capturePositions = () => {
    positions.current.clear();
    slots.current.forEach((slot, id) => {
      positions.current.set(id, { left: slot.offsetLeft, top: slot.offsetTop });
    });
  };
  const reorder = (next: Parameters<typeof setOrder>[0]) => {
    capturePositions();
    setOrder(next);
  };

  useLayoutEffect(() => {
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    positions.current.forEach((previous, id) => {
      const slot = slots.current.get(id);
      if (reducedMotion || !slot || id === drag.current?.id || typeof slot.animate !== "function") return;
      const x = previous.left - slot.offsetLeft;
      const y = previous.top - slot.offsetTop;
      if (x || y) {
        slot.animate([{ transform: `translate(${x}px, ${y}px)` }, { transform: "none" }], {
          duration: 200,
          easing: "cubic-bezier(.2,.8,.2,1)",
        });
      }
    });
    positions.current.clear();
    placePreview();
  }, [draggingID, order, placePreview]);

  const announceMove = (id: string, next: string[]) => {
    setAnnouncement(`已将${appsByID.get(id)?.label ?? ""}移动到第 ${next.indexOf(id) + 1} 位`);
  };

  const finishDrag = (state: DragState, cancelled: boolean, unmount = false) => {
    if (drag.current !== state) return;
    drag.current = null;
    stopDrag.current = undefined;
    if (!state.started || unmount) return;
    setDragging(undefined);
    if (cancelled) {
      capturePositions();
      restoreOrder(state.originalCanonical);
      return;
    }
    save(orderRef.current);
    announceMove(state.id, orderRef.current);
    // The pointerup that ends a drag is followed by a click; it must not open the app.
    suppressClick.current = true;
    window.setTimeout(() => {
      suppressClick.current = false;
    }, 0);
  };

  // A changing set of available icons retires the previous gesture and its
  // geometry. It must not overwrite new apps or persist a partial reorder.
  useLayoutEffect(() => {
    stopDrag.current?.(true);
  }, [membership]);
  useLayoutEffect(() => () => stopDrag.current?.(true, true), []);

  const beginPointer = (event: ReactPointerEvent<HTMLDivElement>, id: string) => {
    // Touch keeps native scrolling of the icon grid; mouse and pen can drag.
    if (event.button !== 0 || event.pointerType === "touch" || drag.current) return;
    const owner: DragState = {
      id,
      pointerID: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      grabX: 0,
      grabY: 0,
      pointerX: event.clientX,
      pointerY: event.clientY,
      width: 0,
      height: 0,
      started: false,
      originalCanonical: canonical,
    };
    drag.current = owner;

    const move = (moveEvent: PointerEvent) => {
      const state = drag.current;
      const grid = gridRef.current;
      if (state !== owner || moveEvent.pointerId !== state.pointerID || !grid) return;
      state.pointerX = moveEvent.clientX;
      state.pointerY = moveEvent.clientY;
      if (!state.started) {
        if (Math.hypot(moveEvent.clientX - state.startX, moveEvent.clientY - state.startY) < dragThreshold) return;
        const box = slots.current.get(state.id)?.getBoundingClientRect();
        if (!box) return;
        state.started = true;
        state.grabX = state.startX - box.left;
        state.grabY = state.startY - box.top;
        state.width = box.width;
        state.height = box.height;
        setDragging({ id: state.id, width: box.width, height: box.height });
      }
      moveEvent.preventDefault();
      const target = nearestIndex(
        grid,
        orderRef.current.map((slotID) => slots.current.get(slotID)),
        moveEvent.clientX,
        moveEvent.clientY,
      );
      if (target !== orderRef.current.indexOf(state.id)) {
        reorder((current) => moveItem(current, state.id, target));
      } else {
        placePreview();
      }
    };
    const stop = (cancelled: boolean, unmount = false) => {
      if (drag.current !== owner) return;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", escape);
      finishDrag(owner, cancelled, unmount);
    };
    const up = (upEvent: PointerEvent) => upEvent.pointerId === owner.pointerID && stop(false);
    const cancel = (cancelEvent: PointerEvent) => cancelEvent.pointerId === owner.pointerID && stop(true);
    const escape = (keyEvent: globalThis.KeyboardEvent) => {
      if (keyEvent.key === "Escape") stop(true);
    };
    stopDrag.current = stop;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", escape);
  };

  const moveWithKeyboard = (event: KeyboardEvent<HTMLDivElement>, id: string) => {
    const step = keyboardSteps[event.key];
    if (!event.altKey || !step || !gridRef.current) return;
    event.preventDefault();
    // The pointer gesture owns the order until it commits or cancels.
    if (drag.current) return;
    const columns = Math.max(
      1,
      getComputedStyle(gridRef.current).gridTemplateColumns.split(" ").filter(Boolean).length,
    );
    const offset = { previous: -1, next: 1, up: -columns, down: columns }[step];
    const next = moveItem(orderRef.current, id, orderRef.current.indexOf(id) + offset);
    reorder(next);
    save(next);
    announceMove(id, next);
  };

  const draggingApp = draggingID ? appsByID.get(draggingID) : undefined;

  return (
    <>
      <section
        ref={gridRef}
        style={phone ? undefined : cellStyle}
        className={`${styles.desktopGrid} ${draggingID ? styles.reordering : ""}`}
        aria-label="桌面应用"
        aria-describedby="desktop-reorder-hint"
        onClickCapture={(event) => {
          if (!suppressClick.current) return;
          suppressClick.current = false;
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        {order.map((id) => {
          const app = appsByID.get(id);
          if (!app) return null;
          return (
            // The slot takes the arrow keys and drags of the icon button inside it, to rearrange the icons.
            // oxlint-disable-next-line jsx-a11y/no-static-element-interactions
            <div
              key={id}
              ref={(slot) => {
                if (slot) slots.current.set(id, slot);
                else slots.current.delete(id);
              }}
              className={`${styles.desktopSlot} ${draggingID === id ? styles.dragging : ""}`}
              title={app.disabled ? `${app.label} · 规划中` : app.note ? `${app.label} · ${app.note}` : app.label}
              onPointerDown={(event) => beginPointer(event, id)}
              onKeyDown={(event) => moveWithKeyboard(event, id)}
            >
              <button
                className={`${styles.desktopShortcut} ${app.active ? styles.running : ""} ${app.unavailable ? styles.unavailable : ""}`}
                aria-label={app.ariaLabel}
                aria-disabled={app.unavailable && !app.onClick ? true : undefined}
                disabled={app.disabled}
                onClick={(event) => {
                  if (!app.onClick) return;
                  ignoreRestOfClicks(event);
                  app.onClick();
                }}
              >
                <ShortcutContents app={app} />
              </button>
            </div>
          );
        })}
        <p id="desktop-reorder-hint" className="sr-only">
          拖动图标，或按 Alt 加方向键，可以调整图标顺序
        </p>
        <p className="sr-only" aria-live="polite">
          {announcement}
        </p>
      </section>
      {draggingApp &&
        dragging &&
        createPortal(
          <div
            ref={previewRef}
            className={styles.desktopDragPreview}
            style={{ ...(!phone && cellStyle), width: dragging.width, height: dragging.height }}
            aria-hidden="true"
          >
            <div className={`${styles.desktopShortcut} ${draggingApp.active ? styles.running : ""}`}>
              <ShortcutContents app={draggingApp} />
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

function ShortcutContents({ app }: { app: DesktopApp }) {
  return (
    <>
      <span className={`${styles.desktopIcon} ${styles[`icon-${app.tone}`] ?? ""}`}>{app.icon}</span>
      <span>{app.label}</span>
      {app.disabled ? <small>规划中</small> : app.note && <small>{app.note}</small>}
    </>
  );
}

// Grid cells keep their positions while items move between them, so the
// nearest cell centre to the pointer is the drop index.
function nearestIndex(
  grid: HTMLElement,
  slots: (HTMLDivElement | undefined)[],
  clientX: number,
  clientY: number,
): number {
  const box = grid.getBoundingClientRect();
  const x = clientX - box.left + grid.scrollLeft;
  const y = clientY - box.top + grid.scrollTop;
  let best = 0;
  let bestDistance = Infinity;
  slots.forEach((slot, index) => {
    if (!slot) return;
    const distance = Math.hypot(slot.offsetLeft + slot.offsetWidth / 2 - x, slot.offsetTop + slot.offsetHeight / 2 - y);
    if (distance < bestDistance) {
      best = index;
      bestDistance = distance;
    }
  });
  return best;
}
