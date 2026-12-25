// The film page's shortcuts (页面级): bound while the page is there, and
// heard only while 剪辑中心 is the desktop's focused window, so a key meant
// for another window never edits the film. They listen on the document,
// not the page: after a click, focus may have left the page for the body,
// as when the button clicked was greyed while its edit was made. A key
// pressed elsewhere on the desktop (the companion, a desktop dialog) or
// typed into a text field is not the film's.
import { type RefObject, useEffect, useEffectEvent, useRef } from "react";

import { focusedWindow } from "../../../desktop/focusedWindow";
import { WINDOW_ID } from "../../../desktop/windowSnapshot";

const typing = (target: EventTarget | null) =>
  target instanceof HTMLInputElement ||
  target instanceof HTMLTextAreaElement ||
  target instanceof HTMLSelectElement ||
  (target instanceof HTMLElement && target.isContentEditable);

// Controls whose own key is the space bar (WAI-ARIA): a tab, a checkbox, a
// radio, a switch, a menu item, an option. Radix renders its Tabs,
// Checkbox, RadioGroup and Switch as buttons with these roles, and
// Checkbox and RadioGroup take Enter away, so taking the space bar too
// would leave them no key at all.
const SPACE_ROLES = ["tab", "checkbox", "radio", "switch", "menuitem", "menuitemcheckbox", "menuitemradio", "option"]
  .map((role) => `[role="${role}"]`)
  .join(", ");
const spaceIsTheirs = (target: EventTarget | null) => target instanceof Element && target.matches(SPACE_ROLES);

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

// The film's keys: Ctrl+Z (⌘Z) undoes, Ctrl+Shift+Z and Ctrl+Y (⌘⇧Z, ⌘Y)
// redo (M6-5); the space bar plays and pauses, a focused button's too, so
// after a click on the play button it does not click it again (M6-1), and
// a focused shot card is not clicked (M6-2), but not a control whose own
// key it is (a tab, a checkbox: SPACE_ROLES); Esc takes the selection away
// (M6-2).
interface Keys {
  undo?: () => void;
  redo?: () => void;
  playPause?: () => void;
  deselect?: () => void;
}

const plain = (event: KeyboardEvent) => !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;

function actionOf(event: KeyboardEvent, keys: Keys): (() => void) | undefined {
  const command = (event.ctrlKey || event.metaKey) && !event.altKey;
  const key = event.key.toLowerCase();
  if (command && key === "z") return event.shiftKey ? keys.redo : keys.undo;
  if (command && !event.shiftKey && key === "y") return keys.redo;
  if (event.key === " " && plain(event)) return keys.playPause;
  if (event.key === "Escape" && plain(event)) return keys.deselect;
  return undefined;
}

export function useShortcuts(page: RefObject<HTMLElement | null>, keys: Keys) {
  // The space bar taken: its release must not click the focused button.
  const spaceTaken = useRef(false);
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const action = actionOf(event, keys);
    if (!action) return;
    // A key something in the page already took (a field's own undo, say) is not the film's too.
    if (event.defaultPrevented) return;
    const frame = page.current?.closest(`[${WINDOW_ID}]`);
    // Inside a desktop window, only the focused one; a page on its own, as in a test, always.
    if (frame && focusedWindow()?.id !== frame.getAttribute(WINDOW_ID)) return;
    if (!pressedHere(event.target, frame ?? page.current) || typing(event.target) || dialogOpen(frame)) return;
    if (event.key === " " && spaceIsTheirs(event.target)) return;
    event.preventDefault();
    if (event.key === " ") spaceTaken.current = true;
    // Held down, the space bar plays or pauses once.
    if (!event.repeat) action();
  });
  const onKeyUp = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== " " || !spaceTaken.current) return;
    spaceTaken.current = false;
    event.preventDefault();
  });
  useEffect(() => {
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("keyup", onKeyUp);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("keyup", onKeyUp);
    };
  }, []);
}
