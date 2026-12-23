// The Drive on the demo door with the document socket played by the fake room, so a test says what
// the server does to the open document and when.
import { act } from '@testing-library/react';
import { demoRuntime } from '../../../../api/demoRuntime';
import { createFetchTransport, type Transport, type TransportRequest } from '../../../../api/http';
import type { RuntimeHandle } from '../../../../api/RuntimeProvider';
import type { DocSessions } from '../../../../lib/docSync/sessions';
import { Harness, type Tab } from '../../../../lib/docSync/__tests__/support/harness';
import {
  ALEX_ID,
  mountDrive,
  openWorkspaceAsset,
  PersonaSwitcher,
} from '../../drive/__tests__/demoDriveHarness';
import { CHOICE_KEY } from '../liveEditor';

export const LAUNCH_ID = '5006adc9-ab6f-58c6-9997-b44aacfa4ef0';
export const TITLE = 'Q4 Product Launch Plan';

// happy-dom has no `Selection.modify`, which ProseMirror calls to place a caret.
const selection = Object.getPrototypeOf(document.getSelection()) as { modify?: () => void };
selection.modify ??= () => {};

/** Sees each request before the demo does: `pass` runs it and hands back its answer. */
export type Script = (req: TransportRequest, pass: () => Promise<unknown>) => Promise<unknown>;

export interface Screen {
  h: Harness;
  tab: Tab;
  sessions: DocSessions;
  /** How often the app asked for the sync client. */
  loads: () => number;
  /** Delivers what the room and the client have for each other. */
  settle: () => Promise<void>;
  advance: (ms: number) => Promise<void>;
}

export interface ScreenOptions {
  /** The browser chose the new screen; true by default. */
  chosen?: boolean;
  lines?: string[];
  script?: Script;
  /** Stands in for the load of the sync client, so a test can make it fail. */
  load?: (sessions: DocSessions) => Promise<DocSessions>;
  mount?: Parameters<typeof mountDrive>[1];
  /** Runs before the file is opened: what the room must already say. */
  before?: (h: Harness) => void;
}

export function screenSetup(options: ScreenOptions = {}) {
  const h = new Harness({ lines: options.lines });
  const tab = h.tab(ALEX_ID);
  const sessions = tab.sessions();
  let loads = 0;
  const demo = demoRuntime!;
  const inner = createFetchTransport({ fetch: demo.fetch, baseUrl: '' });
  const transport: Transport = {
    request<T>(req: TransportRequest): Promise<T> {
      const pass = () => inner.request<unknown>(req);
      return (options.script ? options.script(req, pass) : pass()) as Promise<T>;
    },
  };
  const runtime: RuntimeHandle & { loadDocSessions(): Promise<DocSessions> } = {
    router: { auth: transport, forFeature: () => transport, external: () => demo.fetch },
    setActingUser: (userId) => demo.fetch.setActingUser(userId),
    resetDemo: () => {},
    loadDocSessions: () => {
      loads += 1;
      return options.load ? options.load(sessions) : Promise.resolve(sessions);
    },
  };
  const screen: Screen = {
    h,
    tab,
    sessions,
    loads: () => loads,
    settle: () => act(() => h.settle()),
    advance: (ms) => act(() => h.advance(ms)),
  };
  return { screen, runtime };
}

/** Opens the launch plan in the Drive. */
export function openScreen(options: ScreenOptions = {}): Screen {
  const { screen, runtime } = screenSetup(options);
  options.before?.(screen.h);
  if (options.chosen !== false) localStorage.setItem(CHOICE_KEY, 'on');
  mountDrive(runtime, { extra: <PersonaSwitcher />, ...options.mount });
  act(() => openWorkspaceAsset!(LAUNCH_ID));
  return screen;
}
