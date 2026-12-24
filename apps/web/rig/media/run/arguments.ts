import type { BrowserKind } from '../types.ts';

export function browserFrom(text: string): BrowserKind {
  if (text !== 'chrome' && text !== 'firefox') throw new Error('--browser is chrome or firefox');
  return text;
}
