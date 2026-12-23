import { describe, expect, it } from 'bun:test';
import { teamVisual } from '../teamVisual';

describe('team visual', () => {
  it('reads the kind of team from its name, by whole words', () => {
    expect(teamVisual('Growth Marketing').tone).toBe('cal-tone-pink');
    expect(teamVisual('Finance & Ops').tone).toBe('cal-tone-green');
    expect(teamVisual('IT').Icon).toBe(teamVisual('Engineering').Icon);
    // "Security" contains "it" but is not the IT team.
    expect(teamVisual('Security').Icon).not.toBe(teamVisual('IT').Icon);
  });

  it('keeps the same look for a name it does not know', () => {
    expect(teamVisual('Skunkworks')).toEqual(teamVisual('Skunkworks'));
    expect(teamVisual('Skunkworks').tone).toStartWith('cal-tone-');
  });
});
