import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from '../menu';
import { PortalContainerContext } from '../portalContainer';

afterEach(() => {
  cleanup();
});

function Harness({ withContainer }: { withContainer: boolean }) {
  const [root, setRoot] = useState<HTMLElement | null>(null);
  return (
    <div ref={setRoot} data-testid="root">
      <PortalContainerContext.Provider value={withContainer ? root : null}>
        <MenuRoot>
          <MenuTrigger aria-label="Layout">L</MenuTrigger>
          <MenuContent>
            <MenuItem>Gallery view</MenuItem>
          </MenuContent>
        </MenuRoot>
      </PortalContainerContext.Provider>
    </div>
  );
}

describe('MenuContent', () => {
  it('portals into the provided container, so a fullscreen root still shows it', async () => {
    render(<Harness withContainer />);
    fireEvent.click(screen.getByRole('button', { name: 'Layout' }));
    const item = await screen.findByRole('menuitem', { name: 'Gallery view' });
    expect(screen.getByTestId('root').contains(item)).toBe(true);
  });

  it('portals to the body without a container', async () => {
    render(<Harness withContainer={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Layout' }));
    const item = await screen.findByRole('menuitem', { name: 'Gallery view' });
    expect(screen.getByTestId('root').contains(item)).toBe(false);
  });
});
