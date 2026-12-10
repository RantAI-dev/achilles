import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = join(import.meta.dir, '..', '..');

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name !== '__tests__' && name !== 'content') out.push(...sources(path));
    } else if (/\.tsx$/.test(name) && !/\.test\./.test(name)) {
      out.push(path);
    }
  }
  return out;
}

const COLOUR = '(?:#[0-9a-fA-F]{3,8}\\b|rgba?\\()';
// A colour utility with a raw value in brackets, e.g. bg-[#1f2a44] or bg-[color-mix(in_oklab,x,#fff)].
// Shadows are left out on purpose: their tint is a depth cue, not a theme colour.
const UTILITY = new RegExp(`\\b(?:bg|text|border|fill|stroke|from|via|to|ring|outline|decoration|divide|caret|accent)-\\[[^\\]]*${COLOUR}`);
// An SVG presentation attribute with a raw colour, e.g. fill="#fff".
const ATTRIBUTE = new RegExp(`\\b(?:fill|stroke|stopColor)="${COLOUR}`);

describe('raw colours in components', () => {
  it('use theme tokens (var(--…)) instead of hex or rgb values in colour classes', () => {
    const hits: string[] = [];
    for (const path of sources(SRC)) {
      readFileSync(path, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (UTILITY.test(line) || ATTRIBUTE.test(line)) hits.push(`${relative(SRC, path)}:${i + 1}`);
        });
    }
    expect(hits).toEqual([]);
  });
});
