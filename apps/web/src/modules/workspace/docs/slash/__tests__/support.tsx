// The Docs screen with the parts that show a list, typed into as a person does.
import { act, fireEvent, screen, within } from '@testing-library/react';
import type * as Y from 'yjs';
import { type as typeKeys } from '../../editor/__tests__/helpers';
import {
  cleanUp as cleanUpParts,
  editor,
  openCommented,
  textbox,
  withCommentsPart,
} from '../../comments/__tests__/support';
import { DOC_PARTS } from '../../docParts';
import type { DocPart } from '../../editor/parts';
import { mentionsPart } from '../../mentions/mentionsPart';
import { slashPart } from '../slashPart';

export { editor, textbox };

export const addPart = (part: DocPart) => void (DOC_PARTS as DocPart[]).push(part);

export function setUp(): void {
  withCommentsPart();
  addPart(mentionsPart);
  addPart(slashPart);
}
export const cleanUp = cleanUpParts;

export const listbox = () => screen.queryByRole('listbox', { name: 'Commands' });
export const closed = () => listbox() === null;
export const options = () =>
  closed() ? [] : within(listbox()!).queryAllByRole('option').map((option) => option.textContent);
export const chosen = () => listbox()!.querySelector<HTMLElement>('[aria-selected="true"]')!;
export const key = (name: string, init: Partial<KeyboardEventInit> = {}) =>
  act(() => void fireEvent.keyDown(textbox(), { key: name, ...init }));
export const write = (value: string) => act(() => typeKeys(editor(), value));
export const newLine = () => act(() => void editor().chain().focus('end').splitBlock().run());
export const wait = (ms = 100) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
export const compose = (type: 'compositionstart' | 'compositionend') =>
  act(() => void textbox().dispatchEvent(new CompositionEvent(type)));

/** The blocks as `type:text`, a heading with its level. */
export function blocks(): string[] {
  const found: string[] = [];
  editor().state.doc.forEach((node) => {
    const level = node.type.name === 'heading' ? node.attrs.level : '';
    found.push(`${node.type.name}${level}:${node.textContent}`);
  });
  return found;
}

export const lastBlock = () => blocks().at(-1);

/** The screen, with the caret on a new empty line at the end. */
export async function opened(options_: Parameters<typeof openCommented>[0] = {}) {
  const doc = await openCommented(options_);
  newLine();
  await doc.settle();
  return doc;
}

/** The text of one block as the server holds it, for a change by somebody else. */
export const sharedText = (fragment: Y.XmlFragment, index: number) =>
  (fragment.get(index) as Y.XmlElement).get(0) as Y.XmlText;
