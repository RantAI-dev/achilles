// The first content of a deck (docs/slides.md): one update of client id 1 that every client and the
// server hold byte for byte. The server takes no other first content, so the bytes never change.
import * as Y from 'yjs';

export const SEED_CLIENT = 1;

type Plain = Record<string, unknown>;

/** Dark grey on white: the text that is not the main one. */
const MUTED = { c: 'tx1', mod: 65_000, off: 35_000 };
export const SEED_COLORS = {
  dk1: '#000000', lt1: '#FFFFFF', dk2: '#1F2937', lt2: '#F3F4F6', accent1: '#2563EB', accent2: '#C2410C',
  accent3: '#15803D', accent4: '#7E22CE', accent5: '#0E7490', accent6: '#BE185D', hlink: '#1D4ED8', folHlink: '#6D28D9',
};

/** Five levels, each half an inch further in than the one above. */
const BODY_STYLE = [2800, 2400, 2000, 1800, 1800].map((size, level) => ({
  size, font: '+minor', color: { c: 'tx1' }, list: 'bullet', bullet: '•',
  indent: 228_600 + level * 457_200, hanging: 228_600, lineSpacing: 90_000, spaceBefore: level === 0 ? 1000 : 500,
}));

/** A list of one level that stands for all of them: no bullet and no indent. */
const plain = (more: Plain) => [{ list: 'none', indent: 0, hanging: 0, ...more }];

const TITLE_BOX = [838_200, 365_125, 10_515_600, 1_325_563];
const BODY_BOX = [838_200, 1_825_625, 10_515_600, 4_351_338];

function body(content: readonly Y.XmlElement[] = []): Y.XmlFragment {
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [...content]);
  const fragment = new Y.XmlFragment();
  fragment.insert(0, [paragraph]);
  return fragment;
}

function map(values: Plain): Y.Map<unknown> {
  const made = new Y.Map<unknown>();
  for (const [key, value] of Object.entries(values)) made.set(key, value);
  return made;
}

/** A text box for a placeholder; without a `frame` it stands where its counterpart does. */
const box = (role: string, index: number, pos: string, more: Plain = {}, content?: readonly Y.XmlElement[]) =>
  map({ kind: 'text', ph: [role, index], pos, ...more, body: body(content) });

function page(values: Plain, elements: Record<string, Y.Map<unknown>>): Y.Map<unknown> {
  return map({ ...values, elements: map(elements), ...(values.type === 'slide' ? { notes: body() } : {}) });
}

function master(): Y.Map<unknown> {
  const small = (align: string) => ({ vAlign: 'middle', levels: plain({ align, size: 1200, color: MUTED }) });
  const footerBox = (x: number, w: number) => [x, 6_356_350, w, 365_125];
  return page(
    {
      type: 'master', pos: 'V', colors: SEED_COLORS, fonts: { major: 'Arial', minor: 'Arial' },
      bg: { type: 'solid', color: { c: 'bg1' } },
      titleStyle: [{ size: 4400, font: '+major', color: { c: 'tx1' }, lineSpacing: 90_000 }],
      bodyStyle: BODY_STYLE,
      otherStyle: [{ size: 1800, font: '+minor', color: { c: 'tx1' } }],
    },
    {
      title: box('title', 0, 'G', { frame: TITLE_BOX, vAlign: 'middle' }),
      body: box('body', 1, 'M', { frame: BODY_BOX }),
      date: box('date', 2, 'S', { frame: footerBox(838_200, 2_743_200), ...small('left') }),
      foot: box('footer', 3, 'Y', { frame: footerBox(4_038_600, 4_114_800), ...small('center') }),
      num: box('number', 4, 'e', { frame: footerBox(8_610_600, 2_743_200), ...small('right') }, [new Y.XmlElement('slideNumber')]),
    },
  );
}

/** The six layouts, in order. */
function layouts(): [string, string, string, Record<string, Y.Map<unknown>>][] {
  const title = () => box('title', 0, 'G');
  const half = (index: number, pos: string, x: number) => box('object', index, pos, { frame: [x, 1_825_625, 5_181_600, 4_351_338] });
  return [
    ['l1', 'G', 'Title slide', {
      title: box('centerTitle', 0, 'G', {
        frame: [1_524_000, 1_122_363, 9_144_000, 2_387_600], vAlign: 'bottom', levels: [{ align: 'center', size: 6000 }],
      }),
      sub: box('subtitle', 1, 'M', { frame: [1_524_000, 3_602_038, 9_144_000, 1_655_762], levels: plain({ align: 'center', size: 2400 }) }),
    }],
    ['l2', 'M', 'Title and content', { title: title(), body: box('object', 1, 'M') }],
    ['l3', 'S', 'Section header', {
      title: box('title', 0, 'G', { frame: [831_850, 1_709_738, 10_515_600, 2_852_737], vAlign: 'bottom', levels: [{ size: 6000 }] }),
      text: box('body', 1, 'M', { frame: [831_850, 4_589_463, 10_515_600, 1_500_187], levels: plain({ size: 2400, color: MUTED }) }),
    }],
    ['l4', 'Y', 'Two contents', { title: title(), left: half(1, 'M', 838_200), right: half(2, 'S', 6_172_200) }],
    ['l5', 'e', 'Title only', { title: title() }],
    ['l6', 'k', 'Blank', {}],
  ];
}

/** The first deck, built in one transaction. */
export function buildSeed(): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = SEED_CLIENT;
  doc.transact(() => {
    doc.getMap('settings').set('size', [12_192_000, 6_858_000]);
    const pages = doc.getMap('pages');
    pages.set('m', master());
    for (const [id, pos, name, elements] of layouts()) pages.set(id, page({ type: 'layout', pos, parent: 'm', name }, elements));
    pages.set('s1', page({ type: 'slide', pos: 'V', parent: 'l1' }, {
      title: box('centerTitle', 0, 'G'),
      sub: box('subtitle', 1, 'M'),
    }));
  });
  return doc;
}

const SEED = [
  'AbUBAQAoAQhzZXR0aW5ncwRzaXplAXUCfYCk0At9kJTFBicBBXBhZ2VzAW0BKAABAQR0eXBlAXcGbWFzdGVyKAABAQNwb3MB',
  'dwFWKAABAQZjb2xvcnMBdgwDZGsxdwcjMDAwMDAwA2x0MXcHI0ZGRkZGRgNkazJ3ByMxRjI5MzcDbHQydwcjRjNGNEY2B2Fj',
  'Y2VudDF3ByMyNTYzRUIHYWNjZW50MncHI0MyNDEwQwdhY2NlbnQzdwcjMTU4MDNEB2FjY2VudDR3ByM3RTIyQ0UHYWNjZW50',
  'NXcHIzBFNzQ5MAdhY2NlbnQ2dwcjQkUxODVEBWhsaW5rdwcjMUQ0RUQ4CGZvbEhsaW5rdwcjNkQyOEQ5KAABAQVmb250cwF2',
  'AgVtYWpvcncFQXJpYWwFbWlub3J3BUFyaWFsKAABAQJiZwF2AgR0eXBldwVzb2xpZAVjb2xvcnYBAWN3A2JnMSgAAQEKdGl0',
  'bGVTdHlsZQF1AXYEBHNpemV9sEQEZm9udHcGK21ham9yBWNvbG9ydgEBY3cDdHgxC2xpbmVTcGFjaW5nfZD+CigAAQEJYm9k',
  'eVN0eWxlAXUFdgkEc2l6ZX2wKwRmb250dwYrbWlub3IFY29sb3J2AQFjdwN0eDEEbGlzdHcGYnVsbGV0BmJ1bGxldHcD4oCi',
  'BmluZGVudH248xsHaGFuZ2luZ3248xsLbGluZVNwYWNpbmd9kP4KC3NwYWNlQmVmb3JlfagPdgkEc2l6ZX2gJQRmb250dwYr',
  'bWlub3IFY29sb3J2AQFjdwN0eDEEbGlzdHcGYnVsbGV0BmJ1bGxldHcD4oCiBmluZGVudH2o21MHaGFuZ2luZ3248xsLbGlu',
  'ZVNwYWNpbmd9kP4KC3NwYWNlQmVmb3JlfbQHdgkEc2l6ZX2QHwRmb250dwYrbWlub3IFY29sb3J2AQFjdwN0eDEEbGlzdHcG',
  'YnVsbGV0BmJ1bGxldHcD4oCiBmluZGVudH2Yw4sBB2hhbmdpbmd9uPMbC2xpbmVTcGFjaW5nfZD+CgtzcGFjZUJlZm9yZX20',
  'B3YJBHNpemV9iBwEZm9udHcGK21pbm9yBWNvbG9ydgEBY3cDdHgxBGxpc3R3BmJ1bGxldAZidWxsZXR3A+KAogZpbmRlbnR9',
  'iKvDAQdoYW5naW5nfbjzGwtsaW5lU3BhY2luZ32Q/goLc3BhY2VCZWZvcmV9tAd2CQRzaXplfYgcBGZvbnR3BittaW5vcgVj',
  'b2xvcnYBAWN3A3R4MQRsaXN0dwZidWxsZXQGYnVsbGV0dwPigKIGaW5kZW50fbiS+wEHaGFuZ2luZ3248xsLbGluZVNwYWNp',
  'bmd9kP4KC3NwYWNlQmVmb3JlfbQHKAABAQpvdGhlclN0eWxlAXUBdgMEc2l6ZX2IHARmb250dwYrbWlub3IFY29sb3J2AQFj',
  'dwN0eDEnAAEBCGVsZW1lbnRzAScAAQoFdGl0bGUBKAABCwRraW5kAXcEdGV4dCgAAQsCcGgBdQJ3BXRpdGxlfQAoAAELA3Bv',
  'cwF3AUcoAAELBWZyYW1lAXUEfbioZn2FySx9kNKDCn2756EBKAABCwZ2QWxpZ24BdwZtaWRkbGUnAAELBGJvZHkEBwABEQMJ',
  'cGFyYWdyYXBoJwABCgRib2R5ASgAARMEa2luZAF3BHRleHQoAAETAnBoAXUCdwRib2R5fQEoAAETA3BvcwF3AU0oAAETBWZy',
  'YW1lAXUEfbioZn2Z7d4BfZDSgwp9qpWTBCcAARMEYm9keQQHAAEYAwlwYXJhZ3JhcGgnAAEKBGRhdGUBKAABGgRraW5kAXcE',
  'dGV4dCgAARoCcGgBdQJ3BGRhdGV9AigAARoDcG9zAXcBUygAARoFZnJhbWUBdQR9uKhmfb71hwZ9oO7OAn2FySwoAAEaBnZB',
  'bGlnbgF3Bm1pZGRsZSgAARoGbGV2ZWxzAXUBdgYEbGlzdHcEbm9uZQZpbmRlbnR9AAdoYW5naW5nfQAFYWxpZ253BGxlZnQE',
  'c2l6ZX2wEgVjb2xvcnYDAWN3A3R4MQNtb2R9qPcHA29mZn24ogQnAAEaBGJvZHkEBwABIQMJcGFyYWdyYXBoJwABCgRmb290',
  'ASgAASMEa2luZAF3BHRleHQoAAEjAnBoAXUCdwZmb290ZXJ9AygAASMDcG9zAXcBWSgAASMFZnJhbWUBdQR9iP/sA32+9YcG',
  'fbCl9gN9hcksKAABIwZ2QWxpZ24BdwZtaWRkbGUoAAEjBmxldmVscwF1AXYGBGxpc3R3BG5vbmUGaW5kZW50fQAHaGFuZ2lu',
  'Z30ABWFsaWdudwZjZW50ZXIEc2l6ZX2wEgVjb2xvcnYDAWN3A3R4MQNtb2R9qPcHA29mZn24ogQnAAEjBGJvZHkEBwABKgMJ',
  'cGFyYWdyYXBoJwABCgNudW0BKAABLARraW5kAXcEdGV4dCgAASwCcGgBdQJ3Bm51bWJlcn0EKAABLANwb3MBdwFlKAABLAVm',
  'cmFtZQF1BH2ojJsIfb71hwZ9oO7OAn2FySwoAAEsBnZBbGlnbgF3Bm1pZGRsZSgAASwGbGV2ZWxzAXUBdgYEbGlzdHcEbm9u',
  'ZQZpbmRlbnR9AAdoYW5naW5nfQAFYWxpZ253BXJpZ2h0BHNpemV9sBIFY29sb3J2AwFjdwN0eDEDbW9kfaj3BwNvZmZ9uKIE',
  'JwABLARib2R5BAcAATMDCXBhcmFncmFwaAcAATQDC3NsaWRlTnVtYmVyJwEFcGFnZXMCbDEBKAABNgR0eXBlAXcGbGF5b3V0',
  'KAABNgNwb3MBdwFHKAABNgZwYXJlbnQBdwFtKAABNgRuYW1lAXcLVGl0bGUgc2xpZGUnAAE2CGVsZW1lbnRzAScAATsFdGl0',
  'bGUBKAABPARraW5kAXcEdGV4dCgAATwCcGgBdQJ3C2NlbnRlclRpdGxlfQAoAAE8A3BvcwF3AUcoAAE8BWZyYW1lAXUEfaCE',
  'ugF9u4CJAX2Am9wIfZC6owIoAAE8BnZBbGlnbgF3BmJvdHRvbSgAATwGbGV2ZWxzAXUBdgIFYWxpZ253BmNlbnRlcgRzaXpl',
  'fbBdJwABPARib2R5BAcAAUMDCXBhcmFncmFwaCcAATsDc3ViASgAAUUEa2luZAF3BHRleHQoAAFFAnBoAXUCdwhzdWJ0aXRs',
  'ZX0BKAABRQNwb3MBdwFNKAABRQVmcmFtZQF1BH2ghLoBfbbZtwN9gJvcCH2Sj8oBKAABRQZsZXZlbHMBdQF2BQRsaXN0dwRu',
  'b25lBmluZGVudH0AB2hhbmdpbmd9AAVhbGlnbncGY2VudGVyBHNpemV9oCUnAAFFBGJvZHkEBwABSwMJcGFyYWdyYXBoJwEF',
  'cGFnZXMCbDIBKAABTQR0eXBlAXcGbGF5b3V0KAABTQNwb3MBdwFNKAABTQZwYXJlbnQBdwFtKAABTQRuYW1lAXcRVGl0bGUg',
  'YW5kIGNvbnRlbnQnAAFNCGVsZW1lbnRzAScAAVIFdGl0bGUBKAABUwRraW5kAXcEdGV4dCgAAVMCcGgBdQJ3BXRpdGxlfQAo',
  'AAFTA3BvcwF3AUcnAAFTBGJvZHkEBwABVwMJcGFyYWdyYXBoJwABUgRib2R5ASgAAVkEa2luZAF3BHRleHQoAAFZAnBoAXUC',
  'dwZvYmplY3R9ASgAAVkDcG9zAXcBTScAAVkEYm9keQQHAAFdAwlwYXJhZ3JhcGgnAQVwYWdlcwJsMwEoAAFfBHR5cGUBdwZs',
  'YXlvdXQoAAFfA3BvcwF3AVMoAAFfBnBhcmVudAF3AW0oAAFfBG5hbWUBdw5TZWN0aW9uIGhlYWRlcicAAV8IZWxlbWVudHMB',
  'JwABZAV0aXRsZQEoAAFlBGtpbmQBdwR0ZXh0KAABZQJwaAF1AncFdGl0bGV9ACgAAWUDcG9zAXcBRygAAWUFZnJhbWUBdQR9',
  'qsVlfara0AF9kNKDCn2BntwCKAABZQZ2QWxpZ24BdwZib3R0b20oAAFlBmxldmVscwF1AXYBBHNpemV9sF0nAAFlBGJvZHkE',
  'BwABbAMJcGFyYWdyYXBoJwABZAR0ZXh0ASgAAW4Ea2luZAF3BHRleHQoAAFuAnBoAXUCdwRib2R5fQEoAAFuA3BvcwF3AU0o',
  'AAFuBWZyYW1lAXUEfarFZX2XnrAEfZDSgwp9m5C3ASgAAW4GbGV2ZWxzAXUBdgUEbGlzdHcEbm9uZQZpbmRlbnR9AAdoYW5n',
  'aW5nfQAEc2l6ZX2gJQVjb2xvcnYDAWN3A3R4MQNtb2R9qPcHA29mZn24ogQnAAFuBGJvZHkEBwABdAMJcGFyYWdyYXBoJwEF',
  'cGFnZXMCbDQBKAABdgR0eXBlAXcGbGF5b3V0KAABdgNwb3MBdwFZKAABdgZwYXJlbnQBdwFtKAABdgRuYW1lAXcMVHdvIGNv',
  'bnRlbnRzJwABdghlbGVtZW50cwEnAAF7BXRpdGxlASgAAXwEa2luZAF3BHRleHQoAAF8AnBoAXUCdwV0aXRsZX0AKAABfANw',
  'b3MBdwFHJwABfARib2R5BAcAAYABAwlwYXJhZ3JhcGgnAAF7BGxlZnQBKAABggEEa2luZAF3BHRleHQoAAGCAQJwaAF1AncG',
  'b2JqZWN0fQEoAAGCAQNwb3MBdwFNKAABggEFZnJhbWUBdQR9uKhmfZnt3gF9oML4BH2qlZMEJwABggEEYm9keQQHAAGHAQMJ',
  'cGFyYWdyYXBoJwABewVyaWdodAEoAAGJAQRraW5kAXcEdGV4dCgAAYkBAnBoAXUCdwZvYmplY3R9AigAAYkBA3BvcwF3AVMo',
  'AAGJAQVmcmFtZQF1BH2ouPEFfZnt3gF9oML4BH2qlZMEJwABiQEEYm9keQQHAAGOAQMJcGFyYWdyYXBoJwEFcGFnZXMCbDUB',
  'KAABkAEEdHlwZQF3BmxheW91dCgAAZABA3BvcwF3AWUoAAGQAQZwYXJlbnQBdwFtKAABkAEEbmFtZQF3ClRpdGxlIG9ubHkn',
  'AAGQAQhlbGVtZW50cwEnAAGVAQV0aXRsZQEoAAGWAQRraW5kAXcEdGV4dCgAAZYBAnBoAXUCdwV0aXRsZX0AKAABlgEDcG9z',
  'AXcBRycAAZYBBGJvZHkEBwABmgEDCXBhcmFncmFwaCcBBXBhZ2VzAmw2ASgAAZwBBHR5cGUBdwZsYXlvdXQoAAGcAQNwb3MB',
  'dwFrKAABnAEGcGFyZW50AXcBbSgAAZwBBG5hbWUBdwVCbGFuaycAAZwBCGVsZW1lbnRzAScBBXBhZ2VzAnMxASgAAaIBBHR5',
  'cGUBdwVzbGlkZSgAAaIBA3BvcwF3AVYoAAGiAQZwYXJlbnQBdwJsMScAAaIBCGVsZW1lbnRzAScAAaYBBXRpdGxlASgAAacB',
  'BGtpbmQBdwR0ZXh0KAABpwECcGgBdQJ3C2NlbnRlclRpdGxlfQAoAAGnAQNwb3MBdwFHJwABpwEEYm9keQQHAAGrAQMJcGFy',
  'YWdyYXBoJwABpgEDc3ViASgAAa0BBGtpbmQBdwR0ZXh0KAABrQECcGgBdQJ3CHN1YnRpdGxlfQEoAAGtAQNwb3MBdwFNJwAB',
  'rQEEYm9keQQHAAGxAQMJcGFyYWdyYXBoJwABogEFbm90ZXMEBwABswEDCXBhcmFncmFwaAA=',
].join('');

export const seedUpdate = (): Uint8Array => Uint8Array.from(atob(SEED), (char) => char.charCodeAt(0));
