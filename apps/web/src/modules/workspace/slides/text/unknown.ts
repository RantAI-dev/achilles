// Whether a body holds what this editor does not know. The binding tells an unknown element or mark;
// an unknown attribute it would drop, for everybody, with the next change of its paragraph.
import * as Y from 'yjs';
import { MARKS, PARAGRAPH_ATTRS } from './bodyRules';

const known = (keys: object, allowed: readonly string[]) => Object.keys(keys).every((key) => allowed.includes(key));
const ATTRS = Object.keys(PARAGRAPH_ATTRS);

function knownChild(child: unknown): boolean {
  if (child instanceof Y.XmlText) {
    return (child.toDelta() as { insert: unknown; attributes?: Record<string, unknown> }[]).every(
      ({ insert, attributes }) =>
        typeof insert === 'string' &&
        Object.entries(attributes ?? {}).every(
          ([name, value]) => Object.hasOwn(MARKS, name) && typeof value === 'object' && value !== null && known(value, MARKS[name].keys),
        ),
    );
  }
  return (
    child instanceof Y.XmlElement &&
    (child.nodeName === 'hardBreak' || child.nodeName === 'slideNumber') &&
    child.length === 0 &&
    known(child.getAttributes(), [])
  );
}

export const allKnown = (body: Y.XmlFragment): boolean =>
  body
    .toArray()
    .every((node) => node instanceof Y.XmlElement && node.nodeName === 'paragraph' && known(node.getAttributes(), ATTRS) && node.toArray().every(knownChild));
