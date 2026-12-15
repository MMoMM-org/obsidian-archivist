// #114 — modal focus capture must accept a focused element from another
// window (popout realm), where the main window's `instanceof HTMLElement`
// is false.

import { describe, expect, it } from 'vitest';
import { captureFocus } from '../../src/ui/focus';

/** A window realm with its own HTMLElement / SVGElement constructors. */
function fakeRealm() {
  class HTMLElement {}
  class SVGElement {}
  const doc = {} as { defaultView: unknown };
  doc.defaultView = { HTMLElement, SVGElement };
  /** An element created in this realm, owned by its document. */
  const make = (Ctor: new () => object): Element =>
    Object.assign(new Ctor(), { ownerDocument: doc }) as unknown as Element;
  return { HTMLElement, SVGElement, make };
}

function docWith(active: Element | null): Document {
  return { activeElement: active } as unknown as Document;
}

describe('captureFocus', () => {
  it('captures an HTMLElement from another window', () => {
    const popout = fakeRealm();
    const el = popout.make(popout.HTMLElement);
    expect(el instanceof fakeRealm().HTMLElement).toBe(false); // what a main-window check sees
    expect(captureFocus(docWith(el))).toBe(el);
  });

  it('returns null for a focused non-HTML element (e.g. SVG)', () => {
    const popout = fakeRealm();
    expect(captureFocus(docWith(popout.make(popout.SVGElement)))).toBeNull();
  });

  it('returns null when nothing has focus', () => {
    expect(captureFocus(docWith(null))).toBeNull();
  });

  it('returns null when the element has no window (detached document)', () => {
    const el = { ownerDocument: { defaultView: null } } as unknown as Element;
    expect(captureFocus(docWith(el))).toBeNull();
  });
});
