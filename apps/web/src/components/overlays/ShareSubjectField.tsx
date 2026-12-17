import React, { useEffect, useRef, useState } from 'react';

export interface SubjectSuggestion {
  key: string;
  label: string;
  detail: string;
  onPick: () => void;
}

interface ShareSubjectFieldProps {
  text: string;
  onTextChange: (text: string) => void;
  /** What the typed text matches; empty when nothing is to be suggested. */
  suggestions: SubjectSuggestion[];
  /** Enter with no suggestion chosen: the text is meant as it stands. */
  onSubmit: () => void;
}

/**
 * The "Add people" field with its suggestions: arrows move through them, Enter picks, Tab closes the
 * list, and Escape closes it and not the dialog. A click elsewhere leaves it open, because the
 * controls below would move up from under the pointer. The list sits in the flow, because over the controls below it would
 * hide them for as long as a full address still matches someone.
 */
export const ShareSubjectField: React.FC<ShareSubjectFieldProps> = ({
  text,
  onTextChange,
  suggestions,
  onSubmit,
}) => {
  const [dismissed, setDismissed] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const listRef = useRef<HTMLDivElement>(null);
  const shown = !dismissed && suggestions.length > 0;
  const active = shown ? suggestions[activeIndex] : undefined;

  useEffect(() => {
    listRef.current?.children[activeIndex]?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex]);

  const pick = (suggestion: SubjectSuggestion) => {
    setActiveIndex(-1);
    suggestion.onPick();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    // These keys belong to the input method while it composes; Safari says so by the code only.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && suggestions.length > 0) {
      e.preventDefault();
      setDismissed(false);
      const last = suggestions.length - 1;
      const at = shown ? activeIndex : -1;
      setActiveIndex(e.key === 'ArrowDown' ? (at >= last ? 0 : at + 1) : at <= 0 ? last : at - 1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (active) pick(active);
      else onSubmit();
    } else if (e.key === 'Escape' && shown) {
      e.stopPropagation();
      setDismissed(true);
      setActiveIndex(-1);
    } else if (e.key === 'Tab') {
      setDismissed(true);
      setActiveIndex(-1);
    }
  };

  return (
    <div className="space-y-1">
      <input
        id="share-add-person"
        type="text"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={shown}
        aria-controls={shown ? 'share-suggestions' : undefined}
        aria-activedescendant={active ? `share-suggestion-${active.key}` : undefined}
        autoComplete="off"
        value={text}
        onChange={(e) => {
          setDismissed(false);
          setActiveIndex(-1);
          onTextChange(e.target.value);
        }}
        onKeyDown={onKeyDown}
        placeholder="Name, group or email address"
        className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
      />
      {shown && (
        <div
          id="share-suggestions"
          ref={listRef}
          role="listbox"
          aria-label="Suggestions"
          // The field keeps the focus, so typing and the arrows go on working.
          onMouseDown={(e) => e.preventDefault()}
          className="max-h-44 overflow-y-auto rounded-lg border border-border bg-popover divide-y divide-border"
        >
          {suggestions.map((suggestion, index) => (
            <div
              key={suggestion.key}
              id={`share-suggestion-${suggestion.key}`}
              role="option"
              aria-selected={index === activeIndex}
              onClick={() => pick(suggestion)}
              className={`px-3 py-2 cursor-pointer hover:bg-accent ${index === activeIndex ? 'bg-accent' : ''}`}
            >
              <span className="text-xs font-medium text-foreground block truncate">
                {suggestion.label}
              </span>
              <span className="text-[11px] text-muted-foreground block truncate">
                {suggestion.detail}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
