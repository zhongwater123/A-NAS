// The film page's shortcuts (页面级): bound while the page is there, and
// heard only while 剪辑中心 is the desktop's focused window, so a key meant
// for another window never edits the film. They listen on the document,
// not the page: after a click, focus may have left the page for the body,
// as when the button clicked was greyed while its edit was made. A key
// pressed elsewhere on the desktop (the companion, a desktop dialog) or
// typed into a text field is not the film's.
import { type RefObject, useEffect, useEffectEvent } from "react";

import { focusedWindow } from "../../desktop/focusedWindow";
import { WINDOW_ID } from "../../desktop/windowSnapshot";

const typing = (target: EventTarget | null) =>
  target instanceof HTMLInputElement ||
  target instanceof HTMLTextAreaElement ||
  target instanceof HTMLSelectElement ||
  (target instanceof HTMLElement && target.isContentEditable);

// pressedHere is whether the key was pressed in the window (the page, on its
// own), or with focus on nothing, as after a click on a button that greyed.
const pressedHere = (target: EventTarget | null, scope?: Element | null) =>
  target === document.body || (target instanceof Node && !!scope?.contains(target));

// A dialog open in the window or over the desktop (a confirmation, 问题反馈)
// has the keys: the film behind it is not changed. The windows themselves
// are dialogs too, and other windows' dialogs are theirs.
const DIALOGS = `[role="dialog"]:not([${WINDOW_ID}]), [role="alertdialog"]:not([${WINDOW_ID}])`;
const dialogOpen = (frame?: Element | null) =>
  Array.from(document.querySelectorAll(DIALOGS)).some((dialog) => {
    const owner = dialog.closest(`[${WINDOW_ID}]`);
    return owner === null || owner === frame;
  });

export function useShortcuts(page: RefObject<HTMLElement | null>, keys: { undo: () => void }) {
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (!((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === "z")) return;
    // A key something in the page already took (a field's own undo, say) is not the film's too.
    if (event.defaultPrevented) return;
    const frame = page.current?.closest(`[${WINDOW_ID}]`);
    // Inside a desktop window, only the focused one; a page on its own, as in a test, always.
    if (frame && focusedWindow()?.id !== frame.getAttribute(WINDOW_ID)) return;
    if (!pressedHere(event.target, frame ?? page.current) || typing(event.target) || dialogOpen(frame)) return;
    event.preventDefault();
    keys.undo();
  });
  useEffect(() => {
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
}
