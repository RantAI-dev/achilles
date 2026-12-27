// The `/` menu over the text.
import React, { useEffect, useId, useMemo, useRef } from 'react';
import type { DocPartProps } from '../editor/parts';
import { useMarked, useNamedOnText, useSuggestion } from '../suggest/listHooks';
import { listKey } from '../suggest/listKey';
import { useListPlace } from '../suggest/useListPlace';
import { filterItems } from './filterItems';
import { menuItems, takeItem } from './slashItems';
import { SlashList } from './SlashList';
import { slashSuggest } from './slashSuggest';

const Menu: React.FC<DocPartProps> = ({ editor }) => {
  const listId = useId();
  const box = useRef<HTMLDivElement>(null);
  const suggestion = useSuggestion(editor, slashSuggest);
  const items = useMemo(
    () => (suggestion ? filterItems(menuItems(editor), suggestion.query) : []),
    [editor, suggestion],
  );
  const { marked, setMarked } = useMarked(suggestion?.query ?? null, items.length);
  const open = items.length > 0;

  const take = (index: number) => {
    // Asked anew: somebody else may have changed the text since the list was drawn.
    const now = slashSuggest.openIn(editor);
    if (!now || now.query !== suggestion?.query) return;
    if (!takeItem(editor, items[index], now)) slashSuggest.escape(editor);
  };

  useEffect(() => {
    // Also while nothing matches: Escape holds for this `/`, and `listKey` leaves the other keys then.
    if (!suggestion) return;
    slashSuggest.keys.set(editor, (event) =>
      listKey(event, {
        count: items.length,
        marked,
        setMarked,
        take,
        close: () => slashSuggest.escape(editor),
        ends: true,
      }),
    );
    return () => void slashSuggest.keys.delete(editor);
  });
  useNamedOnText(editor, open, listId, marked, items);
  const place = useListPlace(box, editor, open, suggestion?.from, items.length);

  return open ? (
    <SlashList
      ref={box}
      id={listId}
      items={items}
      grouped={suggestion!.query === ''}
      marked={marked}
      onMark={setMarked}
      onTake={take}
      style={place}
    />
  ) : null;
};

/** Only somebody who may change the text has a menu. */
export const SlashOverlay: React.FC<DocPartProps> = (props) =>
  props.snapshot.editable && props.editor.isEditable ? <Menu {...props} /> : null;
