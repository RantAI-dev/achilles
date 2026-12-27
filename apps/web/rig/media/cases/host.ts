import type { Stack } from '../stack/stack.ts';
import type { ServiceGrant } from '../stack/token.ts';

interface ListedRoom {
  name: string;
  sid: string;
  /** Both spellings are JSON of the same message, and a server may use either. */
  num_participants?: number;
  numParticipants?: number;
}

interface Listed {
  identity: string;
  sid: string;
  name?: string;
  metadata?: string;
  attributes?: Record<string, string>;
  tracks?: { sid: string; type?: string | number; source?: string | number; muted?: boolean }[];
}

/** What somebody gets whose good token lacks a right. The client library takes either for "not allowed". */
export const NOT_ALLOWED: readonly number[] = [401, 403];

/** What the server of our product asks LiveKit for, with the same calls and grants. */
export function hostOf(service: Stack['service'], room: string) {
  const admin = { roomAdmin: true, room } as const;
  async function call<T>(method: string, body: object, grant: ServiceGrant): Promise<T> {
    const answer = await service(method, body, grant);
    if (answer.status === 200) return answer.body as T;
    const { code = 'without a code' } = (answer.body ?? {}) as { code?: string };
    throw new Error(`the server answered ${method} with ${answer.status} ${code}`);
  }
  const people = async (): Promise<Listed[]> =>
    (await call<{ participants?: Listed[] }>('ListParticipants', { room }, admin)).participants ?? [];
  const rooms = async (): Promise<ListedRoom[]> =>
    (await call<{ rooms?: ListedRoom[] }>('ListRooms', {}, { roomList: true })).rooms ?? [];
  return {
    people,
    /** A question with a right of our choice. A refusal is an answer too. */
    ask: (method: string, body: object, grant: ServiceGrant) => service(method, body, grant),
    rooms: async (): Promise<string[]> => (await rooms()).map(({ name }) => name),
    /** Every room with its number of people. Absent in the answer of the server means none. */
    roomSizes: async (): Promise<{ name: string; sid: string; people: number }[]> =>
      (await rooms()).map(({ name, sid, ...more }) => ({ name, sid, people: more.num_participants ?? more.numParticipants ?? 0 })),
    remove: (identity: string) => call<unknown>('RemoveParticipant', { room, identity }, admin),
    update: (identity: string, change: { metadata?: string; name?: string; permission?: Record<string, boolean> }) =>
      call<unknown>('UpdateParticipant', { room, identity, ...change }, admin),
    deleteRoom: () => call<unknown>('DeleteRoom', { room }, { roomCreate: true }),
    /** Mutes the microphone. The sound of a shared screen stays, as in our product. */
    async mute(identity: string) {
      const { tracks = [] } = await call<Listed>('GetParticipant', { room, identity }, admin);
      const spoken = tracks.filter(({ type, source, muted }) =>
        !muted && (type === undefined || type === 'AUDIO' || type === 0) && source !== 'SCREEN_SHARE_AUDIO' && source !== 4);
      if (spoken.length === 0) throw new Error(`${identity} has no microphone to mute`);
      for (const { sid } of spoken) await call<unknown>('MutePublishedTrack', { room, identity, trackSid: sid, muted: true }, admin);
    },
    sendData: (text: string, topic: string, to: string[] = []) =>
      call<unknown>('SendData', { room, data: Buffer.from(text).toString('base64'), kind: 'RELIABLE', topic, destinationIdentities: to }, admin),
  };
}

export type Host = ReturnType<typeof hostOf>;
