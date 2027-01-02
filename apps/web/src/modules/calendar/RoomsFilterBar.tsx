import React from 'react';
import NumberFlow from '@number-flow/react';
import {
  AlertTriangle,
  ChevronDown,
  Mic,
  Monitor,
  Package,
  PenLine,
  Users,
  Video,
  type LucideIcon,
} from 'lucide-react';
import { MenuContent, MenuRadioGroup, MenuRadioItem, MenuRoot, MenuTrigger } from '../../components/ui/menu';
import type { CompanyHoliday } from '../../types/achilles';
import { useIsPhone } from '../../lib/phone';
import { usePhoneBack } from '../../lib/usePhoneBack';

export type CapacityFilter = 'any' | '4' | '6' | '10';

export const CAPACITY_FILTER_OPTIONS: { value: CapacityFilter; label: string; minSeats: number }[] = [
  { value: 'any', label: 'Any size', minSeats: 0 },
  { value: '4', label: '4+ people', minSeats: 4 },
  { value: '6', label: '6+ people', minSeats: 6 },
  { value: '10', label: '10+ people', minSeats: 10 },
];

export const ANY_EQUIPMENT = 'all';

/** Equipment names are free text from Admin, so the icon is picked from the words in the name. */
export function equipmentIcon(name: string): LucideIcon {
  const n = name.toLowerCase();
  if (/whiteboard|board/.test(n)) return PenLine;
  if (/video|camera/.test(n)) return Video;
  if (/display|tv|screen|monitor|projector/.test(n)) return Monitor;
  if (/mic|audio|speaker/.test(n)) return Mic;
  return Package;
}

// A choice inside the sentence: a soft fill with no border; a picked value turns the soft accent and shows its icon.
const pickClass = (set: boolean) =>
  `inline-flex h-7 min-w-0 items-center gap-1.5 rounded-md px-2.5 text-[13px] font-medium cursor-pointer outline-none transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] focus-visible:ring-2 focus-visible:ring-ring/40 ${
    set
      ? 'bg-bubble-own text-link hover:bg-bubble-own/80'
      : 'bg-muted text-foreground hover:bg-brand-soft-2 data-[popup-open]:bg-brand-soft-2'
  }`;

interface SentencePickProps<T extends string> {
  label: string;
  value: T;
  unset: T;
  options: readonly { value: T; label: string }[];
  icon: (value: T) => LucideIcon | null;
  onChange: (value: T) => void;
  /** Only the free-text choice gives way when the row is tight; the short size label keeps its width. */
  fixed?: boolean;
}

function SentencePick<T extends string>({ label, value, unset, options, icon, onChange, fixed }: SentencePickProps<T>) {
  const set = value !== unset;
  const current = options.find((o) => o.value === value) ?? options[0];
  const Icon = set ? icon(value) : null;
  const [open, setOpen] = React.useState(false);
  const isPhone = useIsPhone();
  // On a phone, browser Back closes the open menu instead of leaving the calendar.
  usePhoneBack(isPhone && open, () => setOpen(false));
  return (
    <MenuRoot open={open} onOpenChange={setOpen}>
      <MenuTrigger aria-label={`${label}: ${current?.label ?? ''}`} className={`${pickClass(set)}${fixed ? ' shrink-0' : ''}`}>
        {Icon && <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />}
        <span className="truncate">{current?.label}</span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-60" aria-hidden />
      </MenuTrigger>
      <MenuContent side="bottom" align="start" aria-label={label} className="min-w-44 max-w-[calc(100vw-16px)]">
        <MenuRadioGroup value={value} onValueChange={(v) => onChange(v as T)}>
          {options.map((o) => {
            const ItemIcon = o.value === unset ? null : icon(o.value);
            return (
              <MenuRadioItem key={o.value} value={o.value} closeOnClick>
                <span className="inline-flex min-w-0 items-center gap-2">
                  <span className="inline-flex w-4 justify-center text-muted-foreground">
                    {ItemIcon && <ItemIcon className="h-3.5 w-3.5" aria-hidden />}
                  </span>
                  <span className="truncate">{o.label}</span>
                </span>
              </MenuRadioItem>
            );
          })}
        </MenuRadioGroup>
      </MenuContent>
    </MenuRoot>
  );
}

interface RoomsFilterBarProps {
  capacity: CapacityFilter;
  onCapacity: (value: CapacityFilter) => void;
  equipment: string;
  equipmentNames: readonly string[];
  onEquipment: (value: string) => void;
  shown: number;
  total: number;
  holiday: CompanyHoliday | undefined;
}

/** The Rooms filter as one sentence: "Rooms for [size] with [equipment]", the count on the right. */
export const RoomsFilterBar: React.FC<RoomsFilterBarProps> = ({
  capacity,
  onCapacity,
  equipment,
  equipmentNames,
  onEquipment,
  shown,
  total,
  holiday,
}) => {
  const equipmentOptions = [
    { value: ANY_EQUIPMENT, label: 'Any equipment' },
    ...equipmentNames.map((name) => ({ value: name, label: name })),
  ];
  const digits = String(total).length;
  return (
    <>
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-4 sm:px-6" data-rooms-filter>
        <div className="flex min-w-0 items-center gap-1.5 text-[13px] text-muted-foreground">
          <span className="hidden shrink-0 sm:inline">Rooms for</span>
          <SentencePick
            label="Room size"
            value={capacity}
            unset="any"
            options={CAPACITY_FILTER_OPTIONS}
            icon={() => Users}
            onChange={onCapacity}
            fixed
          />
          <span className="hidden shrink-0 sm:inline">with</span>
          <SentencePick
            label="Equipment"
            value={equipment}
            unset={ANY_EQUIPMENT}
            options={equipmentOptions}
            icon={equipmentIcon}
            onChange={onEquipment}
          />
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-3 text-xs text-muted-foreground">
          {holiday && <HolidayBadge holiday={holiday} className="hidden lg:inline-flex" />}
          <span className="tabular-nums" data-rooms-count>
            <span className="inline-block text-right" style={{ minWidth: `${digits}ch` }}>
              <NumberFlow value={shown} />
            </span>{' '}
            of {total} rooms
          </span>
        </div>
      </div>
      {/* No room for the badge beside the sentence below lg (phones and tablets), so the holiday gets its own thin line. */}
      {holiday && (
        <div className="flex shrink-0 border-b border-border px-4 py-1.5 lg:hidden">
          <HolidayBadge holiday={holiday} className="inline-flex" />
        </div>
      )}
    </>
  );
};

const HolidayBadge: React.FC<{ holiday: CompanyHoliday; className: string }> = ({ holiday, className }) => (
  <span
    className={`${className} min-w-0 items-center gap-1 rounded-md px-2 py-0.5 text-xs font-medium ${
      holiday.kind === 'public'
        ? 'bg-rose-500/10 text-rose-700 dark:text-rose-300'
        : 'bg-amber-500/10 text-amber-700 dark:text-amber-300'
    }`}
  >
    <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden />
    <span className="truncate">Holiday: {holiday.name}</span>
  </span>
);
