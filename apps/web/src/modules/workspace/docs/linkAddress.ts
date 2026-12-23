import { isAllowedUrl, isBareAddress } from './editor/attributeRules';

/** The address a link stores for what was typed, or null for one the document cannot hold. */
export function linkAddress(typed: string): string | null {
  const value = typed.trim();
  if (isAllowedUrl(value)) return value;
  if (!isBareAddress(value)) return null;
  const complete = /^[^/?#]*@/.test(value) ? `mailto:${value}` : `https://${value}`;
  return isAllowedUrl(complete) ? complete : null;
}

export function openLink(address: string): void {
  if (isAllowedUrl(address)) window.open(address, '_blank', 'noopener,noreferrer');
}
