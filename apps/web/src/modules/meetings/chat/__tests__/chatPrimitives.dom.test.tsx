import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render } from '@testing-library/react';
import {
  listMeetingMessages,
  sendMeetingMessage,
  type MeetingMessage,
} from '../../../../api/clients/meetings';
import type { Transport, TransportRequest } from '../../../../api/http';
import { expectAbsent } from '../../../../test/expectAbsent';
import { MessageText } from '../../../chat/MessageText';
import {
  applyCreated,
  emptyMessageLog,
  mergeDedupeAndSort,
  mergeLatest,
  type LogPending,
} from '../../../chat/state/messageLog';

afterEach(cleanup);

function makeMsg(seq: number, body = `msg ${seq}`): MeetingMessage {
  return {
    id: `mm-${seq}`,
    meetingId: 'm-1',
    sessionNumber: 1,
    seq,
    senderId: 'u-1',
    body,
    createdAt: '2036-05-01T10:00:00.000Z',
  };
}

describe('MessageText isPlain', () => {
  it('skips **bold** parsing while preserving URL links when isPlain is true', () => {
    const { container } = render(
      <MessageText body="Keep **asterisks** and https://example.com/path" isPlain />
    );
    expectAbsent(container.querySelector('strong'));
    expect(container.textContent).toBe('Keep **asterisks** and https://example.com/path');
    const link = container.querySelector('a');
    expect(link?.getAttribute('href')).toBe('https://example.com/path');
  });

  it('still parses **bold** by default when isPlain is omitted', () => {
    const { container } = render(<MessageText body="Make **this** bold" />);
    expect(container.querySelector('strong')?.textContent).toBe('this');
  });
});

describe('generic messageLog for types without rev', () => {
  it('works with MeetingMessage (missing rev counts as 0) and custom pending', () => {
    const base = emptyMessageLog<MeetingMessage, LogPending>();
    const merged = mergeLatest(base, [makeMsg(1), makeMsg(2)], 'c-1');
    expect(merged.loadedSeq).toBe(2);
    expect(merged.hasOlder).toBe(true);
    const next = applyCreated(merged, makeMsg(3));
    expect(next.gap).toBe(false);
    expect(next.log.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(mergeDedupeAndSort([makeMsg(1, 'first')], [makeMsg(1, 'dup')])[0].body).toBe('first');
  });
});

describe('meeting message client functions', () => {
  it('calls GET /v1/meetings/{id}/messages with query params and signal, and POST with Idempotency-Key', async () => {
    const requests: TransportRequest[] = [];
    const transport: Transport = {
      async request<T>(req: TransportRequest): Promise<T> {
        requests.push(req);
        if (req.method === 'GET') {
          return { data: [makeMsg(1)], nextCursor: null } as T;
        }
        return makeMsg(2, 'hi') as T;
      },
    };
    const ac = new AbortController();
    const page = await listMeetingMessages(transport, 'm/1', { afterSeq: 4, limit: 100 }, ac.signal);
    expect(page.data).toHaveLength(1);
    expect(requests[0]).toEqual({
      method: 'GET',
      path: '/v1/meetings/m%2F1/messages?afterSeq=4&limit=100',
      signal: ac.signal,
    });

    const sent = await sendMeetingMessage(transport, 'm/1', 'key-1', 'hi');
    expect(sent.seq).toBe(2);
    expect(requests[1]).toEqual({
      method: 'POST',
      path: '/v1/meetings/m%2F1/messages',
      headers: { 'Idempotency-Key': 'key-1' },
      body: { body: 'hi' },
    });
  });
});
