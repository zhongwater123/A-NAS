import { type PointerEvent as ReactPointerEvent, useEffect, useLayoutEffect, useRef, useState } from "react";

type Point = { x: number; y: number };
type Stroke = { ids: Set<string>; selected: boolean };
const coordinate = ({ clientX: x, clientY: y }: PointerEvent) => ({ x, y });

// Intersection of the pointer segment with both axes of the thumbnail.
// This visits narrow cards between events but never fills a bounding box.
function touches(a: Point, b: Point, rect: DOMRect) {
  let first = 0;
  let last = 1;
  function within(start: number, end: number, min: number, max: number) {
    if (start === end) return start >= min && start <= max;
    const low = (min - start) / (end - start);
    const high = (max - start) / (end - start);
    first = Math.max(first, Math.min(low, high));
    last = Math.min(last, Math.max(low, high));
    return first <= last;
  }
  return within(a.x, b.x, rect.left, rect.right) && within(a.y, b.y, rect.top, rect.bottom);
}

// A stroke is a local preview until pointerup. Escape, a lost pointer or
// leaving the window discards it without any server-side undo.
export function useBrush(commit: (stroke: Stroke) => void) {
  const area = useRef<HTMLDivElement>(null);
  const cancel = useRef<() => void>(undefined);
  const skipClick = useRef(false);
  const [preview, setPreview] = useState<Stroke>();
  // Import can finish while the pointer is down. Save against the latest
  // set of ready files, including ones that became selectable mid-stroke.
  const saveSelection = useRef(commit);
  useLayoutEffect(() => {
    saveSelection.current = commit;
  }, [commit]);
  useEffect(() => () => cancel.current?.(), []);
  const begin = (e: ReactPointerEvent<HTMLInputElement>) => {
    skipClick.current = false;
    const list = area.current;
    if (!list || e.button !== 0 || e.pointerType !== "mouse" || !e.isPrimary || e.currentTarget.disabled) return;
    const id = e.currentTarget.dataset.clip;
    if (!id) return;
    cancel.current?.();
    const pointer = e.pointerId;
    const selected = !e.currentTarget.checked;
    const ids = new Set([id]);
    const origin = coordinate(e.nativeEvent);
    let previous = origin;
    let scrolling = 0;
    let moving = false;
    const controller = new AbortController();
    const options = { signal: controller.signal };
    const mark = (point: Point) => {
      const box = list.getBoundingClientRect();
      const before = ids.size;
      const edge = (p: Point) => ({ x: p.x, y: Math.max(box.top, Math.min(box.bottom, p.y)) });
      const from = edge(previous),
        to = edge(point);
      for (const node of list.querySelectorAll<HTMLInputElement>("[data-clip]:enabled")) {
        const clip = node.dataset.clip;
        if (!clip || ids.has(clip)) continue;
        const rect = node.getBoundingClientRect();
        if (rect.top < box.bottom && rect.bottom > box.top && touches(from, to, rect)) ids.add(clip);
      }
      if (!moving || ids.size !== before) setPreview({ selected, ids: new Set(ids) });
      previous = point;
      moving = true;
    };
    const scroll = () => {
      scrolling = 0;
      const rect = list.getBoundingClientRect();
      if (previous.x < rect.left || previous.x > rect.right) return;
      const intoTop = rect.top + 28 - previous.y;
      const intoBottom = previous.y - (rect.bottom - 28);
      const distance = Math.max(intoTop, intoBottom);
      if (distance <= 0) return;
      const speed = (intoTop > intoBottom ? -1 : 1) * Math.min(28, Math.ceil(distance / 3));
      const before = list.scrollTop;
      list.scrollTop += speed;
      if (list.scrollTop === before) return;
      const point = previous;
      previous = { x: point.x, y: Math.max(rect.top, Math.min(rect.bottom, point.y)) - (list.scrollTop - before) };
      mark(point);
      scrolling = requestAnimationFrame(scroll);
    };
    const move = (event: PointerEvent) => {
      if (event.pointerId !== pointer) return;
      const next = coordinate(event);
      if (!moving && Math.hypot(next.x - origin.x, next.y - origin.y) < 5) return;
      mark(next);
      if (!scrolling) scrolling = requestAnimationFrame(scroll);
    };
    const finish = (save: boolean) => {
      controller.abort();
      cancelAnimationFrame(scrolling);
      cancel.current = undefined;
      skipClick.current = moving || !save;
      if (moving) {
        setPreview(undefined);
        if (save) saveSelection.current({ selected, ids });
      }
    };
    const abort = () => finish(false);
    cancel.current = abort;
    window.addEventListener("pointermove", move, options);
    window.addEventListener(
      "pointerup",
      (event) => {
        if (event.pointerId !== pointer) return;
        move(event);
        finish(true);
      },
      options,
    );
    window.addEventListener("pointercancel", abort, options);
    window.addEventListener("blur", abort, options);
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          abort();
        }
      },
      { ...options, capture: true },
    );
  };
  return { area, preview, begin, skipClick: () => skipClick.current };
}
