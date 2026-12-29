import {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
  RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

type Side = "left" | "right";
// usePaneWidths sizes the folder tree and the details pane beside the file
// list, by dragging their separators or with the arrow keys; the list keeps
// room for itself. A drag ends when the window is hidden.
export function usePaneWidths(managerRef: RefObject<HTMLDivElement | null>, windowShown: boolean) {
  const [paneWidths, setPaneWidths] = useState({ left: 205, right: 238 });
  const endDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => endDrag.current?.(), [windowShown]);

  const setPaneWidth = useCallback(
    (side: Side, value: number) => {
      setPaneWidths((current) => {
        const total = managerRef.current?.clientWidth ?? 900;
        const opposite = side === "left" ? current.right : current.left;
        const minimum = side === "left" ? 145 : 175;
        const maximum = Math.max(minimum, total - opposite - 295);
        return { ...current, [side]: Math.round(Math.min(maximum, Math.max(minimum, value))) };
      });
    },
    [managerRef],
  );
  const beginPaneResize = (side: Side, event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || endDrag.current) return;
    event.preventDefault();
    event.currentTarget.focus();
    // Over the PDF in the details pane the moves and the release would go to its frame.
    event.currentTarget.setPointerCapture(event.pointerId);
    const { clientX: startX, pointerId } = event;
    const startWidth = paneWidths[side];
    const move = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      const delta = moveEvent.clientX - startX;
      setPaneWidth(side, startWidth + (side === "left" ? delta : -delta));
    };
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stopPointer);
      window.removeEventListener("pointercancel", stopPointer);
      window.removeEventListener("blur", stop);
      endDrag.current = null;
    };
    const stopPointer = (endEvent: PointerEvent) => {
      if (endEvent.pointerId === pointerId) stop();
    };

    endDrag.current = stop;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stopPointer);
    window.addEventListener("pointercancel", stopPointer);
    window.addEventListener("blur", stop);
  };
  const resizePaneWithKeyboard = (side: Side, event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const delta = event.key === "ArrowRight" ? 12 : -12;
    setPaneWidth(side, paneWidths[side] + (side === "left" ? delta : -delta));
  };
  return {
    style: {
      "--file-left-pane": `${paneWidths.left}px`,
      "--file-right-pane": `${paneWidths.right}px`,
    } as CSSProperties,
    resizer: (side: Side) => ({
      onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => beginPaneResize(side, event),
      onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => resizePaneWithKeyboard(side, event),
    }),
  };
}
