import type { Paragraph, PlaceholderRole, SlideElement } from '../deck';

const PROMPTS: Record<PlaceholderRole, string> = {
  title: 'Click to add a title',
  centerTitle: 'Click to add a title',
  subtitle: 'Click to add a subtitle',
  body: 'Click to add text',
  object: 'Click to add content',
  picture: 'Click to add a picture',
  date: 'Date',
  footer: 'Footer',
  number: 'Slide number',
};

/** What an empty placeholder asks for; `null` for a box that is no empty placeholder. */
export function promptFor(element: SlideElement): string | null {
  if (!element.placeholder || element.kind === 'line' || element.kind === 'table') return null;
  const empty = element.kind === 'image' ? !element.image : element.text.empty;
  return empty ? PROMPTS[element.placeholder] : null;
}

/** The prompt set where and how the first words would be. */
export function promptParagraph(text: string, first: Paragraph): Paragraph {
  return { ...first, sign: null, runs: [{ type: 'text', text, style: first.base, link: null }] };
}
