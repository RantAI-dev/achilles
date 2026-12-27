import { useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, within } from '@testing-library/react';
import { createAppRuntime } from '../../../../../api/runtime';
import { RuntimeProvider } from '../../../../../api/RuntimeProvider';
import { AccessProvider } from '../../../../../api/AccessProvider';
import { uploadLimitsFromMe } from '../../../../../api/uploadLimits';
import { MIGRATED_MODULES } from '../../../../../api/migratedModules';
import { emptyDataSource } from '../../../../../data/emptySnapshot';
import { API_ONLY } from '../../../../../auth/__tests__/fakeServer';
import { AchillesProvider } from '../../../../../store/AchillesContext';
import { resetAllStores } from '../../../../../store/resetRegistry';
import { TooltipProvider } from '../../../../../components/ui/tooltip';
import { ServerItems, type ServerItemsProps } from '..';
import type { MockServer } from './mockServer';

export interface RenderItemsOptions {
  props?: Partial<ServerItemsProps>;
  extra?: ReactNode;
  itemId?: string | null;
}

export function renderServerItems(server: MockServer, options: RenderItemsOptions = {}) {
  resetAllStores();
  const baseRuntime = createAppRuntime(API_ONLY, null, {
    fetch: server.fetch,
    migrated: [...MIGRATED_MODULES, 'tasks'],
  });
  baseRuntime.setCapabilities(['tasks', 'contacts']);
  const runtime = {
    ...baseRuntime,
    router: {
      ...baseRuntime.router,
      external: () => server.fetch,
    },
  };
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  const calls: (string | null)[] = [];
  const dataSource = emptyDataSource(server.me);

  let openItem: (id: string | undefined) => void = () => {};

  function Host() {
    const [itemId, setItemId] = useState<string | undefined>(options.itemId ?? options.props?.itemId);
    openItem = setItemId;
    return (
      <ServerItems
        {...options.props}
        itemId={itemId}
        onOpen={(id) => {
          calls.push(id);
          setItemId(id ?? undefined);
          options.props?.onOpen?.(id);
        }}
      />
    );
  }

  const view = render(
    <QueryClientProvider client={queryClient}>
      <RuntimeProvider runtime={runtime}>
        <AccessProvider
          config={API_ONLY}
          capabilities={['tasks', 'contacts']}
          migrated={[...MIGRATED_MODULES, 'tasks']}
          uploadLimits={uploadLimitsFromMe(server.me)}
        >
          <AchillesProvider dataSource={dataSource}>
            <TooltipProvider>
              {options.extra}
              <div className="h-[720px]">
                <Host />
              </div>
            </TooltipProvider>
          </AchillesProvider>
        </AccessProvider>
      </RuntimeProvider>
    </QueryClientProvider>,
  );

  return { ...view, runtime, queryClient, calls, server, openItem: (id: string | undefined) => openItem(id) };
}

/** Opens the description editor when it is closed and pastes `text` into it. */
export async function typeDescription(aside: HTMLElement, text: string): Promise<HTMLElement> {
  const edit = within(aside).queryByRole('button', { name: 'Edit' });
  if (edit) fireEvent.click(edit);
  const box = await within(aside).findByRole('textbox', { name: 'Description' });
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { files: [], items: [], getData: (type: string) => (type === 'text/plain' ? text : '') },
  });
  fireEvent(box, event);
  return box;
}
