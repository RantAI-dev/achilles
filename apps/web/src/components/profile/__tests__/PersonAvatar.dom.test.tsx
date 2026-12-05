import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render } from '@testing-library/react';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider } from '../../../store/AchillesContext';
import { PersonAvatar } from '../PersonAvatar';

afterEach(cleanup);

describe('PersonAvatar fallback initials', () => {
  it('shows the shared "?" for a person with no name, like the notification center', () => {
    const view = render(
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <PersonAvatar userId="not-in-directory" name="   " />
      </AchillesProvider>
    );
    expect(view.container.textContent).toBe('?');
  });
});
