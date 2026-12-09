/**
 * The room fields the media components read. RoomResponse fits this shape. `coverMediaId` and
 * `mediaCount` are the W3-24 additions; they are optional until schema.gen.ts carries them, and a
 * missing value means no media.
 */
export interface RoomMediaRoom {
  id: string;
  name: string;
  floor: string;
  capacity: number;
  coverMediaId?: string | null;
  mediaCount?: number;
}
