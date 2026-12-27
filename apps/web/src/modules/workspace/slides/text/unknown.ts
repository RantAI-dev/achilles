// Whether a body holds what this editor does not know. The binding tells an unknown element or mark;
// an unknown attribute it would drop, for everybody, with the next change of its paragraph. A value
// that the rules refuse may be one that a newer version knows.
import * as Y from 'yjs';
import { cleanBodyAttrs, MARKS, PARAGRAPH_ATTRS } from './bodyRules';

const knownAttrs = (attrs: Record<string, unknown>) =>
  Object.keys(attrs).every((name) => Object.hasOwn(PARAGRAPH_ATTRS, name)) && cleanBodyAttrs('paragraph', attrs) === attrs;

function knownChild(child: unknown): boolean {
  if (child instanceof Y.XmlText) {
    return (child.toDelta() as { insert: unknown; attributes?: Record<string, unknown> }[]).every(
      ({ insert, attributes }) =>
        typeof insert === 'string' &&
        Object.entries(attributes ?? {}).every(([name, value]) => Object.hasOwn(MARKS, name) && MARKS[name].allows(value as Record<string, unknown>)),
    );
  }
  return (
    child instanceof Y.XmlElement &&
    (child.nodeName === 'hardBreak' || child.nodeName === 'slideNumber') &&
    child.length === 0 &&
    Object.keys(child.getAttributes()).length === 0
  );
}

export const allKnown = (body: Y.XmlFragment): boolean =>
  body
    .toArray()
    .every((node) => node instanceof Y.XmlElement && node.nodeName === 'paragraph' && knownAttrs(node.getAttributes()) && node.toArray().every(knownChild));
