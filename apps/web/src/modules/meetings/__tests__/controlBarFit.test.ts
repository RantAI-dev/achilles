import { describe, expect, it } from 'bun:test';
import { barFits, controlBarTier, rowFits, type ControlBarWidths } from '../controlBarFit';

describe('barFits', () => {
  // A host before join: about 589 px of centre buttons, 120 px for Participants + Host controls.
  it('wraps a 500 px bar, which the old 480 px rule kept on one row and cut off', () => {
    expect(barFits(500, 589, 120)).toBe(false);
    expect(barFits(700, 589, 120)).toBe(false);
  });

  it('keeps one row when the side zones fit beside the centre', () => {
    expect(barFits(1280, 589, 120)).toBe(true);
    expect(barFits(589 + 48 + 240, 589, 120)).toBe(true);
    expect(barFits(589 + 48 + 239, 589, 120)).toBe(false);
  });
});

describe('rowFits', () => {
  it('needs the three zones plus the 48 px of padding and gaps', () => {
    expect(rowFits(1000, 140, 589, 223)).toBe(true);
    expect(rowFits(999, 140, 589, 223)).toBe(false);
  });
});

// A recording host: a labelled centre near 1048 px, icon-only near 474 px, the compact More
// centre near 274 px, about 115 px of title and 256 px of right zone. Panel closed leaves
// roughly the viewport minus 40 px for the bar; panel open, minus 440 px.
const HOST: ControlBarWidths = { left: 115, labeled: 1048, icon: 474, more: 274, side: 256 };
const GUEST: ControlBarWidths = { left: 115, labeled: 850, icon: 388, more: 274, side: 208 };

describe('controlBarTier', () => {
  it('keeps the labelled centre on a 1920 px bar, panel open or closed', () => {
    expect(controlBarTier(1880, HOST)).toBe('labeled');
    expect(controlBarTier(1520, HOST)).toBe('labeled');
    expect(controlBarTier(1520, GUEST)).toBe('labeled');
  });

  it('drops the words before More: icon-only at 1280 and 1440 px bars', () => {
    expect(controlBarTier(1720, HOST)).toBe('labeled');
    expect(controlBarTier(1360, HOST)).toBe('icon');
    expect(controlBarTier(1400, HOST)).toBe('icon');
    expect(controlBarTier(1000, HOST)).toBe('icon');
    expect(controlBarTier(1240, HOST)).toBe('icon');
    expect(controlBarTier(840, GUEST)).toBe('icon');
  });

  it('uses More, still one row, when even the icon-only centre cannot fit (1280 px, panel open, host)', () => {
    expect(controlBarTier(840, HOST)).toBe('more');
  });

  it('wraps only below 480 px or when the compact centre cannot fit either', () => {
    expect(controlBarTier(479, HOST)).toBe('narrow');
    expect(controlBarTier(480, HOST)).toBe('narrow');
    expect(controlBarTier(700, HOST)).toBe('more');
    // 684 px drops the 115 px title zone (115 + 274 + 256 + 48 = 693) but the compact centre
    // still fits one row without it (0 + 274 + 256 + 48 = 578).
    expect(controlBarTier(684, HOST)).toBe('more-compact');
    expect(controlBarTier(578, HOST)).toBe('more-compact');
    expect(controlBarTier(577, HOST)).toBe('narrow');
  });

  it('keeps one row at 1280 px with the side panel open (594 px bar) by hiding the title zone', () => {
    // Real 1280x900 browser, panel open: left 140 + more 260 + side 190 + 48 chrome = 638 > 594,
    // but without the title zone 0 + 260 + 190 + 48 = 498 fits, so the bar must not wrap.
    const widths: ControlBarWidths = { left: 140, labeled: 1048, icon: 474, more: 260, side: 190 };
    expect(controlBarTier(594, widths)).toBe('more-compact');
  });

  it('treats an unmeasured centre as fitting, so the bar measures that tier first', () => {
    const unmeasured: ControlBarWidths = { left: 0, labeled: 0, icon: 0, more: 0, side: 0 };
    expect(controlBarTier(1280, unmeasured)).toBe('labeled');
    expect(controlBarTier(700, unmeasured)).toBe('labeled');
  });

  it('demands slack before choosing labels, so an exactly-fitting labelled centre stays icon-only', () => {
    // 1280 - 48 chrome - 115 left - 256 side = 861: labels fit with nothing spare.
    expect(controlBarTier(1280, { ...HOST, labeled: 861 })).toBe('icon');
    expect(controlBarTier(1280, { ...HOST, labeled: 845 })).toBe('labeled');
  });
});
