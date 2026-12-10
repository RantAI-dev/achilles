/** The longest side of a saved background, in px. Home is calm; it needs no more. */
export const MAX_SIDE = 1600;

/** Scales a size down, keeping its proportions, so neither side is longer than `max`. Never scales up. */
export function fitWithin(width: number, height: number, max = MAX_SIDE): { width: number; height: number } {
  const scale = Math.min(1, max / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** Shrinks an uploaded picture to at most MAX_SIDE px on its longest side, as a JPEG, so it fits in local storage. */
export function shrinkImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const size = fitWithin(img.naturalWidth, img.naturalHeight);
      const canvas = document.createElement('canvas');
      canvas.width = size.width;
      canvas.height = size.height;
      canvas.getContext('2d')?.drawImage(img, 0, 0, size.width, size.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/jpeg', 0.82));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('unreadable image'));
    };
    img.src = url;
  });
}

/** Turns a picked file into the Home background. Says why in a short message when it cannot. */
export async function applyUpload(
  file: File,
  deps: { shrink?: (f: File) => Promise<string>; setImage: (dataUrl: string) => boolean; notify: (message: string) => void }
): Promise<boolean> {
  let dataUrl: string;
  try {
    dataUrl = await (deps.shrink ?? shrinkImage)(file);
  } catch {
    deps.notify("That file isn't an image we can read");
    return false;
  }
  if (!deps.setImage(dataUrl)) {
    deps.notify('Image too large to save in this browser');
    return false;
  }
  deps.notify('Background updated');
  return true;
}
