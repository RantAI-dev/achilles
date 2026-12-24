import type { RigEvent } from '../types.ts';
import { ALIVE_MS, type Answer, type Call, type CommandName, type Commands, type PageMessage } from './protocol.ts';

export type Handlers = {
  [K in Exclude<CommandName, 'reload'>]?: (needs: Commands[K]['needs']) => Promise<Commands[K]['gives']>;
};

const BATCH_MS = 100;

/**
 * The page's end of the WebSocket. Events go out in small batches, so that measuring does not cost a
 * message per picture. A command the page has no handler for is answered with an error.
 */
export function openPageLink(handlers: Handlers) {
  const who = new URLSearchParams(location.search).get('who') ?? '';
  const socket = new WebSocket(`ws://${location.host}/page?who=${encodeURIComponent(who)}`);
  let events: RigEvent[] = [];
  const say = (message: PageMessage) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };
  const flush = () => {
    if (events.length === 0 || socket.readyState !== WebSocket.OPEN) return;
    say({ type: 'events', events });
    events = [];
  };

  async function run(call: Call): Promise<Answer> {
    try {
      const handler = handlers[call.do as keyof Handlers] as ((needs: unknown) => Promise<unknown>) | undefined;
      if (!handler) throw new Error(`this page does not know "${call.do}"`);
      return { id: call.id, ok: true, gives: await handler(call.with) };
    } catch (error) {
      return { id: call.id, ok: false, error: String(error) };
    }
  }

  socket.onopen = () => say({ type: 'hello', agent: navigator.userAgent });
  socket.onmessage = async (message) => {
    const call = JSON.parse(String(message.data)) as Call;
    if (call.do === 'reload') {
      flush();
      say({ type: 'answer', answer: { id: call.id, ok: true, gives: null } });
      // `reload()` right away would drop the answer that is still in the socket's buffer.
      socket.onclose = () => location.reload();
      socket.close();
      return;
    }
    const answer = await run(call);
    flush();
    say({ type: 'answer', answer });
  };
  setInterval(flush, BATCH_MS);
  setInterval(() => say({ type: 'alive' }), ALIVE_MS);

  return { who, emit: (event: RigEvent) => void events.push(event) };
}
