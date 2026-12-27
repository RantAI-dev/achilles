import React, { useMemo, useState } from 'react';
import { Check, Pencil } from 'lucide-react';
import { APPEARANCE_COLORS, type Appearance, firstEmoji, isEmoji } from '../../lib/appearance';
import { cn } from '../../lib/cn';
import { Button } from '../ui/button';
import { PopoverContent, PopoverRoot, PopoverTrigger } from '../ui/popover';
import { SearchInput } from '../ui/SearchInput';
import { SegmentedControl } from '../ui/SegmentedControl';
import { APPEARANCE_EMOJI } from './emojiSet';
import { EntityTile, type EntityVisual, pickedVisual } from './EntityIcon';
import { APPEARANCE_ICONS, appearanceIconLabel } from './iconSet';
import { type GridOption, OptionGrid } from './OptionGrid';

type Tab = 'icon' | 'emoji';
const TABS = [
  { value: 'icon', label: 'Icons' },
  { value: 'emoji', label: 'Emoji' },
] as const;

const ICON_OPTIONS = APPEARANCE_ICONS.map(({ name, Icon, words }) => ({
  value: name,
  label: appearanceIconLabel(name),
  search: `${name.replaceAll('-', ' ')} ${words}`,
  content: <Icon className="h-4 w-4" aria-hidden="true" />,
}));

const emojiOption = (emoji: string, label: string): GridOption => ({
  value: emoji,
  label,
  content: <span className="text-lg leading-none" aria-hidden="true">{emoji}</span>,
});

const EMOJI_OPTIONS = APPEARANCE_EMOJI.map(({ emoji, words }) => ({ ...emojiOption(emoji, `${emoji} ${words}`), search: words }));

function optionsFor(tab: Tab, query: string): GridOption[] {
  const words = query.trim().toLowerCase();
  if (tab === 'icon') return ICON_OPTIONS.filter((option) => option.search.includes(words));
  const pasted = firstEmoji(query);
  if (pasted) return [emojiOption(pasted, `Use ${pasted}`)];
  return EMOJI_OPTIONS.filter((option) => option.search.includes(words));
}

/** Icons or emoji, and a colour. Every choice applies at once, so an icon and a colour can be tried together. */
const PickerPanel: React.FC<{ value: Appearance; onChange: (next: Required<Appearance>) => void }> = ({ value, onChange }) => {
  const icon = value.icon ?? null;
  const color = value.color ?? null;
  const [tab, setTab] = useState<Tab>(icon && isEmoji(icon) ? 'emoji' : 'icon');
  const [query, setQuery] = useState('');
  const options = useMemo(() => optionsFor(tab, query), [tab, query]);
  const automatic = !icon && !color;

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <SegmentedControl
          size="sm"
          ariaLabel="Kind of icon"
          value={tab}
          options={TABS}
          onValueChange={(next: Tab) => {
            setTab(next);
            setQuery('');
          }}
        />
        {/* aria-disabled, not disabled: the browser would drop the focus of the button that was just used. */}
        <Button
          variant="ghost"
          size="sm"
          aria-disabled={automatic}
          className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
          onClick={() => {
            if (!automatic) onChange({ icon: null, color: null });
          }}
        >
          Reset
        </Button>
      </div>

      <OptionGrid
        label="Color"
        columns={APPEARANCE_COLORS.length}
        value={color}
        onPick={(next) => onChange({ icon, color: next })}
        optionClassName="bg-transparent hover:bg-hover"
        options={APPEARANCE_COLORS.map((name) => ({
          value: name,
          label: name.charAt(0).toUpperCase() + name.slice(1),
          content: (
            <span className={cn(`cal-tone-${name}`, 'grid h-5 w-5 place-items-center rounded-full bg-[var(--ce-bar)]')}>
              {name === color && <Check className="h-3 w-3 text-white" strokeWidth={3} aria-hidden="true" />}
            </span>
          ),
        }))}
      />

      <SearchInput
        size="sm"
        value={query}
        onChange={setQuery}
        placeholder={tab === 'icon' ? 'Search icons' : 'Search, or paste any emoji'}
        // Enter would submit the form this picker sits in; here it takes the first match.
        onKeyDown={(e) => {
          if (e.key !== 'Enter') return;
          e.preventDefault();
          if (query.trim() && options[0]) onChange({ icon: options[0].value, color });
        }}
      />

      <div className="-mx-1 h-52 overflow-y-auto px-1 py-0.5">
        {options.length > 0 ? (
          <OptionGrid
            label={tab === 'icon' ? 'Icon' : 'Emoji'}
            columns={8}
            value={icon}
            options={options}
            onPick={(next) => onChange({ icon: next, color })}
          />
        ) : (
          <p className="px-1 py-6 text-center text-[13px] text-fg-2">Nothing matches “{query.trim()}”.</p>
        )}
      </div>
    </div>
  );
};

/** The current icon as a button; it opens the picker. */
export const AppearancePicker: React.FC<{
  /** What the button is for, such as "Change the icon of Marketing". */
  label: string;
  /** The look while nobody picked one. */
  auto: EntityVisual;
  value: Appearance;
  onChange: (next: Required<Appearance>) => void;
  disabled?: boolean;
  /** Shows the pencil only on hover and focus, for a page header. Touch screens always show it. */
  quiet?: boolean;
  tileClassName?: string;
}> = ({ label, auto, value, onChange, disabled, quiet, tileClassName }) => (
  <PopoverRoot>
    <PopoverTrigger
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      className={cn(
        'group/icon relative shrink-0 cursor-pointer rounded-lg outline-none transition-shadow duration-150 hover:ring-2 hover:ring-border focus-visible:ring-2 focus-visible:ring-ring',
        'data-[popup-open]:ring-2 data-[popup-open]:ring-ring disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:ring-0'
      )}
    >
      <EntityTile visual={pickedVisual(auto, value)} className={tileClassName} />
      {!disabled && (
        <span
          aria-hidden="true"
          className={cn(
            'absolute -bottom-1 -right-1 grid h-4 w-4 place-items-center rounded-full border border-border bg-background text-fg-2 transition-opacity duration-150',
            quiet && 'opacity-0 group-hover/icon:opacity-100 group-focus-visible/icon:opacity-100 [@media(hover:none)]:opacity-100'
          )}
        >
          <Pencil className="h-2.5 w-2.5" />
        </span>
      )}
    </PopoverTrigger>
    <PopoverContent side="bottom" align="start" sideOffset={6} aria-label={label} className="w-80 max-w-[calc(100vw-1rem)] p-3">
      <PickerPanel value={value} onChange={onChange} />
    </PopoverContent>
  </PopoverRoot>
);
