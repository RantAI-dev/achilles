import { describe, expect, it } from 'bun:test';
import { findTeamLook, teamVisual } from '../teamVisual';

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

  it('draws what was picked over the automatic look, part by part', () => {
    expect(teamVisual('Finance', { icon: 'rocket' }).Icon).toBe(teamVisual('Sales', { icon: 'rocket' }).Icon);
    expect(teamVisual('Finance', { icon: 'rocket' }).tone).toBe('cal-tone-green');
    expect(teamVisual('Finance', { icon: '🦖', color: 'red' })).toMatchObject({ emoji: '🦖', tone: 'cal-tone-red' });
    // An icon or colour a newer version added falls back to the automatic one.
    expect(teamVisual('Finance', { icon: 'not-in-this-set', color: 'mauve' })).toEqual(teamVisual('Finance'));
  });

  it('never shows the icon of another team with the same name', () => {
    const teams = [
      { id: '1', name: 'Design', icon: 'star' },
      { id: '2', name: 'Design', icon: 'heart' },
      { id: '3', name: 'Legal', icon: 'scale' },
    ];
    expect(findTeamLook(teams, 'Design', '2')?.icon).toBe('heart');
    expect(findTeamLook(teams, 'Design')).toBeUndefined();
    expect(findTeamLook(teams, 'Legal')?.icon).toBe('scale');
  });
});
