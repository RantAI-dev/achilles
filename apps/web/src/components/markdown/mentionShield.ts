// Pre-parse mention shielding for MarkdownView so display names containing Markdown syntax
// (`*Pro*`, `[Admin](https://evil.example)`, `<tag>`) render literally inside `span[data-mention]`
// without being parsed as emphasis, links, or HTML, while leaving code blocks, inline code,
// escaped `\@`, and URLs completely untouched.
import type { MarkdownMention } from './types';

const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const QUOTE_PREFIX_RE = /^(?:[ \t]{0,3}>[ \t]?)+/;
const OPEN_FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const URL_START_RE = /^(?:https?:\/\/|mailto:)[^\s<>()[\]"']+/i;

export interface PreparedMarkdownMentions {
  source: string;
  tokens: ReadonlyMap<string, MarkdownMention>;
}

function chooseSentinelPrefix(source: string): string {
  let prefix = '\uE000MDM';
  while (source.includes(prefix)) {
    prefix += 'X';
  }
  return prefix;
}

function findInlineCodeEnd(source: string, openEnd: number, tickCount: number): number {
  let i = openEnd;
  while (i < source.length) {
    // CommonMark inline code spans never cross a blank line.
    if (source[i] === '\n') {
      let j = i + 1;
      while (j < source.length && (source[j] === ' ' || source[j] === '\t' || source[j] === '>')) {
        j += 1;
      }
      if (j < source.length && (source[j] === '\n' || source[j] === '\r')) {
        return -1;
      }
    }
    if (source[i] === '`') {
      let end = i;
      while (end < source.length && source[end] === '`') end += 1;
      if (end - i === tickCount) return end;
      i = end;
      continue;
    }
    i += 1;
  }
  return -1;
}

function quoteDepthOf(line: string): { depth: number; rest: string } {
  let rest = line;
  let depth = 0;
  while (true) {
    const match = /^[ \t]{0,3}>[ \t]?/.exec(rest);
    if (!match) break;
    depth += 1;
    rest = rest.slice(match[0].length);
  }
  return { depth, rest };
}

export function prepareMarkdownMentions(
  source: string,
  mentions: readonly MarkdownMention[] | undefined,
): PreparedMarkdownMentions {
  const empty = new Map<string, MarkdownMention>();
  if (!source || !source.includes('@') || !mentions || mentions.length === 0) {
    return { source, tokens: empty };
  }

  const uniqueByName = new Map<string, MarkdownMention>();
  for (const person of mentions) {
    if (!person.name.trim() || /[\r\n]/.test(person.name)) continue;
    if (!uniqueByName.has(person.name)) uniqueByName.set(person.name, person);
  }
  const sorted = [...uniqueByName.values()].sort((a, b) => b.name.length - a.name.length);
  if (sorted.length === 0) return { source, tokens: empty };

  const prefix = chooseSentinelPrefix(source);
  const tokens = new Map<string, MarkdownMention>();
  let out = '';
  let i = 0;
  let fence: { char: string; len: number; quoteDepth: number } | null = null;
  let inParagraph = false;

  while (i < source.length) {
    const atLineStart = i === 0 || source[i - 1] === '\n';
    if (atLineStart) {
      const nl = source.indexOf('\n', i);
      const lineEnd = nl === -1 ? source.length : nl + 1;
      const lineNoNl = nl === -1 ? source.slice(i) : source.slice(i, nl).replace(/\r$/, '');
      const { depth, rest } = quoteDepthOf(lineNoNl);

      // Leaving the blockquote closes a fence that was opened inside it.
      if (fence !== null && depth < fence.quoteDepth) {
        fence = null;
        inParagraph = false;
      }

      if (fence !== null) {
        out += source.slice(i, lineEnd);
        if (depth === fence.quoteDepth) {
          const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(rest);
          if (closeMatch && closeMatch[1][0] === fence.char && closeMatch[1].length >= fence.len) {
            fence = null;
            inParagraph = false;
          }
        }
        i = lineEnd;
        continue;
      }

      if (rest.trim() === '') {
        out += source.slice(i, lineEnd);
        inParagraph = false;
        i = lineEnd;
        continue;
      }

      const openMatch = OPEN_FENCE_RE.exec(rest);
      if (openMatch && (openMatch[1][0] === '~' || !openMatch[2].includes('`'))) {
        fence = { char: openMatch[1][0], len: openMatch[1].length, quoteDepth: depth };
        inParagraph = false;
        out += source.slice(i, lineEnd);
        i = lineEnd;
        continue;
      }

      if (!inParagraph && (rest.startsWith('    ') || rest.startsWith('\t'))) {
        out += source.slice(i, lineEnd);
        i = lineEnd;
        continue;
      }

      const prefixMatch = QUOTE_PREFIX_RE.exec(lineNoNl);
      if (prefixMatch) {
        out += source.slice(i, i + prefixMatch[0].length);
        i += prefixMatch[0].length;
      }
      inParagraph = !/^[ \t]{0,3}(?:#{1,6}(?:[ \t]|$)|(?:[-*_][ \t]*){3,}$)/.test(rest);
    }

    const ch = source[i];
    if (ch === '\n') {
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '`') {
      let tickEnd = i;
      while (tickEnd < source.length && source[tickEnd] === '`') tickEnd += 1;
      const closeEnd = findInlineCodeEnd(source, tickEnd, tickEnd - i);
      if (closeEnd !== -1) {
        out += source.slice(i, closeEnd);
        i = closeEnd;
      } else {
        out += source.slice(i, tickEnd);
        i = tickEnd;
      }
      continue;
    }

    if (ch === '\\' && i + 1 < source.length && source[i + 1] !== '\n') {
      out += source.slice(i, i + 2);
      i += 2;
      continue;
    }

    if (ch === 'h' || ch === 'H' || ch === 'm' || ch === 'M') {
      const prevChar = i > 0 ? source[i - 1] : '';
      if (prevChar === '' || !WORD_CHAR_RE.test(prevChar)) {
        const urlMatch = URL_START_RE.exec(source.slice(i));
        if (urlMatch) {
          out += urlMatch[0];
          i += urlMatch[0].length;
          continue;
        }
      }
    }

    if (ch === '@') {
      const prevChar = i > 0 ? source[i - 1] : '';
      const precededByWord = prevChar !== '' && WORD_CHAR_RE.test(prevChar);
      if (!precededByWord) {
        let matched: MarkdownMention | null = null;
        for (const person of sorted) {
          const end = i + 1 + person.name.length;
          if (end > source.length || !source.startsWith(person.name, i + 1)) continue;
          const nextChar = end < source.length ? source[end] : '';
          const followedByWord =
            nextChar !== '' &&
            WORD_CHAR_RE.test(nextChar) &&
            WORD_CHAR_RE.test(person.name[person.name.length - 1] ?? '');
          if (followedByWord) continue;
          matched = person;
          break;
        }
        if (matched) {
          // One token per person, so a label written twice (`[^@Alex]`) still matches itself.
          const token = `${prefix}${sorted.indexOf(matched)}\uE001`;
          tokens.set(token, matched);
          out += token;
          i += 1 + matched.name.length;
          continue;
        }
      }
    }

    out += ch;
    i += 1;
  }

  return { source: out, tokens };
}
