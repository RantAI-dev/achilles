import { useNearViewport } from '../../../../lib/useNearViewport';
import type { Page } from '../deck';
import type { ImageUrl } from './pictures';
import { Stage } from './Stage';
import { px } from './units';

interface Props {
  page: Page;
  width: number;
  imageUrl: ImageUrl;
  /** Shows what each empty placeholder asks for. */
  prompts?: boolean;
}

export function Thumbnail({ page, width, imageUrl, prompts }: Props) {
  const { ref, near } = useNearViewport<HTMLDivElement>('240px');
  const scale = width / px(page.size[0]);
  return (
    <div ref={ref} aria-hidden="true" inert style={{ width, height: px(page.size[1]) * scale, overflow: 'hidden' }}>
      {near && <Stage page={page} scale={scale} imageUrl={imageUrl} prompts={prompts} />}
    </div>
  );
}
