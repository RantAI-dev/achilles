// Behaviour 15: the page fills a 1280x720 viewport with a dark background and no scroll bars. A DOM test
// has no layout, so this reads the page's CSS and its HTML shell. The rendered size is checked in a browser.
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const WEB_ROOT = resolve(import.meta.dir, '../../..');
const CSS = readFileSync(resolve(import.meta.dir, '..', 'recordingPage.css'), 'utf8');
const HTML = readFileSync(resolve(WEB_ROOT, 'recording-template.html'), 'utf8');

interface Rule {
  selectors: string[];
  declarations: Map<string, string>;
}

function parseRules(css: string): Rule[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  return [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => {
    const declarations = new Map<string, string>();
    for (const declaration of (match[2] ?? '').split(';')) {
      const colon = declaration.indexOf(':');
      if (colon < 0) continue;
      declarations.set(declaration.slice(0, colon).trim(), declaration.slice(colon + 1).trim());
    }
    return {
      selectors: (match[1] ?? '').split(',').map((selector) => selector.trim()),
      declarations,
    };
  });
}

/** The declarations that apply to a selector, later rules winning. */
function declarationsFor(selector: string): Map<string, string> {
  const merged = new Map<string, string>();
  for (const rule of parseRules(CSS)) {
    if (!rule.selectors.includes(selector)) continue;
    for (const [property, value] of rule.declarations) merged.set(property, value);
  }
  return merged;
}

/** True for a #rrggbb colour whose channels average under 64 of 255. */
function isDark(hex: string | undefined): boolean {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex ?? '');
  if (!match) return false;
  const [red, green, blue] = match.slice(1).map((channel) => parseInt(channel ?? '00', 16));
  return ((red ?? 0) + (green ?? 0) + (blue ?? 0)) / 3 < 64;
}

describe('recording page layout', () => {
  it('html and body fill the viewport, hide scroll bars, and use a dark background', () => {
    for (const selector of ['html', 'body']) {
      const declarations = declarationsFor(selector);
      expect(declarations.get('height')).toBe('100%');
      expect(declarations.get('overflow')).toBe('hidden');
      expect(isDark(declarations.get('background'))).toBe(true);
    }
  });

  it('the root and the page fill the viewport and never scroll', () => {
    expect(declarationsFor('#root').get('height')).toBe('100%');
    const page = declarationsFor('.page');
    expect(page.get('height')).toBe('100%');
    expect(page.get('overflow')).toBe('hidden');
    expect(isDark(page.get('background'))).toBe(true);
  });

  it('no rule makes anything scroll', () => {
    const scrolling = parseRules(CSS).flatMap((rule) =>
      [...rule.declarations].filter(
        ([property, value]) => property.startsWith('overflow') && !['hidden', 'clip'].includes(value)
      )
    );
    expect(scrolling).toEqual([]);
  });
});

describe('recording template HTML shell', () => {
  it('mounts the template entry into #root, with no robots indexing', () => {
    expect(HTML).toContain('<div id="root"></div>');
    expect(HTML).toContain('<script type="module" src="/src/recordingTemplate/main.tsx"></script>');
    expect(HTML).toContain('<meta name="robots" content="noindex" />');
  });

  it('shrinks strip tiles so every tile stays inside the frame beside a screen share', () => {
    const strip = declarationsFor('.strip .tile');
    expect(strip.get('flex')).toBe('1 1 0');
    expect(strip.get('width')).toBeUndefined();
  });

  it('keeps a long name label inside its tile by counting its padding in the max width', () => {
    const name = declarationsFor('.name');
    expect(name.get('box-sizing')).toBe('border-box');
    expect(name.get('max-width')).toBe('calc(100% - 24px)');
  });
});
