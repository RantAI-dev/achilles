// Shared helper to unpack a remark-gfm task list item (`<li><input type="checkbox" /> ...</li>`)
// for both MarkdownView and the editor's Markdown parser without importing TipTap.
import React from 'react';

const NBSP = '\u00a0';

export function isSoleNbsp(children: React.ReactNode): boolean {
  if (children === NBSP) return true;
  if (Array.isArray(children) && children.length === 1 && children[0] === NBSP) return true;
  return false;
}

function stripLeadingCheckbox(
  list: React.ReactNode[],
): { checked: boolean; stripped: React.ReactNode[] } | null {
  const first = list[0];
  if (
    React.isValidElement<{ type?: string; checked?: boolean; defaultChecked?: boolean }>(first) &&
    first.type === 'input' &&
    first.props.type === 'checkbox'
  ) {
    const checked = Boolean(first.props.checked ?? first.props.defaultChecked);
    const rest = list.slice(1);
    if (typeof rest[0] === 'string') {
      const trimmed = rest[0].replace(/^ /, '');
      if (trimmed.length === 0) rest.shift();
      else rest[0] = trimmed;
    }
    return { checked, stripped: rest };
  }
  return null;
}

/**
 * Extracts the checked state and strips the leading `<input type="checkbox">` + single space from
 * either a tight (`<li><input/> text</li>`) or loose (`<li><p><input/> text</p>...</li>`) GFM task item.
 */
export function unpackTaskListItem(
  children: React.ReactNode,
  paragraphComponent: unknown,
  options: { emptyNbsp?: boolean } = {},
): { checked: boolean; rest: React.ReactNode[] } | null {
  const items = React.Children.toArray(children);
  if (items.length === 0) return null;

  const direct = stripLeadingCheckbox(items);
  if (direct) return { checked: direct.checked, rest: direct.stripped };

  const firstIdx = items.findIndex((item) => !(typeof item === 'string' && item.trim() === ''));
  const firstEl = firstIdx >= 0 ? items[firstIdx] : null;
  if (
    React.isValidElement<{ children?: React.ReactNode }>(firstEl) &&
    (firstEl.type === 'p' || firstEl.type === paragraphComponent)
  ) {
    const nested = stripLeadingCheckbox(React.Children.toArray(firstEl.props.children));
    if (nested) {
      const next = [...items];
      const content = options.emptyNbsp && isSoleNbsp(nested.stripped) ? null : nested.stripped;
      next[firstIdx] = React.createElement('p', { key: firstEl.key ?? 'task-p' }, content);
      return { checked: nested.checked, rest: next };
    }
  }
  return null;
}
