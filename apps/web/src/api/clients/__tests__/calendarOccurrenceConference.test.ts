import { describe, expect, it } from 'bun:test';
import type { Transport } from '../../http';
import { addEventOccurrenceConference } from '../calendar';

interface SeenRequest {
  method: string;
  path: string;
  body?: unknown;
}

describe('addEventOccurrenceConference', () => {
  it('posts to the occurrence route with the encoded instanceStart key and no body', async () => {
    const seen: SeenRequest[] = [];
    const transport = {
      request: async (req: SeenRequest) => {
        seen.push(req);
        return { id: 'event-1' };
      },
    } as unknown as Transport;

    await addEventOccurrenceConference(transport, 'event-1', '2027-01-05T09:00:00.000Z');

    expect(seen).toHaveLength(1);
    expect(seen[0].method).toBe('POST');
    expect(seen[0].path).toBe(
      '/v1/calendar/events/event-1/conference/occurrence?instanceStart=2027-01-05T09%3A00%3A00.000Z',
    );
    expect(seen[0].body).toBeUndefined();
  });
});
