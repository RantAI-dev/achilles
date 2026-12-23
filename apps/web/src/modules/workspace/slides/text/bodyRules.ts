// What the server takes in a text body (docs/slides.md, "Text body"). Anything else is repaired
// before it is written.
import { color, fontSize, link, PARAGRAPH_RULES } from '../model/styleValues';
import { font, only, whole } from '../model/values';

type Attrs = Readonly<Record<string, unknown>>;

export const PARAGRAPH_ATTRS: Readonly<Record<string, (value: unknown) => unknown>> = {
  align: PARAGRAPH_RULES.align,
  level: (value) => whole(value, 0, 8),
  list: PARAGRAPH_RULES.list,
  bullet: PARAGRAPH_RULES.bullet,
  numbering: PARAGRAPH_RULES.numbering,
  start: (value) => whole(value, 1, 32_767),
  indent: PARAGRAPH_RULES.indent,
  hanging: PARAGRAPH_RULES.hanging,
  lineSpacing: PARAGRAPH_RULES.lineSpacing,
  spaceBefore: PARAGRAPH_RULES.spaceBefore,
  spaceAfter: PARAGRAPH_RULES.spaceAfter,
};

const toggle = (attrs: Attrs) => {
  const map = only(attrs, ['off']);
  return !!map && (map.off === undefined || typeof map.off === 'boolean');
};
const holds = (rule: (value: unknown) => unknown) => (attrs: Attrs) => {
  const map = only(attrs, ['value']);
  return !!map && rule(map.value) !== null;
};

/** The keys of each mark, and whether the server takes its value. */
export const MARKS: Readonly<Record<string, { keys: readonly string[]; allows: (attrs: Attrs) => boolean }>> = {
  bold: { keys: ['off'], allows: toggle },
  italic: { keys: ['off'], allows: toggle },
  underline: { keys: ['off'], allows: toggle },
  strike: { keys: ['off'], allows: toggle },
  link: { keys: ['href', 'page'], allows: (attrs) => link(attrs) !== null },
  color: { keys: ['value'], allows: holds(color) },
  size: { keys: ['value'], allows: holds(fontSize) },
  font: { keys: ['value'], allows: holds(font) },
};

/** `attrs` itself when all are allowed, else with the wrong ones gone; `null` for a mark that has to go. */
export function cleanBodyAttrs(type: string, attrs: Attrs): Attrs | null {
  const mark = Object.hasOwn(MARKS, type) ? MARKS[type] : undefined;
  if (mark) return mark.allows(attrs) ? attrs : null;
  if (type !== 'paragraph') return attrs;
  let out: Attrs = attrs;
  for (const [name, rule] of Object.entries(PARAGRAPH_ATTRS)) {
    const value = attrs[name] ?? null;
    const next = value === null ? null : rule(value);
    if (next !== value) out = { ...out, [name]: next };
  }
  return out;
}
