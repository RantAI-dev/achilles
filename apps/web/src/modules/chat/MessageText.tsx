import React from 'react';

interface MessageTextProps {
  body: string;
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

export const MessageText: React.FC<MessageTextProps> = ({ body }) => {
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  let segmentIndex = 0;

  for (const match of body.matchAll(URL_PATTERN)) {
    const start = match.index ?? 0;
    if (start > cursor) {
      nodes.push(...renderPlainWithBold(body.slice(cursor, start), `s${segmentIndex++}`));
    }
    const rawUrl = match[0];
    const { url, trailing } = splitUrlTrailing(rawUrl);
    if (url.length > 0) {
      nodes.push(
        <a
          key={`u${segmentIndex++}`}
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
      nodes.push(<React.Fragment key={`p${segmentIndex++}`}>{trailing}</React.Fragment>);
    }
    cursor = start + rawUrl.length;
  }

  if (cursor < body.length) {
    nodes.push(...renderPlainWithBold(body.slice(cursor), `s${segmentIndex++}`));
  }

  return (
    <div className="text-sm text-foreground leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
      {nodes}
    </div>
  );
};
