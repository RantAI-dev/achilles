/**
 * The room fields the media components read. RoomResponse fits this shape.
 */
export interface RoomMediaRoom {
  id: string;
  name: string;
  floor: string;
  capacity: number;
  coverMediaId: string | null;
  mediaCount: number;
}
