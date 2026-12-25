// The web desktop as a picture, drawn by the page itself rather than asking for
// screen capture, which browsers allow only over HTTPS while the LAN entry is
// plain HTTP. 问题反馈 attaches it to a report; VNAS looks at it (the desktop
// server's look tool). The renderer loads on first use.

/**
 * Draws what the browser window shows: the desktop with its windows, and the
 * menus, previews and notices laid over it. Elements `leaveOut` names are not
 * drawn, nor anything inside them; `maxEdge` bounds the picture's longer side.
 * An element marked data-picture-blank, such as an e-ink screen's token, is a
 * grey block of its own size in every picture (blankSecret).
 */
export async function drawDesktop({
  leaveOut,
  maxEdge,
}: {
  leaveOut(element: Element): boolean;
  maxEdge?: number;
}): Promise<HTMLCanvasElement> {
  const view = { width: window.innerWidth, height: window.innerHeight };
  const sharp = Math.min(window.devicePixelRatio || 1, 2);
  const { domToCanvas } = await import("modern-screenshot");
  return domToCanvas(document.body, {
    width: view.width,
    height: view.height,
    scale: maxEdge ? Math.min(sharp, maxEdge / Math.max(view.width, view.height)) : sharp,
    // The drawn copy of <body> would take the browser's default 8 px margin
    // and shift the whole desktop; the page itself has none.
    style: { margin: "0" },
    // What lies wholly outside the window cannot show; leaving it out keeps a
    // folder of thousands of files from stalling the page.
    filter: (node) => !(node instanceof Element) || (!leaveOut(node) && onScreen(node, view)),
    onCloneEachNode: blankSecret,
    features: { restoreScrollPosition: true },
  });
}

/** Marks what no picture of the page shows: a secret meant for a person, not for VNAS or a report. */
export const PICTURE_BLANK = "data-picture-blank";

/**
 * Empties the drawn copy of an element marked PICTURE_BLANK into a grey block:
 * its words, value and children go, its size stays. The copy has its styles
 * and children by then, and may belong to another document, so it is told by
 * its node type rather than instanceof.
 */
export function blankSecret(cloned: Node): void {
  if (cloned.nodeType !== Node.ELEMENT_NODE || !(cloned as Element).hasAttribute(PICTURE_BLANK)) return;
  const element = cloned as HTMLElement;
  if ("value" in element) (element as HTMLTextAreaElement).value = "";
  // The copy of a text field is drawn from this attribute, not from its value.
  element.removeAttribute("value");
  element.replaceChildren();
  element.setAttribute("placeholder", "");
  element.style.setProperty("color", "transparent", "important");
  element.style.setProperty("background", "#9e9e9e", "important");
}

/** Whether any of the element shows in the window; a boxless one may hold children that do. */
export function onScreen(element: Element, view: { width: number; height: number }): boolean {
  const { top, left, bottom, right, width, height } = element.getBoundingClientRect();
  return (!width && !height) || (bottom > 0 && right > 0 && top < view.height && left < view.width);
}
