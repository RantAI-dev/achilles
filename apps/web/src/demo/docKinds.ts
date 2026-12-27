// Which asset kinds have a document, and where the rules of what each may hold are. No yjs here:
// the socket's access rule and the version routes read this table at start.
import type { DocumentRules } from './documentRules';

const RULES: ReadonlyMap<string, () => Promise<DocumentRules>> = new Map([
  ['doc', () => import('./docRules').then((rules) => rules.loadDocRules())],
  ['sheet', () => import('./sheetRules').then((rules) => rules.sheetRules)],
  ['slide', () => import('./slideRules').then((rules) => rules.slideRules)],
]);

export const hasDocument = (kind: string): boolean => RULES.has(kind);

export async function documentRulesOf(kind: string): Promise<DocumentRules> {
  const load = RULES.get(kind);
  if (!load) throw new Error(`no document rules for ${kind}`);
  return load();
}
