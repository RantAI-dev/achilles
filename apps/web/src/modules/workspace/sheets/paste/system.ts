/** The keys of the clipboard, and what a page can do with it without them. */

const isMac = () => /Mac|iPhone|iPad/.test(navigator.platform);

export type Command = 'cut' | 'copy' | 'paste' | 'values';

export function keysOf(command: Command): string {
  const letter = { cut: 'X', copy: 'C', paste: 'V', values: 'V' }[command];
  if (isMac()) return `⌘${command === 'values' ? '⇧' : ''}${letter}`;
  return `Ctrl+${command === 'values' ? 'Shift+' : ''}${letter}`;
}

/** Said where the browser gives a page no clipboard without a key press. */
export const useKeys = (command: Command): string =>
  `Use ${keysOf(command)} to ${command === 'values' ? 'paste values only' : command}.`;

export function isPasteValues({ key, ctrlKey, metaKey, shiftKey, altKey }: KeyboardEvent): boolean {
  return (isMac() ? metaKey : ctrlKey) && shiftKey && !altKey && key.toLowerCase() === 'v';
}

/** What the system's clipboard holds, or null when the page may not read it. Our own type is not among it. */
export async function readSystem(): Promise<Pick<DataTransfer, 'getData'> | null> {
  try {
    const held = new Map<string, string>();
    for (const item of await navigator.clipboard.read()) {
      for (const type of ['text/html', 'text/plain']) {
        if (item.types.includes(type)) held.set(type, await (await item.getType(type)).text());
      }
    }
    return { getData: (type: string) => held.get(type) ?? '' };
  } catch {
    return null;
  }
}
