import React from 'react';
import { mentionRanges } from './state/mentions';

export interface MessageTextProps {
  body: string;
  mentionUserIds?: readonly string[];
  /** Groups the message mentioned (W2-12). A group without a known `@handle` stays plain text. */
  mentionGroupIds?: readonly string[];
  groupHandleOf?: (groupId: string) => string | null;
  hasMentionAll?: boolean;
  selfUserId?: string;
  nameOf?: (userId: string) => string | null;
  isPlain?: boolean;
}

const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/g;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}]+$/;

function splitUrlTrailing(rawUrl: string): { url: string; trailing: string } {
  const match = TRAILING_PUNCTUATION.exec(rawUrl);
  if (!match) return { url: rawUrl, trailing: '' };

  let end = match.index;
  // Keep balanced closing parentheses that belong to the URL (e.g. Wikipedia links).
  const candidate = rawUrl.slice(0, end);
  let openParens = 0;
  for (const ch of candidate) {
    if (ch === '(') openParens += 1;
    else if (ch === ')' && openParens > 0) openParens -= 1;
  }
  while (end < rawUrl.length && rawUrl[end] === ')' && openParens > 0) {
    end += 1;
    openParens -= 1;
  }
  return {
    url: rawUrl.slice(0, end),
    trailing: rawUrl.slice(end),
  };
}

function renderPlainWithBold(text: string, keyPrefix: string): React.ReactNode[] {
  const parts = text.split('**');
  // An unmatched `**` should stay literal rather than bolding the remainder of the message.
  if (parts.length % 2 === 0) {
    return [<React.Fragment key={`${keyPrefix}-raw`}>{text}</React.Fragment>];
  }
  return parts.map((part, idx) =>
    idx % 2 === 1 ? (
      <strong key={`${keyPrefix}-b-${idx}`} className="font-semibold text-foreground">
        {part}
      </strong>
    ) : (
      <React.Fragment key={`${keyPrefix}-t-${idx}`}>{part}</React.Fragment>
    )
  );
}

function renderSegmentWithUrlsAndBold(
  text: string,
  keyPrefix: string,
  isPlain = false
): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  let segmentIndex = 0;

  const pushText = (slice: string, prefix: string) => {
    if (isPlain) {
      nodes.push(<React.Fragment key={`${prefix}-raw`}>{slice}</React.Fragment>);
    } else {
      nodes.push(...renderPlainWithBold(slice, prefix));
    }
  };

  for (const match of text.matchAll(URL_PATTERN)) {
    const start = match.index ?? 0;
    if (start > cursor) {
      pushText(text.slice(cursor, start), `${keyPrefix}-s${segmentIndex++}`);
    }
    const rawUrl = match[0];
    const { url, trailing } = splitUrlTrailing(rawUrl);
    if (url.length > 0) {
      nodes.push(
        <a
          key={`${keyPrefix}-u${segmentIndex++}`}
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="underline underline-offset-2 text-primary font-medium transition-opacity duration-150 [@media(hover:hover)_and_(pointer:fine)]:hover:opacity-80"
        >
          {url}
        </a>
      );
    }
    if (trailing.length > 0) {
      nodes.push(
        <React.Fragment key={`${keyPrefix}-p${segmentIndex++}`}>{trailing}</React.Fragment>
      );
    }
    cursor = start + rawUrl.length;
  }

  if (cursor < text.length) {
    pushText(text.slice(cursor), `${keyPrefix}-s${segmentIndex++}`);
  }

  return nodes;
}

export const MessageText: React.FC<MessageTextProps> = ({
  body,
  mentionUserIds = [],
  mentionGroupIds = [],
  groupHandleOf,
  hasMentionAll = false,
  selfUserId = '',
  nameOf,
  isPlain = false,
}) => {
  const urlSpans = Array.from(body.matchAll(URL_PATTERN), (m) => {
    const start = m.index ?? 0;
    return { start, end: start + m[0].length };
  });

  const groupRefs = mentionGroupIds.flatMap((groupId) => {
    const handle = groupHandleOf?.(groupId) ?? null;
    return handle ? [{ groupId, handle }] : [];
  });
  const ranges =
    mentionUserIds.length > 0 || hasMentionAll || groupRefs.length > 0
      ? mentionRanges(body, mentionUserIds, hasMentionAll, nameOf ?? (() => null), groupRefs).filter(
          (r) => !urlSpans.some((u) => r.start < u.end && r.end > u.start)
        )
      : [];

  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  let partIdx = 0;

  for (const range of ranges) {
    if (range.start > cursor) {
      nodes.push(
        ...renderSegmentWithUrlsAndBold(body.slice(cursor, range.start), `seg${partIdx++}`, isPlain)
      );
    }
    const isGroup = range.groupId !== undefined;
    const isSelfOrAll =
      !isGroup && (range.userId === null || (Boolean(selfUserId) && range.userId === selfUserId));
    nodes.push(
      <span
        key={`m${partIdx++}`}
        data-mention={isGroup ? `group:${range.groupId}` : (range.userId ?? 'all')}
        data-mention-self={isSelfOrAll ? 'true' : 'false'}
        data-mention-group={isGroup ? 'true' : undefined}
        className={
          isSelfOrAll
            ? 'inline-block rounded px-1 py-0.5 text-[13px] font-semibold bg-amber-500/20 text-amber-900 ring-1 ring-amber-500/35 dark:bg-amber-500/25 dark:text-amber-200 dark:ring-amber-400/40'
            : 'inline-block rounded px-1 py-0.5 text-[13px] font-medium bg-primary/12 text-primary dark:bg-primary/20'
        }
      >
        {isGroup
          ? `@${groupHandleOf?.(range.groupId as string) ?? body.slice(range.start, range.end).slice(1)}`
          : body.slice(range.start, range.end)}
      </span>
    );
    cursor = range.end;
  }

  if (cursor < body.length) {
    nodes.push(...renderSegmentWithUrlsAndBold(body.slice(cursor), `seg${partIdx++}`, isPlain));
  }

  return (
    <div className="text-sm text-foreground leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
      {nodes}
    </div>
  );
};
