/* Gives another window of the app the look of this one, and goes on giving it. */

const SHEETS = 'link[rel~="stylesheet"], style';

function sameAttributes(from: Element, to: Element): void {
  for (const { name } of [...to.attributes]) if (!from.hasAttribute(name)) to.removeAttribute(name);
  for (const { name, value } of [...from.attributes]) {
    // The other window was opened empty: an address of this page means nothing there.
    const wanted = name === 'href' ? new URL(value, from.baseURI).href : value;
    if (to.getAttribute(name) !== wanted) to.setAttribute(name, wanted);
  }
}

export function mirrorStyles(from: Document, to: Document): () => void {
  const copies = new Map<Element, Element>();
  const adopted = to.createElement('style');

  const copy = () => {
    sameAttributes(from.documentElement, to.documentElement);
    const sources = [...from.querySelectorAll(SHEETS)];
    for (const [source, made] of copies) {
      if (sources.includes(source)) continue;
      made.remove();
      copies.delete(source);
    }
    let last: Element | null = null;
    for (const source of sources) {
      const made: Element = copies.get(source) ?? to.createElement(source.localName);
      copies.set(source, made);
      sameAttributes(source, made);
      if (made.textContent !== source.textContent) made.textContent = source.textContent;
      // Moved only when out of place: a moved link loads again.
      const place: ChildNode | null = last ? last.nextSibling : to.head.firstChild;
      if (place !== made) to.head.insertBefore(made, place);
      last = made;
    }
    // Adopted sheets cannot be shared between documents, so their rules are written out.
    const rules = [...(from.adoptedStyleSheets ?? [])].flatMap((sheet) => [...sheet.cssRules].map((rule) => rule.cssText)).join('\n');
    if (adopted.textContent !== rules) adopted.textContent = rules;
    if (to.head.lastChild !== adopted) to.head.append(adopted);
  };

  copy();
  const watch = new MutationObserver(copy);
  watch.observe(from.documentElement, { attributes: true });
  watch.observe(from.head, { childList: true, subtree: true, characterData: true, attributes: true });
  return () => watch.disconnect();
}
