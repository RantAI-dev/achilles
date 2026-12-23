import { describe, expect, it } from 'bun:test';
import { composedIn, moveCaret, splitAtComposed } from '../editorText';

describe('moveCaret', () => {
  const table: [string, string, number, number][] = [
    ['=A1+', '=A2+', 4, 4],
    ['=A1+B1', '=A10+B1', 6, 7],
    ['=A1+B1', '=A10+B1', 1, 1],
    ['=SUM(', '=SUM(A1', 5, 7],
    ['=SUM(A1', '=SUM(A1:B2', 7, 10],
    ['abc', 'abc', 2, 2],
    // Inside the changed part: the same distance from its nearer end.
    ['=Sheet1!A1+1', '=Sheet22!B2+1', 2, 2],
    ['=alpha+1', '=be+1', 5, 2],
  ];
  for (const [before, after, caret, expected] of table) {
    it(`${before} → ${after} with the caret at ${caret}`, () => {
      expect(moveCaret(before, after, caret)).toBe(expected);
    });
  }
});

describe('composedIn', () => {
  it('takes what stands where the composition began', () => {
    expect(composedIn('ab', 0, 0, 'aab')).toEqual({ head: '', composed: 'a' });
    expect(composedIn('ab', 1, 1, 'aab')).toEqual({ head: 'a', composed: 'a' });
    expect(composedIn('abc', 1, 2, 'aXYc')).toEqual({ head: 'a', composed: 'XY' });
  });

  it('finds it by what changed when the input method wrote elsewhere', () => {
    expect(composedIn('abc', 3, 3, 'aXbc')).toEqual({ head: 'a', composed: 'X' });
  });
});

describe('splitAtComposed', () => {
  /** The parent's text with the composition, now `next`, put where the split says. */
  const put = (mine: string, from: number, to: number, theirs: string, next: string) => {
    const { head, tail } = splitAtComposed(mine, from, to, theirs);
    return head + next + tail;
  };

  it('follows the composition past a change before or behind it', () => {
    expect(put('=A1+か', 4, 5, '=A2+か', 'かん')).toBe('=A2+かん');
    expect(put('かx+A1', 0, 1, 'かx+A22', 'かん')).toBe('かんx+A22');
  });

  it('does not take another copy of the composed letters', () => {
    expect(put('aab', 0, 1, 'aXb', 'a')).toBe('aXb');
    expect(put('aab', 0, 1, 'aXb', 'z')).toBe('zXb');
  });

  it('keeps both texts when it cannot tell where the composition went', () => {
    expect(splitAtComposed('=A1+か+B1', 4, 5, '=A2+か+B2').length).toBe(0);
    expect(put('=A1+か+B1', 4, 5, '=A2+か+B2', 'か')).toBe('=A2+かか+B2');
  });

  it('adds the composition to a rewrite that does not hold it', () => {
    expect(put('=A1+に', 4, 5, '=A2+', 'にほ')).toBe('=A2+にほ');
  });

  it('never loses a letter of the parent, whatever it changes beside the composition', () => {
    const words = (letters: string, max: number): string[] =>
      max === 0 ? [''] : ['', ...[...letters].flatMap((c) => words(letters, max - 1).map((rest) => c + rest))];
    const unique = <T>(list: T[]) => [...new Set(list)];
    const wrong: string[] = [];
    for (const base of unique(words('ab', 3))) {
      for (const composed of unique(words('ab', 2)).filter(Boolean)) {
        for (let from = 0; from <= base.length; from++) {
          const to = from + composed.length;
          const mine = base.slice(0, from) + composed + base.slice(from);
          // The parent replaces mine[p, q), which lies before or behind the composition.
          for (let p = 0; p <= mine.length; p++) {
            for (let q = p; q <= mine.length; q++) {
              if (!(q <= from || p >= to)) continue;
              for (const insert of ['', 'a', 'b', 'ab', 'ba', 'aa', 'c']) {
                const theirs = mine.slice(0, p) + insert + mine.slice(q);
                const at = q <= from ? from + insert.length - (q - p) : from;
                const parents = theirs.slice(0, at) + theirs.slice(at + composed.length);
                const result = put(mine, from, to, theirs, 'X');
                const without = result.replace('X', '');
                // Exact, or both kept. A letter the parent never used leaves nothing to doubt.
                const fine = insert === 'c' ? result === theirs.slice(0, at) + 'X' + theirs.slice(at + composed.length) : without === parents || without === theirs;
                if (!fine) wrong.push(`${mine} [${from},${to}] → ${theirs}: ${result}`);
              }
            }
          }
        }
      }
    }
    expect(wrong.slice(0, 5)).toEqual([]);
  });
});
