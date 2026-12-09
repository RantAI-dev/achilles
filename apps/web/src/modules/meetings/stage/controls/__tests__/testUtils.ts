/**
 * Throws naming the first button under `root` with no accessible name (no aria-label and no
 * visible text), so a test fails with the offending markup. Plain code, no bun:test import, so the
 * app typecheck (which includes this file) passes.
 */
export function expectNamedButtons(root: ParentNode): void {
  const buttons = Array.from(root.querySelectorAll('button'));
  if (buttons.length === 0) throw new Error('expected at least one button');
  for (const button of buttons) {
    const name = (button.getAttribute('aria-label') ?? button.textContent ?? '').trim();
    if (name.length === 0) throw new Error(`unnamed button: ${button.outerHTML.slice(0, 120)}`);
  }
}
