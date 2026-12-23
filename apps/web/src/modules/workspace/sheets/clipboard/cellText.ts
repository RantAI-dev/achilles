/** Cuts to `max` UTF-16 units without splitting a character. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** A line break inside a cell is LF. */
export const toLf = (text: string): string => text.replace(/\r\n?/g, '\n');
