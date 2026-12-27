import { randomBytes } from 'node:crypto';
import { connect } from 'node:net';

/** The status in the first line of an answer over HTTP, or null while it is not whole. */
export const statusOf = (head: string): number | null => {
  const status = /^HTTP\/1\.[01] (\d{3})[^\n]*\n/.exec(head)?.[1];
  return status === undefined ? null : Number(status);
};

/**
 * Asks for a WebSocket and tells the status of the answer, 101 when the door opens. Written by hand
 * because a WebSocket that is refused does not say with which status.
 */
export function knock(url: URL, ms: number): Promise<number> {
  return new Promise((done, fail) => {
    const socket = connect(Number(url.port), url.hostname);
    let head = '';
    // Never the address itself: it holds the token.
    socket.setTimeout(ms, () => socket.destroy(new Error(`no answer from ${url.pathname} in ${ms} ms`)));
    socket.on('connect', () => socket.write([
      `GET ${url.pathname}${url.search} HTTP/1.1`, `Host: ${url.host}`, 'Connection: Upgrade', 'Upgrade: websocket',
      'Sec-WebSocket-Version: 13', `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`, '', '',
    ].join('\r\n')));
    socket.on('data', (chunk) => {
      head += chunk.toString('latin1');
      const status = statusOf(head);
      if (status === null) return;
      done(status);
      socket.destroy();
    });
    socket.on('error', fail);
    socket.on('close', () => fail(new Error(`${url.pathname} closed without an answer`)));
  });
}
