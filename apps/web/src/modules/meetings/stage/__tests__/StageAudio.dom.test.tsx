import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render } from '@testing-library/react';
import { StageAudio } from '../StageAudio';
import { ANA, BUDI, ME, fakeMedia, person } from './stageFixtures';

afterEach(() => {
  cleanup();
});

describe('StageAudio', () => {
  it('renders one audio per remote with the mic on, and attaches the microphone', () => {
    const media = fakeMedia([ME, ANA, BUDI, person('citra', { micOn: false })]);
    const { container } = render(<StageAudio session={media.session} />);
    expect(container.querySelectorAll('audio')).toHaveLength(2);
    expect(media.attached.map((a) => [a.identity, a.source])).toEqual([
      ['ana', 'microphone'],
      ['budi', 'microphone'],
    ]);
  });

  it('renders no audio for the local user', () => {
    const media = fakeMedia([ME]);
    const { container } = render(<StageAudio session={media.session} />);
    expect(container.querySelectorAll('audio')).toHaveLength(0);
  });

  it('renders nothing without a session', () => {
    const { container } = render(<StageAudio session={null} />);
    expect(container.innerHTML).toBe('');
  });
});
