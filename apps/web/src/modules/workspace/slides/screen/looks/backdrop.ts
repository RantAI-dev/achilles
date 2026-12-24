/* The background and the layout of the chosen slides. */
import type { ColorValue } from '../../model/styleValues';
import { common, written, type LooksGround } from './ground';

export function backdrop({ model, page, slides, say, announce, may }: LooksGround) {
  const drawn = common(slides.flatMap((id) => model.page(id) ?? []).map((each) => JSON.stringify(each.background)));
  const run = (write: (on: string) => unknown, words: string) => {
    if (page && may() && written(say, write(page.id))) announce(words);
  };
  return {
    fill: drawn.mixed ? null : (page?.background ?? null),
    mixed: drawn.mixed,
    layout: common(model.slides().filter((slide) => slides.includes(slide.id)).map((slide) => slide.layout)).value,
    set: (color: ColorValue) => run(() => model.actions.setBackground(slides, { type: 'solid', color }), 'Background changed'),
    reset: () => run(() => model.actions.setBackground(slides, null), 'Background reset to the theme'),
    spread: () => run((on) => model.actions.copyBackground(on, model.slides().map((slide) => slide.id)), 'Background used for all slides'),
    setLayout: (layout: string) => run(() => model.actions.setLayout(slides, layout), 'Layout applied'),
  };
}
