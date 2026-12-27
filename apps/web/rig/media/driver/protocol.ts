import type { RigEvent, Source } from '../types.ts';
import type { WireCall } from '../wire/protocol.ts';

/**
 * What the host, the driver and the pages say to each other. The host writes `Order` lines, the
 * driver hands them to the page of that person and writes `Report` lines back. Page and driver use
 * one WebSocket per person.
 */

/**
 * `small` is 640x360 at 15 pictures a second with two layers, `product` 1280x720 with the layers of our
 * client, `screen` a page of text in 1920x1080 at 15, for a shared screen.
 */
export type PictureSize = 'small' | 'product' | 'screen';

/** What a page knows of one person in its room. The sid changes with every new connection. */
export interface PersonView {
  identity: string;
  sid: string;
  tracks: { source: Source; sid: string; muted: boolean }[];
}

/** Ways of losing the connection that the client library can make itself. */
export type Scenario = 'signal-reconnect' | 'full-reconnect';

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
      /** Holds the first ICE candidate of this page back for so many milliseconds, and those behind it. */
      holdCandidate?: number;
      /** Holds the first offer of this page back for so many milliseconds, and those behind it. */
      holdOffer?: number;
      /** Records every raw signalling message on the WebSocket and allows holding reconnect. */
      spySignal?: boolean;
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
      /** Offers H.264 and nothing else, whatever the room allows. */
      insist?: boolean;
      /** The signalling is lost once the server was asked for the track, or once it has promised it. Media is not agreed on then. */
      loseSignal?: 'asked' | 'promised';
      /** Holds the next offer of this page back for so many milliseconds. */
      holdOffer?: number;
      /** Silence suppression of the microphone. Our product has it on, the rig off, so that every packet counts. */
      dtx?: boolean;
      /** The person of the marker case: plain magenta, and 1000 Hz half a second on and off, no strip and no melody. */
      marker?: boolean;
      /** Mutes the local track before publishing so it starts muted. */
      muted?: boolean;
    };
    gives: { ms: number; trackId: string };
  };
  mute: { needs: { source: Source; muted: boolean }; gives: null };
  unpublish: { needs: { source: Source }; gives: null };
  leave: { needs: Record<string, never>; gives: null };
  subscribe: {
    needs: {
      from: string;
      source: Source;
      on: boolean;
      /** Sent immediately with subscribe when `on` is true (requires adaptiveStream false). */
      settings?: { width: number; height: number; quality?: 'LOW' | 'MEDIUM' | 'HIGH' };
    };
    gives: null;
  };
  /** Shows a video in the size it has at first, or at half of it. The client then asks for another layer. */
  show: { needs: { from: string; source: Source; half: boolean }; gives: null };
  /** Loads the page again. It answers before it goes, and knows nothing of the room afterwards. */
  reload: { needs: Record<string, never>; gives: null };
  /** Before a join: the page sends to itself for `ms`, without a server. */
  loopback: { needs: { person: number; ms: number }; gives: null };
  /**
   * A known fault to test the instrument with, on everything this page has. The first three are made
   * before anything is measured: `hide` keeps pictures away, `silence` mutes received sound, `delay`
   * makes it late until the next `delay`. `rest` stops painting.
   */
  fault: { needs: { kind: 'hide' | 'silence' | 'delay' | 'rest'; ms: number }; gives: null };
  /** The microphone goes on sending, with the melody or with silence. A mute is something else: it stops the track. */
  talk: { needs: { on: boolean }; gives: null };
  /** The room as the client library has it right now. */
  look: { needs: Record<string, never>; gives: { state: string; recording: boolean; me: PersonView; others: PersonView[] } };
  /** Size of the active remote SDP description. */
  describe: { needs: Record<string, never>; gives: { connection: 'subscriber' | 'publisher' | 'none'; sections: number; bytes: number } };
  simulate: { needs: { scenario: Scenario }; gives: null };
  /** Drops the signal socket while holding reconnect (`on: true`), or lets it reconnect (`on: false`). */
  holdSignal: { needs: { on: boolean }; gives: null };
  /** `to` empty or absent: everyone in the room. */
  sendData: { needs: { text: string; topic?: string; to?: string[]; reliable?: boolean }; gives: null };
}

export type CommandName = keyof Commands;

/** One command on its way to a page. */
export type Call = { [K in CommandName]: { id: number; do: K; with: Commands[K]['needs'] } }[CommandName];

export type Answer = { id: number; ok: true; gives: unknown } | { id: number; ok: false; error: string };

/** What the server said to a call over HTTP. `body` is null when it is not JSON. */
export interface HttpAnswer {
  status: number;
  body: unknown;
}

/** Host to driver. `finish` writes everything that is still in memory. */
export type Order =
  | { to: 'page'; who: string; call: Call }
  | { to: 'driver'; id: number; do: 'finish' }
  /** A call of the host of a meeting to the server, which only the driver can reach. */
  | { to: 'server'; id: number; path: string; token: string; body: unknown }
  /** Something for a person without a browser, who lives in the driver. */
  | { to: 'wire'; id: number; who: string; call: WireCall };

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
