// The list of what was left out, shared with the export buttons.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import { LeftOutList } from '../LeftOutList';

afterEach(cleanup);

describe('LeftOutList', () => {
  it('words known keys and adds up every unknown one as "Other content"', () => {
    render(
      <LeftOutList
        words={{ charts: 'Charts' }}
        dropped={[
          { feature: 'sparkles', count: 2 },
          { feature: 'charts', count: 3 },
          // A key every object has is not a word of the list.
          { feature: 'toString', count: 1 },
        ]}
      />
    );
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Charts3', 'Other content3']);
  });

  it('draws nothing when nothing was left out', () => {
    render(<LeftOutList words={{}} dropped={[]} />);
    expect(screen.queryByRole('list') === null).toBe(true);
  });
});
