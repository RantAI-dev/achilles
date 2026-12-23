import { describe, expect, test } from 'bun:test';
import * as Y from 'yjs';
import { ManualClock } from '../../../../../lib/docSync/__tests__/support/clock';
import { cursorState, readCursor, sameCursor, type CaretCursor } from '../cursorState';
import { createCaretSender } from '../sender';

const doc = new Y.Doc();
const text = new Y.XmlText();
doc.getXmlFragment('default').insert(0, [text]);
text.insert(0, 'Shared plan');

const at = (index: number): CaretCursor => {
  const position = Y.createRelativePositionFromTypeIndex(text, index, -1);
  return { anchor: position, head: position };
};

/** A session that keeps what it was given, and a page that the test hides. */
function setup() {
  const clock = new ManualClock();
  const sent: (Record<string, unknown> | null)[] = [];
  const page = { visible: true };
  const sender = createCaretSender({
    send: (state) => sent.push(state),
    clock,
    visible: () => page.visible,
  });
  const advance = (ms: number) => {
    clock.time += ms;
    while (clock.runDue());
  };
  /** What the session got, each state as the index in the text, null for a clear. */
  const places = () =>
    sent.map((state) => {
      if (state === null) return null;
      // As it arrives: the wire is JSON.
      const cursor = readCursor(JSON.parse(JSON.stringify(state)))!;
      return [1, 2, 3].find((index) => sameCursor(cursor, at(index)));
    });
  return { sender, sent, page, advance, places };
}

const here = (index: number) => () => at(index);

describe('what this person sends', () => {
  test('the caret, when the selection changes, and not again while it stays', () => {
    const { sender, sent, places } = setup();
    sender.update(true, here(1));
    sender.update(true, here(1));
    sender.update(true, here(2));
    expect(places()).toEqual([1, 2]);
    expect(JSON.stringify(sent[0])).toBe(JSON.stringify(cursorState(at(1))));
  });

  test('nothing for a person who never put the caret in the text', () => {
    const { sender, sent, advance } = setup();
    sender.update(false, here(1));
    advance(60_000);
    sender.destroy();
    expect(sent).toEqual([]);

    const other = setup();
    other.sender.update(true, here(1));
    expect(other.sent.length).toBe(1);
  });

  test('after the focus is gone the caret stays 30 s, then the state is cleared', () => {
    const { sender, advance, places } = setup();
    sender.update(true, here(1));
    sender.update(false, here(1));
    advance(20_000);
    // Another look without the focus does not start the time again.
    sender.update(false, here(1));
    advance(9_999);
    expect(places()).toEqual([1]);
    advance(1);
    expect(places()).toEqual([1, null]);
    advance(60_000);
    sender.update(false, here(2));
    expect(places()).toEqual([1, null]);
    sender.update(true, here(1));
    expect(places()).toEqual([1, null, 1]);
  });

  test('a focus within the 30 s keeps the caret', () => {
    const { sender, advance, places } = setup();
    sender.update(true, here(1));
    sender.update(false, here(1));
    advance(29_000);
    sender.update(true, here(1));
    advance(60_000);
    expect(places()).toEqual([1]);
  });

  test('a caret that is held still follows its text', () => {
    const { sender, places } = setup();
    sender.update(true, here(1));
    sender.update(false, here(2));
    expect(places()).toEqual([1, 2]);
  });

  test('a hidden page clears at once, and the focus sends again', () => {
    const { sender, page, advance, places } = setup();
    sender.update(true, here(1));
    page.visible = false;
    sender.update(true, here(1));
    expect(places()).toEqual([1, null]);
    sender.update(true, here(2));
    advance(60_000);
    expect(places()).toEqual([1, null]);
    page.visible = true;
    sender.update(true, here(2));
    expect(places()).toEqual([1, null, 2]);
  });

  test('positions that cannot be told clear the caret', () => {
    const { sender, places } = setup();
    sender.update(true, here(1));
    sender.update(true, () => null);
    expect(places()).toEqual([1, null]);
  });

  test('destroy clears once and nothing follows it', () => {
    const { sender, advance, places } = setup();
    sender.update(true, here(1));
    sender.update(false, here(1));
    sender.destroy();
    expect(places()).toEqual([1, null]);
    sender.update(true, here(2));
    advance(60_000);
    expect(places()).toEqual([1, null]);
  });
});
