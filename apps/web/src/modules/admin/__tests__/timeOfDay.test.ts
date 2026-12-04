import { describe, expect, it } from 'bun:test';
import { filterTimeSteps, parseTimeOfDay, TIME_STEPS } from '../timeOfDay';

describe('parseTimeOfDay', () => {
  it.each([
    ['9', '09:00'],
    ['9:30', '09:30'],
    ['930', '09:30'],
    ['0930', '09:30'],
    ['9.30', '09:30'],
    ['18:45', '18:45'],
    ['9.30 pm', '21:30'],
    ['9pm', '21:00'],
    ['12am', '00:00'],
    ['12 pm', '12:00'],
  ])('reads %p as %p', (typed, expected) => {
    expect(parseTimeOfDay(typed)).toBe(expected);
  });

  it('refuses text that is not a time', () => {
    expect(parseTimeOfDay('')).toBeNull();
    expect(parseTimeOfDay('soon')).toBeNull();
    expect(parseTimeOfDay('25:00')).toBeNull();
    expect(parseTimeOfDay('9:75')).toBeNull();
    expect(parseTimeOfDay('13 pm')).toBeNull();
  });

  it('accepts 24:00 only for the end of a working day', () => {
    expect(parseTimeOfDay('24:00')).toBeNull();
    expect(parseTimeOfDay('24:00', true)).toBe('24:00');
  });
});

describe('filterTimeSteps', () => {
  it('has 96 steps of 15 minutes', () => {
    expect(TIME_STEPS.length).toBe(96);
    expect(TIME_STEPS[0]).toBe('00:00');
    expect(TIME_STEPS[95]).toBe('23:45');
  });

  it('shows the parsed time when the text parses', () => {
    expect(filterTimeSteps('9.30 pm', TIME_STEPS, false)).toEqual(['21:30']);
  });

  it('narrows by typed digits when the text does not parse', () => {
    const steps = filterTimeSteps('93', TIME_STEPS, false);
    expect(steps).toContain('09:30');
    expect(steps.every((s) => s.replace(/\D/g, '').includes('93'))).toBe(true);
  });
});
