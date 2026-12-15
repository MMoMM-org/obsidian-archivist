// Focus capture for modals — remembers the element that had focus when a
// modal opened so it can be refocused on close (WCAG 2.4.3).
//
// In a popout window the focused element belongs to another realm, where the
// main window's `instanceof HTMLElement` is false and focus would silently not
// be restored (#114). The check therefore uses the HTMLElement constructor of
// the element's own window. Obsidian's `Node#instanceOf` did the same but is
// deprecated since 1.16.0, and plain `instanceof` is only cross-window from
// 1.16.0 on — once minAppVersion reaches 1.16.0 this can become a plain
// `instanceof` (#199).

/** The document's focused element when it is an HTMLElement, else null. */
export function captureFocus(doc: Document): HTMLElement | null {
  const el = doc.activeElement;
  const win = el?.ownerDocument.defaultView;
  return win && el instanceof win.HTMLElement ? el : null;
}
