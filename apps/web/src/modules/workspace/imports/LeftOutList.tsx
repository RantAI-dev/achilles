import React from 'react';

interface LeftOutListProps {
  dropped: readonly { feature: string; count: number }[];
  /** Words for the known feature keys; every other key counts as "Other content". */
  words: Readonly<Record<string, string>>;
}

const OTHER = 'Other content';

/** What an import or an export left out or changed, with how often. */
export const LeftOutList: React.FC<LeftOutListProps> = ({ dropped, words }) => {
  const counts = new Map<string, number>();
  let other = 0;
  for (const { feature, count } of dropped) {
    if (!Object.hasOwn(words, feature)) other += count;
    else counts.set(words[feature], (counts.get(words[feature]) ?? 0) + count);
  }
  if (other > 0) counts.set(OTHER, other);
  if (counts.size === 0) return null;
  return (
    <ul className="max-h-[40vh] overflow-y-auto divide-y divide-border rounded-md border border-border text-sm">
      {[...counts].map(([label, count]) => (
        <li key={label} className="flex items-start justify-between gap-3 px-3 py-1.5">
          <span className="min-w-0 break-words">{label}</span>
          <span className="shrink-0 tabular-nums text-muted-foreground">{count}</span>
        </li>
      ))}
    </ul>
  );
};
