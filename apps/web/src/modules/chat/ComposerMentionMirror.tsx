import { forwardRef, useLayoutEffect, useMemo, useRef, type ReactNode, type RefObject, type UIEvent } from 'react';
import { cn } from '../../lib/cn';
import type { MentionRange } from './mentionBuzzTypes';
import { hasMentionAllInText } from './mentionHelpers';
import { pruneGroupMentions, type PickedGroupMention } from './mentionGroups';
import { mentionRanges, pruneMentions, type PickedMention } from './state/mentions';

/** Box and type the textarea and its mirror share, so both wrap each line at the same place. */
// The stable gutter keeps the line width the same whether or not the textarea shows a scrollbar.
export const COMPOSER_TEXT =
  'px-1.5 py-1.5 text-sm leading-5 [scrollbar-gutter:stable] max-md:text-base max-md:leading-6';

/** The picked mentions still in the draft, and the scroll link that keeps the mirror under them. */
export function useComposerMentionMirror(
  draft: string,
  picked: readonly PickedMention[],
  allowAll: boolean,
  groups: readonly PickedGroupMention[],
  input: RefObject<HTMLTextAreaElement | null>
) {
  const ref = useRef<HTMLDivElement>(null);
  const ranges = useMemo(() => {
    const ids = pruneMentions(draft, picked);
    const all = allowAll && hasMentionAllInText(draft);
    const groupIds = pruneGroupMentions(draft, groups);
    if (ids.length === 0 && !all && groupIds.length === 0) return [];
    const nameOf = (id: string) => picked.find((m) => m.userId === id)?.displayName ?? null;
    const kept = groups.filter((g) => groupIds.includes(g.groupId));
    return mentionRanges(draft, ids, all, nameOf, kept);
  }, [draft, picked, allowAll, groups]);
  // The mirror mounts with the first mention, and a typed line can scroll the field without a
  // scroll event reaching React first, so line the two up after every change as well.
  useLayoutEffect(() => {
    if (ref.current && input.current) ref.current.scrollTop = input.current.scrollTop;
  }, [draft, ranges, input]);
  const onScroll = (e: UIEvent<HTMLTextAreaElement>) => {
    if (ref.current) ref.current.scrollTop = e.currentTarget.scrollTop;
  };
  return { ref, ranges, onScroll };
}

interface ComposerMentionMirrorProps {
  text: string;
  ranges: readonly MentionRange[];
}

/**
 * Draws the composer's text behind a transparent textarea so picked mentions show as they will
 * in the sent message. Weight comes from a thin stroke, not `font-semibold`: a bolder face is
 * wider and would pull the caret away from the letters it sits between.
 */
export const ComposerMentionMirror = forwardRef<HTMLDivElement, ComposerMentionMirrorProps>(
  function ComposerMentionMirror({ text, ranges }, ref) {
    const nodes: ReactNode[] = [];
    let cursor = 0;
    for (const range of ranges) {
      if (range.start > cursor) nodes.push(text.slice(cursor, range.start));
      nodes.push(
        <span
          key={range.start}
          data-composer-mention={range.groupId ? `group:${range.groupId}` : (range.userId ?? 'all')}
          className={cn(
            '[-webkit-text-stroke:0.4px_currentColor]',
            range.userId === null && !range.groupId ? 'text-mention-self-text' : 'text-link'
          )}
        >
          {text.slice(range.start, range.end)}
        </span>
      );
      cursor = range.end;
    }
    // A trailing newline needs a character after it, or the mirror is one line shorter.
    nodes.push(`${text.slice(cursor)}​`);
    return (
      <div
        ref={ref}
        aria-hidden="true"
        className={cn(
          'pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words',
          COMPOSER_TEXT
        )}
      >
        {nodes}
      </div>
    );
  }
);
