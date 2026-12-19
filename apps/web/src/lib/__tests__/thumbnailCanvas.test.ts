import { afterEach, describe, expect, it } from 'bun:test';
import { encodeThumbnailCanvas, type ThumbnailCanvas } from '../thumbnailCanvas';
import { makeDriveThumbnail } from '../driveThumbnail';
import { makeRoomThumbnail } from '../roomMediaThumbnail';

/**
 * A fake canvas that records what the encoder does to it, in order. `webp` is what a WebP
 * request answers with: the WebP blob where WebP encodes, a PNG blob where it does not
 * (Safari), or null where encoding fails outright.
 */
class FakeContext {
  fillStyle = '';
  globalCompositeOperation = '';

  constructor(private readonly events: string[]) {}

  fillRect(x: number, y: number, width: number, height: number): void {
    this.events.push(
      `fill:${this.fillStyle}:${this.globalCompositeOperation}:${x},${y},${width},${height}`,
    );
  }

  drawImage(): void {
    this.events.push('drawImage');
  }
}

class FakeCanvas {
  static instances: FakeCanvas[] = [];
  readonly events: string[] = [];
  readonly context = new FakeContext(this.events);

  constructor(
    readonly width: number,
    readonly height: number,
    private readonly webp: 'webp' | 'png' | 'null',
  ) {
    FakeCanvas.instances.push(this);
  }

  getContext(): FakeContext {
    this.events.push('getContext:2d');
    return this.context;
  }

  async convertToBlob(options?: { type?: string }): Promise<Blob | null> {
    const type = options?.type ?? '';
    this.events.push(`convert:${type}`);
    if (type === 'image/webp') {
      if (this.webp === 'null') return null;
      return new Blob(['x'], { type: this.webp === 'webp' ? 'image/webp' : 'image/png' });
    }
    return new Blob(['x'], { type });
  }
}

const asCanvas = (canvas: FakeCanvas): ThumbnailCanvas => canvas as unknown as ThumbnailCanvas;

const globals = globalThis as unknown as Record<string, unknown>;
const realOffscreenCanvas = globals.OffscreenCanvas;
const realCreateImageBitmap = globals.createImageBitmap;

afterEach(() => {
  globals.OffscreenCanvas = realOffscreenCanvas;
  globals.createImageBitmap = realCreateImageBitmap;
  FakeCanvas.instances = [];
});

/** Installs the fake canvas factory and a bitmap decoder with the given size, as a browser would. */
function stubBrowserCanvas(webp: 'webp' | 'png' | 'null', width: number, height: number): void {
  globals.OffscreenCanvas = class extends FakeCanvas {
    constructor(w: number, h: number) {
      super(w, h, webp);
    }
  };
  globals.createImageBitmap = async () => ({
    width,
    height,
    close: () => undefined,
  });
}

const blobOf = (type: string) => new Blob(['x'], { type });

describe('encodeThumbnailCanvas', () => {
  it('keeps a WebP result and its transparency: nothing is painted behind it', async () => {
    const canvas = new FakeCanvas(8, 6, 'webp');
    const blob = await encodeThumbnailCanvas(asCanvas(canvas));
    expect(blob?.type).toBe('image/webp');
    expect(canvas.events).toEqual(['convert:image/webp']);
  });

  it('paints a white background behind the picture before the JPEG fallback (Safari answers WebP with PNG)', async () => {
    const canvas = new FakeCanvas(8, 6, 'png');
    const blob = await encodeThumbnailCanvas(asCanvas(canvas));
    expect(blob?.type).toBe('image/jpeg');
    expect(canvas.events).toEqual([
      'convert:image/webp',
      'getContext:2d',
      'fill:#fff:destination-over:0,0,8,6',
      'convert:image/jpeg',
    ]);
  });

  it('also paints white when the WebP encode fails outright', async () => {
    const canvas = new FakeCanvas(8, 6, 'null');
    const blob = await encodeThumbnailCanvas(asCanvas(canvas));
    expect(blob?.type).toBe('image/jpeg');
    expect(canvas.events).toContain('fill:#fff:destination-over:0,0,8,6');
  });
});

describe('the shared encoder behind both thumbnail makers', () => {
  it('a Drive thumbnail falls back to JPEG on white where WebP does not encode', async () => {
    stubBrowserCanvas('png', 800, 600);
    const blob = await makeDriveThumbnail(blobOf('image/png'));
    expect(blob?.type).toBe('image/jpeg');
    const canvas = FakeCanvas.instances[0];
    expect(canvas.events).toContain('fill:#fff:destination-over:0,0,400,300');
  });

  it('a room (chat) thumbnail falls back to JPEG on white the same way, with no chat code changed', async () => {
    stubBrowserCanvas('png', 1600, 900);
    const blob = await makeRoomThumbnail(blobOf('image/jpeg'));
    expect(blob?.type).toBe('image/jpeg');
    const canvas = FakeCanvas.instances[0];
    expect(canvas.events).toContain('fill:#fff:destination-over:0,0,284,160');
  });

  it('a Drive thumbnail that encodes as WebP keeps its transparency (no white painted)', async () => {
    stubBrowserCanvas('webp', 800, 600);
    const blob = await makeDriveThumbnail(blobOf('image/png'));
    expect(blob?.type).toBe('image/webp');
    expect(FakeCanvas.instances[0].events.some((e) => e.startsWith('fill:'))).toBe(false);
  });
});
