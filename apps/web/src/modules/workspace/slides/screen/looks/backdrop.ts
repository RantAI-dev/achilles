/* The background and layout of the chosen slides, and the theme and page size of the deck. */
import type { ColorValue } from '../../model/styleValues';
import { common, written, type LooksGround } from './ground';
import { themeOf, type OwnTheme } from './themes';

export function backdrop(ground: LooksGround) {
  const { model, page, slides, may } = ground;
  const drawn = common(slides.flatMap((id) => model.page(id) ?? []).map((each) => JSON.stringify(each.background)));
  const theme = page && model.theme(page.id);
  const run = (write: (on: string) => unknown, words: string) => {
    if (page && may()) written(ground, () => write(page.id), words);
  };
  return {
    fill: drawn.mixed ? null : (page?.background ?? null),
    mixed: drawn.mixed,
    layout: common(model.slides().filter((slide) => slides.includes(slide.id)).map((slide) => slide.layout)).value,
    theme: theme ? (themeOf(theme)?.name ?? null) : null,
    setTheme: (next: OwnTheme) => run(() => theme && model.actions.setTheme(theme.master, next), 'Theme applied'),
    size: model.size.join('x'),
    setSize: (size: readonly [number, number]) => run(() => model.actions.setSize(size), 'Page size changed'),
    set: (color: ColorValue) => run(() => model.actions.setBackground(slides, { type: 'solid', color }), 'Background changed'),
    reset: () => run(() => model.actions.setBackground(slides, null), 'Background reset to the theme'),
    spread: () => run((on) => model.actions.copyBackground(on, model.slides().map((slide) => slide.id)), 'Background used for all slides'),
    setLayout: (layout: string) => run(() => model.actions.setLayout(slides, layout), 'Layout applied'),
  };
}
