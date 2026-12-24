import type { RigEvent, Source } from '../types.ts';

/**
 * What the host, the driver and the pages say to each other. The host writes `Order` lines, the
 * driver hands them to the page of that person and writes `Report` lines back. Page and driver use
 * one WebSocket per person.
 */

/** `small` is 640x360 at 15 pictures a second with two layers, `product` 1280x720 with the layers of our client. */
export type PictureSize = 'small' | 'product';

/** Every command a page can get, with what it needs and what it answers. */
export interface Commands {
  join: {
    needs: {
      url: string;
      token: string;
      autoSubscribe?: boolean;
      /** True as in our product. */
      adaptiveStream?: boolean;
      /** True as in our product. */
      dynacast?: boolean;
      /** For how many videos the window is divided. 4 when absent, which leaves 640x360 to each. */
      places?: number;
    };
    gives: { ms: number; server?: string; identity: string };
  };
  publish: {
    needs: {
      source: Source;
      /** 0 to 15. Drawn in the strip and played in the melody, 16 higher for a shared screen and its sound. */
      person: number;
      size?: PictureSize;
      codec?: 'vp8' | 'h264';
      /** Silence suppression of the microphone. Our product has it on, the rig off, so that every packet counts. */
      dtx?: boolean;
      /** The person of the marker case: plain magenta, and 1000 Hz half a second on and off, no strip and no melody. */
      marker?: boolean;
    };
    gives: { ms: number; trackId: string };
  };
  mute: { needs: { source: Source; muted: boolean }; gives: null };
  unpublish: { needs: { source: Source }; gives: null };
  leave: { needs: Record<string, never>; gives: null };
  subscribe: { needs: { from: string; source: Source; on: boolean }; gives: null };
  /** Loads the page again. It answers before it goes, and knows nothing of the room afterwards. */
  reload: { needs: Record<string, never>; gives: null };
  /** `to` empty or absent: everyone in the room. */
  /** Before a join: the page sends to itself for `ms`, without a server. */
  loopback: { needs: { person: number; ms: number }; gives: null };
  /**
   * A known fault to test the instrument with, on everything this page has. The first three are made
   * before anything is measured: `hide` keeps pictures away, `silence` mutes received sound, `delay`
   * makes it late until the next `delay`. `rest` stops painting.
   */
  fault: { needs: { kind: 'hide' | 'silence' | 'delay' | 'rest'; ms: number }; gives: null };
  sendData: { needs: { text: string; topic?: string; to?: string[]; reliable?: boolean }; gives: null };
}

export type CommandName = keyof Commands;

/** One command on its way to a page. */
export type Call = { [K in CommandName]: { id: number; do: K; with: Commands[K]['needs'] } }[CommandName];

export type Answer = { id: number; ok: true; gives: unknown } | { id: number; ok: false; error: string };

/** Host to driver. `finish` writes everything that is still in memory. */
export type Order = { to: 'page'; who: string; call: Call } | { to: 'driver'; id: number; do: 'finish' };

/** Page to driver. */
export type PageMessage =
  | { type: 'hello'; agent: string }
  | { type: 'alive' }
  | { type: 'events'; events: RigEvent[] }
  | { type: 'answer'; answer: Answer };

/** Driver to host. */
export type Report =
  | { type: 'server-up'; ms: number }
  | { type: 'page-up'; who: string; agent: string }
  | { type: 'answer'; answer: Answer }
  /** The run is over. `reason` holds the name of the page that caused it. */
  | { type: 'failed'; reason: string };

/** Port of the driver, and of the forwarder inside every browser container. */
export const PORT = 8000;

/** Files of the folder that host and driver share. It holds tokens and goes away with the stack. */
export const ORDERS = 'orders.ndjson';
export const REPORTS = 'reports.ndjson';

/** A page says something at least this often, so silence means that it hangs or is gone. */
export const ALIVE_MS = 1000;
export const SILENT_MS = 5000;
