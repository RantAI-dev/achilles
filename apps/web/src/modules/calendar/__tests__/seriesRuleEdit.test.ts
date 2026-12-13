// Table tests for day parts, the rule end, UNTIL reading in the series zone, moving the scope
// start onto a chosen weekday, the opening state, touching one part, and the monthly sentence,
// against the pure functions the form resolves each scope with. January 2027: the 4th is a
// Monday, the 7th a Thursday, the 11th a Monday, the 12th a Tuesday, the 17th a Sunday.
import { describe, expect, it } from 'bun:test';
import type { SeriesStart } from '../../../lib/rrule';
import { baseWeekdaysFor, chosenWeekdaysOf, monthlySentence, pickWeekdays, ruleForScope, startOnRuleDay, storedEndOf, storedRuleForCrossing, touchedPartsOf, untilDisplayDate, EMPTY_EDITS, type SeriesRuleEdits } from '../seriesRuleEdit';
import { scopedSave } from './scopedSave';

const timed = (date: string, zone = 'UTC', time = '10:00:00'): SeriesStart => ({ kind: 'timed', startLocal: `${date}T${time}`, timeZone: zone, durationMinutes: 60 });
const allDay = (date: string, end = date): SeriesStart => ({ kind: 'allDay', startOn: date, endOn: end });
const edits = (over: Partial<SeriesRuleEdits> = {}): SeriesRuleEdits => ({ addedWeekdays: [], removedWeekdays: [], ...over });

function ruleFor(args: Partial<Parameters<typeof ruleForScope>[0]> & { storedRule: string }) {
  const scopeStart = args.scopeStart ?? args.basisFormStart ?? timed('2027-01-04');
  const basisOccurrenceStart = args.basisOccurrenceStart ?? scopeStart;
  const basisFormStart = args.basisFormStart ?? basisOccurrenceStart;
  const baseWeekdays = args.baseWeekdays ?? baseWeekdaysFor({ storedRule: args.storedRule, occurrenceStart: basisOccurrenceStart, formStart: basisFormStart });
  return ruleForScope({
    edits: EMPTY_EDITS,
    scope: 'all',
    masterStart: null,
    instanceKey: null,
    ...args,
    baseWeekdays,
    scopeStart,
    basisOccurrenceStart,
    basisFormStart,
  });
}

function sentRule(result: ReturnType<typeof ruleForScope>): string {
  if (result.kind !== 'rule') throw new Error(`expected a rule, got ${result.kind}`);
  return result.rule;
}

describe('day parts', () => {
  const kept: [string, string, SeriesStart, string][] = [
    ['an ordinal such as 2TU', 'FREQ=MONTHLY;BYDAY=2TU;COUNT=10', timed('2027-01-12'), 'FREQ=MONTHLY;INTERVAL=2;BYDAY=2TU;COUNT=10'],
    ['several month days', 'FREQ=MONTHLY;BYMONTHDAY=10,20;COUNT=10', timed('2027-01-10'), 'FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=10,20;COUNT=10'],
    ['the last day (-1)', 'FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=10', timed('2026-12-31'), 'FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=-1;COUNT=10'],
    ['no day part at all', 'FREQ=WEEKLY;COUNT=6', timed('2027-01-04'), 'FREQ=WEEKLY;INTERVAL=2;COUNT=6'],
  ];
  for (const [name, stored, start, expected] of kept) {
    it(`frequency and weekdays untouched keep ${name}, for both scopes`, () => {
      for (const scope of ['all', 'following'] as const) {
        const result = ruleFor({
          storedRule: stored, edits: edits({ interval: 2 }), scope, scopeStart: start,
          basisOccurrenceStart: start, basisFormStart: start, masterStart: start,
          instanceKey: start.kind === 'timed' ? `${start.startLocal.replace('T', 'T')}.000Z` : null,
        });
        expect(sentRule(result)).toBe(expected);
      }
    });
  }

  it('untouched day parts move with the date (MO,TH Thu to Fri gives MO,FR), both scopes', () => {
    const stored = 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6';
    const occ = timed('2027-01-07');
    const fri = timed('2027-01-08');
    const master = timed('2027-01-04');
    expect(sentRule(ruleFor({
      storedRule: stored, scope: 'all', scopeStart: master, basisOccurrenceStart: occ, basisFormStart: fri, masterStart: master,
    }))).toBe('FREQ=WEEKLY;BYDAY=MO,FR;COUNT=6');
    expect(sentRule(ruleFor({
      storedRule: stored, scope: 'following', scopeStart: fri, basisOccurrenceStart: occ, basisFormStart: fri,
      masterStart: master, instanceKey: '2027-01-07T10:00:00.000Z',
    }))).toBe('FREQ=WEEKLY;BYDAY=MO,FR;COUNT=5');
  });

  it('an untouched move the shift refuses is refused for both scopes', () => {
    const stored = 'FREQ=MONTHLY;BYDAY=2MO;COUNT=3';
    for (const scope of ['all', 'following'] as const) {
      const result = ruleFor({
        storedRule: stored, edits: edits({ interval: 2 }), scope,
        scopeStart: timed('2027-01-12'), basisOccurrenceStart: timed('2027-01-11'), basisFormStart: timed('2027-01-12'),
      });
      expect(result.kind).toBe('refuse');
      if (result.kind === 'refuse') expect(result.message).toContain('cannot move');
    }
  });

  it('weekdays touched send the chosen weekdays, for both scopes', () => {
    const stored = 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6';
    for (const scope of ['all', 'following'] as const) {
      expect(sentRule(ruleFor({
        storedRule: stored, edits: edits({ removedWeekdays: [1] }), baseWeekdays: [1, 4], scope,
        scopeStart: timed('2027-01-04'), basisOccurrenceStart: timed('2027-01-04'), basisFormStart: timed('2027-01-04'),
        masterStart: timed('2027-01-04'), instanceKey: '2027-01-04T10:00:00.000Z',
      }))).toBe('FREQ=WEEKLY;BYDAY=TH;COUNT=6');
    }
  });

  it('frequency changed to monthly sends the day of each scope start', () => {
    const stored = 'FREQ=WEEKLY;BYDAY=MO;COUNT=3';
    const occ = timed('2027-01-11');
    expect(sentRule(ruleFor({
      storedRule: stored, edits: edits({ freq: 'monthly' }), scope: 'all', scopeStart: timed('2027-01-04'),
      basisOccurrenceStart: occ, basisFormStart: occ, masterStart: timed('2027-01-04'),
    }))).toBe('FREQ=MONTHLY;BYMONTHDAY=4;COUNT=3');
    expect(sentRule(ruleFor({
      storedRule: stored, edits: edits({ freq: 'monthly' }), scope: 'following', scopeStart: occ,
      basisOccurrenceStart: occ, basisFormStart: occ, masterStart: timed('2027-01-04'), instanceKey: '2027-01-11T10:00:00.000Z',
    }))).toBe('FREQ=MONTHLY;BYMONTHDAY=11;COUNT=2');
  });

  for (const [freq, code] of [['daily', 'DAILY'], ['yearly', 'YEARLY']] as const) {
    it(`frequency changed to ${freq} sends no day part`, () => {
      expect(sentRule(ruleFor({
        storedRule: 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6', edits: edits({ freq }), scope: 'all',
        scopeStart: timed('2027-01-04'), basisOccurrenceStart: timed('2027-01-04'), basisFormStart: timed('2027-01-04'),
      }))).toBe(`FREQ=${code};COUNT=6`);
    });
  }
});

describe('the end of the rule', () => {
  it('COUNT untouched: "all" keeps the count, "following" recounts the tail (10 opened on the 4th gives 7)', () => {
    const stored = 'FREQ=WEEKLY;BYDAY=MO;COUNT=10';
    const master = timed('2026-12-07');
    const occ = timed('2026-12-28');
    expect(sentRule(ruleFor({
      storedRule: stored, edits: edits({ interval: 2 }), scope: 'all', scopeStart: master,
      basisOccurrenceStart: occ, basisFormStart: occ, masterStart: master, instanceKey: '2026-12-28T10:00:00.000Z',
    }))).toBe('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO;COUNT=10');
    expect(sentRule(ruleFor({
      storedRule: stored, edits: edits({ interval: 2 }), scope: 'following', scopeStart: occ,
      basisOccurrenceStart: occ, basisFormStart: occ, masterStart: master, instanceKey: '2026-12-28T10:00:00.000Z',
    }))).toBe('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO;COUNT=7');
  });

  it('UNTIL untouched sends the same end instant for both scopes', () => {
    const stored = 'FREQ=WEEKLY;UNTIL=20270104T010000Z';
    const jakarta = (date: string) => timed(date, 'Asia/Jakarta', '08:00:00');
    for (const [scope, scopeStart] of [['all', jakarta('2026-12-07')], ['following', jakarta('2026-12-14')]] as const) {
      expect(sentRule(ruleFor({
        storedRule: stored, edits: edits({ interval: 2 }), scope, scopeStart,
        basisOccurrenceStart: jakarta('2026-12-14'), basisFormStart: jakarta('2026-12-14'),
        masterStart: jakarta('2026-12-07'), instanceKey: '2026-12-14T01:00:00.000Z',
      }))).toBe('FREQ=WEEKLY;INTERVAL=2;UNTIL=20270104T010000Z');
    }
  });

  it('COUNT touched is sent as typed for both scopes, counted from the opened occurrence', () => {
    const stored = 'FREQ=WEEKLY;BYDAY=MO;COUNT=5';
    const occ = timed('2026-12-21');
    for (const [scope, scopeStart] of [['all', timed('2026-12-07')], ['following', occ]] as const) {
      expect(sentRule(ruleFor({
        storedRule: stored, edits: edits({ end: { kind: 'count', count: 2 } }), scope, scopeStart,
        basisOccurrenceStart: occ, basisFormStart: occ, masterStart: timed('2026-12-07'), instanceKey: '2026-12-21T10:00:00.000Z',
      }))).toBe('FREQ=WEEKLY;BYDAY=MO;COUNT=2');
    }
  });

  it('UNTIL touched is inclusive, written at each scope start time (timed) or as a plain date (all-day)', () => {
    const stored = 'FREQ=WEEKLY;BYDAY=MO;COUNT=5';
    const jakarta = (date: string, time = '08:00:00') => timed(date, 'Asia/Jakarta', time);
    const occ = jakarta('2026-12-14');
    for (const [scope, scopeStart] of [['all', jakarta('2026-12-07')], ['following', occ]] as const) {
      expect(sentRule(ruleFor({
        storedRule: stored, edits: edits({ end: { kind: 'until', date: '2027-01-04' } }), scope, scopeStart,
        basisOccurrenceStart: occ, basisFormStart: occ, masterStart: jakarta('2026-12-07'),
      }))).toBe('FREQ=WEEKLY;BYDAY=MO;UNTIL=20270104T010000Z');
    }
    expect(sentRule(ruleFor({
      storedRule: stored, edits: edits({ end: { kind: 'until', date: '2027-01-04' } }), scope: 'following',
      scopeStart: jakarta('2026-12-14', '09:30:00'), basisOccurrenceStart: occ, basisFormStart: occ,
    }))).toBe('FREQ=WEEKLY;BYDAY=MO;UNTIL=20270104T023000Z');
    for (const scope of ['all', 'following'] as const) {
      expect(sentRule(ruleFor({
        storedRule: 'FREQ=DAILY;COUNT=5', edits: edits({ end: { kind: 'until', date: '2026-12-13' } }), scope,
        scopeStart: allDay('2026-12-07'), basisOccurrenceStart: allDay('2026-12-07'), basisFormStart: allDay('2026-12-07'),
      }))).toBe('FREQ=DAILY;UNTIL=20261213');
    }
  });
});

describe('UNTIL is read in the series zone', () => {
  const jakarta8 = timed('2026-12-07', 'Asia/Jakarta', '08:00:00');
  const cases: [string, string, string, SeriesStart][] = [
    ['at the start time', 'FREQ=WEEKLY;UNTIL=20270104T010000Z', '2027-01-04', jakarta8],
    ['earlier in the day than the start time', 'FREQ=WEEKLY;UNTIL=20270104T000000Z', '2027-01-03', jakarta8],
    ['later in the day than the start time', 'FREQ=WEEKLY;UNTIL=20270104T020000Z', '2027-01-04', jakarta8],
    ['all-day plain date', 'FREQ=DAILY;UNTIL=20270104', '2027-01-04', allDay('2026-12-07')],
  ];
  for (const [name, stored, expected, start] of cases) {
    it(`timed and all-day: ${name} shows ${expected}`, () => {
      expect(untilDisplayDate(stored, start)).toBe(expected);
      expect(storedEndOf(stored, start)).toEqual({ kind: 'until', date: expected });
    });
  }

  it('an UNTIL earlier than the start time is kept as that instant when untouched, both scopes', () => {
    const stored = 'FREQ=WEEKLY;UNTIL=20270104T000000Z';
    for (const scope of ['all', 'following'] as const) {
      expect(sentRule(ruleFor({
        storedRule: stored, edits: edits({ interval: 2 }), scope, scopeStart: jakarta8,
        basisOccurrenceStart: jakarta8, basisFormStart: jakarta8,
      }))).toBe('FREQ=WEEKLY;INTERVAL=2;UNTIL=20270104T000000Z');
    }
  });
});

describe('the scope start moves onto a chosen weekday', () => {
  it('Thursday changed to Friday: the following (and all) start moves to Friday', () => {
    expect(startOnRuleDay({ start: timed('2027-01-07'), weekdays: [5], apply: true })).toEqual(timed('2027-01-08'));
  });

  it('MO,TH from Monday changed to TH: "all" starts Thursday', () => {
    expect(startOnRuleDay({ start: timed('2027-01-04'), weekdays: [4], apply: true })).toEqual(timed('2027-01-07'));
  });

  it('no move when already on a chosen weekday, when not applied, or for an all-day span keeps its length', () => {
    expect(startOnRuleDay({ start: timed('2027-01-08'), weekdays: [5], apply: true })).toEqual(timed('2027-01-08'));
    expect(startOnRuleDay({ start: timed('2027-01-07'), weekdays: [5], apply: false })).toEqual(timed('2027-01-07'));
    expect(startOnRuleDay({ start: allDay('2027-01-04', '2027-01-05'), weekdays: [4], apply: true })).toEqual(allDay('2027-01-07', '2027-01-08'));
  });

  it('weekdays touched and the adjustment refuses: "all" starts on the master Monday (whole weeks fallback)', () => {
    const start = scopedSave({
      body: { title: 'Design review', startLocal: '2027-01-11T10:00:00', timeZone: 'UTC', durationMinutes: 60 },
      row: { id: 'master', seriesId: 'master', rrule: 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6', recurrenceInstanceStart: '2027-01-07T10:00:00.000Z' },
      scope: 'all',
      occurrenceStart: timed('2027-01-07'),
      masterStart: timed('2027-01-04'),
      startTouched: true,
      storedRule: 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6',
      edits: edits({ removedWeekdays: [4] }),
    }).resolution.start;
    expect(start).toEqual(timed('2027-01-04'));
  });

  it('a Sunday rule from a Los Angeles form starts Sunday 10:00 in Jakarta', () => {
    const start = scopedSave({
      body: { title: 'Design review', startLocal: '2027-01-10T19:00:00', timeZone: 'America/Los_Angeles', durationMinutes: 60 },
      row: { id: 'master', seriesId: 'master', rrule: 'FREQ=WEEKLY;COUNT=6', recurrenceInstanceStart: '2027-01-11T03:00:00.000Z' },
      scope: 'following',
      occurrenceStart: timed('2027-01-11', 'Asia/Jakarta'),
      masterStart: timed('2027-01-04', 'Asia/Jakarta'),
      storedRule: 'FREQ=WEEKLY;COUNT=6',
      edits: edits({ addedWeekdays: [7], removedWeekdays: [1], end: { kind: 'count', count: 4 } }),
    }).resolution.start;
    expect(start).toEqual(timed('2027-01-17', 'Asia/Jakarta'));
  });
});

describe('the opening state and touching one part', () => {
  it('a daily series moved Mon to Tue and made weekly carries Tuesday, with no master consulted for the chips', () => {
    const stored = 'FREQ=DAILY;COUNT=20';
    const occ = timed('2027-01-11');
    const tue = timed('2027-01-12');
    const base = baseWeekdaysFor({ storedRule: stored, occurrenceStart: occ, formStart: tue });
    expect(base).toEqual([2]);
    expect(sentRule(ruleFor({
      storedRule: stored, edits: edits({ freq: 'weekly' }), baseWeekdays: base, scope: 'following', scopeStart: tue,
      basisOccurrenceStart: occ, basisFormStart: tue, masterStart: timed('2027-01-04'), instanceKey: '2027-01-11T10:00:00.000Z',
    }))).toBe('FREQ=WEEKLY;BYDAY=TU;COUNT=13');
  });

  it('after the date moves Monday to Tuesday the base chips show Tuesday', () => {
    expect(baseWeekdaysFor({
      storedRule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=5', occurrenceStart: timed('2026-12-14'), formStart: timed('2026-12-15'),
    })).toEqual([2]);
  });

  it('a typed count sends the same body whether typed before or after the move (same edits, moved basis)', () => {
    const stored = 'FREQ=WEEKLY;BYDAY=MO;COUNT=5';
    expect(sentRule(ruleFor({
      storedRule: stored, edits: edits({ end: { kind: 'count', count: 2 } }), scope: 'following', scopeStart: timed('2026-12-15'),
      basisOccurrenceStart: timed('2026-12-14'), basisFormStart: timed('2026-12-15'),
      masterStart: timed('2026-12-07'), instanceKey: '2026-12-14T10:00:00.000Z',
    }))).toBe('FREQ=WEEKLY;BYDAY=TU;COUNT=2');
  });

  it('MO,TH with Wednesday added and Thursday moved to Friday sends MO,WE,FR in either order', () => {
    const stored = 'FREQ=WEEKLY;BYDAY=MO,TH;COUNT=6';
    const occ = timed('2026-12-10');
    const fri = timed('2026-12-11');
    // Wednesday first: chips before the move, then the same added set over the shifted base.
    expect(chosenWeekdaysOf(edits({ addedWeekdays: [3] }), baseWeekdaysFor({ storedRule: stored, occurrenceStart: occ, formStart: occ }))).toEqual([1, 3, 4]);
    const baseAfterMove = baseWeekdaysFor({ storedRule: stored, occurrenceStart: occ, formStart: fri });
    expect(baseAfterMove).toEqual([1, 5]);
    expect(chosenWeekdaysOf(edits({ addedWeekdays: [3] }), baseAfterMove)).toEqual([1, 3, 5]);
    // Date first: the same added set over the shifted base gives the same rule.
    expect(sentRule(ruleFor({
      storedRule: stored, edits: edits({ addedWeekdays: [3] }), baseWeekdays: baseAfterMove, scope: 'following', scopeStart: fri,
      basisOccurrenceStart: occ, basisFormStart: fri, masterStart: timed('2026-12-07'), instanceKey: '2026-12-10T10:00:00.000Z',
    }))).toBe('FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=5');
  });

  it('date moved Monday to Tuesday, then Monday picked and Tuesday cleared keeps Monday', () => {
    const base = [2];
    const chosen = chosenWeekdaysOf(edits({ addedWeekdays: [1], removedWeekdays: [2] }), base);
    expect(chosen).toEqual([1]);
    const touched = touchedPartsOf({
      storedRule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=5', edits: edits({ addedWeekdays: [1], removedWeekdays: [2] }),
      baseWeekdays: base, occurrenceStart: timed('2026-12-14'),
    });
    expect(touched.weekdays).toBe(true);
    expect(startOnRuleDay({ start: timed('2026-12-15'), weekdays: chosen, apply: touched.weekdays })).toEqual(timed('2026-12-21'));
  });

  it('choosing Weekly, toggling a day and going back to the stored monthly leaves nothing touched', () => {
    const touched = touchedPartsOf({
      storedRule: 'FREQ=MONTHLY;BYMONTHDAY=7;COUNT=4',
      edits: edits({ freq: 'monthly', addedWeekdays: [5] }),
      baseWeekdays: [1],
      occurrenceStart: timed('2026-12-07'),
    });
    expect(touched.freq).toBe(false);
    expect(touched.weekdays).toBe(false);
    expect(touched.any).toBe(false);
  });
});

describe('the monthly sentence', () => {
  const cases: [string, string, string][] = [
    ['FREQ=MONTHLY;BYDAY=2TU;COUNT=10', 'monthly', 'Repeats on the second Tuesday of the month.'],
    ['FREQ=MONTHLY;BYMONTHDAY=10,20;COUNT=10', 'monthly', 'Repeats on day 10 and 20 of the month.'],
    ['FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=10', 'monthly', 'Repeats on the last day of the month.'],
    ['FREQ=MONTHLY;BYDAY=-1FR;COUNT=10', 'monthly', 'Repeats on the last Friday of the month.'],
    ['FREQ=MONTHLY;COUNT=10', 'monthly', 'Repeats on the same day of the month as the start.'],
  ];
  for (const [stored, chosenFreq, expected] of cases) {
    it(`${stored} reads "${expected}"`, () => {
      expect(monthlySentence({ storedRule: stored, chosenFreq: chosenFreq as 'monthly', freqTouched: false })).toBe(expected);
    });
  }

  it('monthly chosen now keeps today\'s sentence', () => {
    expect(monthlySentence({ storedRule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=3', chosenFreq: 'monthly', freqTouched: true }))
      .toBe('Repeats on the same day of the month as the start.');
    expect(monthlySentence({ storedRule: 'FREQ=MONTHLY;BYDAY=2TU;COUNT=3', chosenFreq: 'weekly', freqTouched: true })).toBeNull();
  });
});

describe('weekday clicks between date moves', () => {
  /** Plays clicks on a weekday and moves to a date over one series, and returns the days shown after each step. */
  const play = (storedRule: string, steps: (number | string)[]): number[][] => {
    const occurrenceStart = timed('2026-12-14');
    let state: SeriesRuleEdits = EMPTY_EDITS;
    let formStart = occurrenceStart;
    return steps.map((step) => {
      const base = () => baseWeekdaysFor({ storedRule, occurrenceStart, formStart });
      if (typeof step === 'string') formStart = timed(step);
      else {
        const shown = chosenWeekdaysOf(state, base());
        state = pickWeekdays(state, base(), shown.includes(step) ? shown.filter((w) => w !== step) : [...shown, step]);
      }
      return chosenWeekdaysOf(state, base());
    });
  };

  it('the replaced Monday picked again stays through the next move', () => {
    expect(play('FREQ=WEEKLY;BYDAY=MO;COUNT=6', [2, 1, '2026-12-15', 1, '2026-12-16'])).toEqual([[1, 2], [2], [2], [1, 2], [1, 3]]);
  });

  it('a pick that was undone does not hold on to the old Monday', () => {
    expect(play('FREQ=WEEKLY;BYDAY=MO;COUNT=6', [2, 2, '2026-12-15', 3, '2026-12-16'])).toEqual([[1, 2], [1], [2], [2, 3], [2, 3]]);
  });

  it("the event's own day picked again moves with the date", () => {
    expect(play('FREQ=WEEKLY;BYDAY=MO;COUNT=6', [1, '2026-12-15', 2, '2026-12-16'])).toEqual([[], [], [2], [3]]);
  });

  it('the replaced Monday cleared again does not return on the next move', () => {
    expect(play('FREQ=WEEKLY;BYDAY=MO;COUNT=6', [2, '2026-12-16', 1, 1, '2026-12-15'])).toEqual([[1, 2], [2, 3], [1, 2, 3], [2, 3], [2, 3]]);
  });
});

describe('untouched UNTIL follows a scope start time or all-day change when a rule is sent', () => {
  const jakarta = (date: string, time = '10:00:00') => timed(date, 'Asia/Jakarta', time);
  const stored = 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125T030000Z';

  it('interval changed + later time moves UNTIL to the new time for both scopes', () => {
    expect(sentRule(ruleFor({
      storedRule: stored, edits: edits({ interval: 3 }), scope: 'all',
      scopeStart: jakarta('2027-01-04', '15:00:00'),
      basisOccurrenceStart: jakarta('2027-01-11'),
      basisFormStart: jakarta('2027-01-11', '15:00:00'),
      masterStart: jakarta('2027-01-04'),
    }))).toBe('FREQ=WEEKLY;INTERVAL=3;BYDAY=MO;UNTIL=20270125T080000Z');

    expect(sentRule(ruleFor({
      storedRule: stored, edits: edits({ interval: 3 }), scope: 'following',
      scopeStart: jakarta('2027-01-11', '15:00:00'),
      basisOccurrenceStart: jakarta('2027-01-11'),
      basisFormStart: jakarta('2027-01-11', '15:00:00'),
      masterStart: jakarta('2027-01-04'),
      instanceKey: '2027-01-11T03:00:00.000Z',
    }))).toBe('FREQ=WEEKLY;INTERVAL=3;BYDAY=MO;UNTIL=20270125T080000Z');
  });

  it('weekday shifted by a moved date + all-day switch converts UNTIL to a plain date', () => {
    expect(sentRule(ruleFor({
      storedRule: stored, scope: 'all',
      scopeStart: allDay('2027-01-05'),
      basisOccurrenceStart: jakarta('2027-01-11'),
      basisFormStart: allDay('2027-01-12'),
      masterStart: jakarta('2027-01-04'),
    }))).toBe('FREQ=WEEKLY;BYDAY=TU;UNTIL=20270125');
  });

  it('chosen end date on a DST-skipped time keeps the date without refusing', () => {
    const ny = (date: string, time = '02:30:00') => timed(date, 'America/New_York', time);
    expect(sentRule(ruleFor({
      storedRule: 'FREQ=WEEKLY;BYDAY=SU;COUNT=4',
      edits: edits({ end: { kind: 'until', date: '2027-03-14' } }),
      scope: 'all',
      scopeStart: ny('2027-03-07'),
      basisOccurrenceStart: ny('2027-03-07'),
      basisFormStart: ny('2027-03-07'),
      masterStart: ny('2027-03-07'),
    }))).toBe('FREQ=WEEKLY;BYDAY=SU;UNTIL=20270314T073000Z');
  });
});

describe('storedRuleForCrossing', () => {
  const SUNDAYS = 'FREQ=WEEKLY;BYDAY=SU;UNTIL=20270125T020000Z';
  const master = timed('2027-01-03', 'America/New_York', '21:00:00');
  const opened = timed('2027-01-10', 'America/New_York', '21:00:00');

  it('moves UNTIL forward or backward by the crossing difference only', () => {
    expect(storedRuleForCrossing({
      storedRule: SUNDAYS,
      formStart: timed('2027-01-11', 'Asia/Jakarta', '15:00:00'),
      openedStart: opened,
      oldStart: master,
    })).toEqual({ rule: 'FREQ=WEEKLY;BYDAY=SU;UNTIL=20270126T020000Z', endMoved: true });

    expect(storedRuleForCrossing({
      storedRule: 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20270131T080000Z',
      formStart: timed('2027-01-11', 'Asia/Jakarta', '09:00:00'),
      openedStart: timed('2027-01-11', 'America/New_York', '03:00:00'),
    })).toEqual({ rule: 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20270130T080000Z', endMoved: true });
  });

  it('returns the stored rule unchanged when the viewer moved the date too, or left the start alone', () => {
    // Viewer moved Mon 11 -> Tue 12 in Jakarta (NY Sun 10 -> Mon 11): both moved +1 day, crossing is 0.
    expect(storedRuleForCrossing({
      storedRule: SUNDAYS,
      formStart: timed('2027-01-12', 'Asia/Jakarta', '09:00:00'),
      openedStart: opened,
    })).toEqual({ rule: SUNDAYS, endMoved: false });

    // Untouched start (same instant as opened) and duration-only edit give crossing 0.
    expect(storedRuleForCrossing({
      storedRule: SUNDAYS,
      formStart: { kind: 'timed', startLocal: '2027-01-11T09:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 90 },
      openedStart: opened,
    })).toEqual({ rule: SUNDAYS, endMoved: false });

    expect(storedRuleForCrossing({
      storedRule: SUNDAYS,
      formStart: timed('2027-01-11', 'Asia/Jakarta', '15:00:00'),
      openedStart: opened,
      startTouched: false,
    })).toEqual({ rule: SUNDAYS, endMoved: false });
  });

  it('uses the viewer date in both terms for timed-to-all-day and returns 0 when opened is all-day', () => {
    expect(storedRuleForCrossing({
      storedRule: SUNDAYS,
      formStart: allDay('2027-01-11'),
      openedStart: opened,
      viewerTimeZone: 'Asia/Jakarta',
    })).toEqual({ rule: 'FREQ=WEEKLY;BYDAY=SU;UNTIL=20270126T020000Z', endMoved: true });

    expect(storedRuleForCrossing({
      storedRule: 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125',
      formStart: timed('2027-01-11', 'Asia/Jakarta', '15:00:00'),
      openedStart: allDay('2027-01-11'),
    })).toEqual({ rule: 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125', endMoved: false });
  });

  it('leaves COUNT and endless rules untouched', () => {
    const form = timed('2027-01-11', 'Asia/Jakarta', '15:00:00');
    expect(storedRuleForCrossing({
      storedRule: 'FREQ=WEEKLY;BYDAY=SU;COUNT=4',
      formStart: form,
      openedStart: opened,
    })).toEqual({ rule: 'FREQ=WEEKLY;BYDAY=SU;COUNT=4', endMoved: false });
    expect(storedRuleForCrossing({
      storedRule: 'FREQ=WEEKLY;BYDAY=SU',
      formStart: form,
      openedStart: opened,
    })).toEqual({ rule: 'FREQ=WEEKLY;BYDAY=SU', endMoved: false });
  });

  it('uses the opened exception row for crossing and the master start for UNTIL', () => {
    // Master is Sun 21:00 NY (Mon 09:00 Jakarta). Exception was moved to Mon 22:00 NY (Tue 10:00 Jakarta).
    const movedOpened = timed('2027-01-11', 'America/New_York', '22:00:00');
    const form = timed('2027-01-12', 'Asia/Jakarta', '15:00:00');
    expect(storedRuleForCrossing({
      storedRule: SUNDAYS,
      formStart: form,
      openedStart: movedOpened,
      oldStart: master,
    })).toEqual({ rule: 'FREQ=WEEKLY;BYDAY=SU;UNTIL=20270126T020000Z', endMoved: true });

    // Exception moved to Mon 04:00 NY (Mon 16:00 Jakarta) in a 03:00 NY series, then moved back to 09:00 Jakarta (Sun 21:00 NY).
    const monMaster = timed('2027-01-04', 'America/New_York', '03:00:00');
    const monMoved = timed('2027-01-11', 'America/New_York', '04:00:00');
    const saved = scopedSave({
      body: { title: 'Sync', startLocal: '2027-01-11T09:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60 },
      row: { id: 'exc-1', seriesId: 'master-1', rrule: null, recurrenceInstanceStart: '2027-01-11T08:00:00.000Z' },
      scope: 'following',
      masterStart: monMaster,
      occurrenceStart: monMoved,
      startTouched: true,
      storedRule: 'FREQ=WEEKLY;BYDAY=MO;UNTIL=20270131T080000Z',
    });
    expect(saved.refuse).toBeNull();
    expect(saved.request?.body.rrule).toBe('FREQ=WEEKLY;BYDAY=SU;UNTIL=20270131T020000Z');
  });

  it('handles a daylight-saving day when crossing midnight and when leaving a repeated hour alone', () => {
    // Spring-forward night in New York (2027-03-14): Sat 23:30 NY -> Sun 03:30 EDT (11:30 -> 14:30 Jakarta).
    expect(storedRuleForCrossing({
      storedRule: 'FREQ=WEEKLY;BYDAY=SA;UNTIL=20270321T033000Z',
      formStart: timed('2027-03-14', 'Asia/Jakarta', '14:30:00'),
      openedStart: timed('2027-03-13', 'America/New_York', '23:30:00'),
      oldStart: timed('2027-03-06', 'America/New_York', '23:30:00'),
    })).toEqual({ rule: 'FREQ=WEEKLY;BYDAY=SA;UNTIL=20270322T033000Z', endMoved: true });

    // Moved UNTIL landing on a DST-skipped hour resolves forward like rule expansion.
    expect(storedRuleForCrossing({
      storedRule: 'FREQ=WEEKLY;BYDAY=SU;UNTIL=20270314T063000Z',
      formStart: timed('2027-03-07', 'Asia/Jakarta', '15:00:00'),
      openedStart: timed('2027-03-06', 'America/New_York', '22:00:00'),
      oldStart: timed('2027-03-07', 'America/New_York', '02:30:00'),
    })).toEqual({ rule: 'FREQ=WEEKLY;BYDAY=SU;UNTIL=20270314T073000Z', endMoved: true });

    // Fall-back repeated hour in viewer zone left alone gives crossing 0.
    expect(storedRuleForCrossing({
      storedRule: 'FREQ=WEEKLY;BYDAY=SU;UNTIL=20271114T093000Z',
      formStart: timed('2027-11-07', 'America/Los_Angeles', '01:30:00'),
      openedStart: timed('2027-11-07', 'Asia/Jakarta', '16:30:00'),
    })).toEqual({ rule: 'FREQ=WEEKLY;BYDAY=SU;UNTIL=20271114T093000Z', endMoved: false });
  });

  it('sends rrule for a plain daily crossing in both scopes and sends none with crossing 0', () => {
    const daily = 'FREQ=DAILY;UNTIL=20270125T020000Z';
    const dailyMaster = timed('2027-01-17', 'America/New_York', '21:00:00');
    const dailyOpened = timed('2027-01-18', 'America/New_York', '21:00:00');
    for (const scope of ['all', 'following'] as const) {
      const crossed = scopedSave({
        body: { title: 'Daily', startLocal: '2027-01-19T15:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60 },
        row: { id: 'm', seriesId: 'm', rrule: daily, recurrenceInstanceStart: '2027-01-19T02:00:00.000Z' },
        scope,
        masterStart: dailyMaster,
        occurrenceStart: dailyOpened,
        startTouched: true,
        storedRule: daily,
      });
      expect(crossed.request?.body.rrule).toBe('FREQ=DAILY;UNTIL=20270125T080000Z');

      const sameDay = scopedSave({
        body: { title: 'Daily', startLocal: '2027-01-19T10:00:00', timeZone: 'Asia/Jakarta', durationMinutes: 60 },
        row: { id: 'm', seriesId: 'm', rrule: daily, recurrenceInstanceStart: '2027-01-19T02:00:00.000Z' },
        scope,
        masterStart: dailyMaster,
        occurrenceStart: dailyOpened,
        startTouched: true,
        storedRule: daily,
      });
      expect(sameDay.request?.body).not.toHaveProperty('rrule');
    }
  });
});
