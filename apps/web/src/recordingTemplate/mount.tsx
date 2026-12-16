import { createRoot, type Root } from 'react-dom/client';
import { RecordingTemplate } from './RecordingTemplate';
import { createLiveRoom } from './liveRoom';
import type { RoomLike } from './roomLike';

export interface MountOptions {
  /** The page's query string: `url` and `token`. */
  search: string;
  /** Defaults to the live LiveKit room. Tests pass a fake. */
  room?: RoomLike;
}

/**
 * Renders the recording page into `container`. Egress reads the console, so the log lines go to
 * console.log and the error to console.error. The root is not in StrictMode: its double effect would
 * connect the room twice.
 */
export function mountRecordingTemplate(container: HTMLElement, { search, room = createLiveRoom() }: MountOptions): Root {
  const root = createRoot(container);
  root.render(
    <RecordingTemplate
      room={room}
      search={search}
      log={(line) => console.log(line)}
      reportError={(message) => console.error(message)}
    />
  );
  return root;
}
