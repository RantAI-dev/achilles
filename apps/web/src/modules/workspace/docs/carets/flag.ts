// Where the name flag of a caret goes, so it is not cut off.
export function flagSide(
  caret: { left: number; top: number },
  flag: { width: number; height: number },
  paper: { top: number; right: number },
): { below: boolean; flip: boolean } {
  return { below: caret.top - flag.height < paper.top, flip: caret.left + flag.width > paper.right };
}

/** Measures a caret whose flag is on screen. A code block scrolls, so it cuts the flag like the paper. */
export function placeFlag(caret: HTMLElement, paper: Element): void {
  const flag = caret.querySelector<HTMLElement>('[data-flag]');
  if (!flag) return;
  const box = (caret.closest('pre') ?? paper).getBoundingClientRect();
  const size = { width: flag.offsetWidth, height: flag.offsetHeight };
  const { below, flip } = flagSide(caret.getBoundingClientRect(), size, box);
  caret.toggleAttribute('data-below', below);
  caret.toggleAttribute('data-flip', flip);
}
