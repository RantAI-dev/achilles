/* The slide on the screen, and for the time of its transition the one it came over. */
import type { Page } from '../deck';
import type { ImageUrl } from '../stage/pictures';
import { SlideView } from './SlideView';

const KEYFRAMES = `
@keyframes show-fade { from { opacity: 0 } }
@keyframes show-push { from { transform: translateX(100%) } }
@keyframes show-push-out { to { transform: translateX(-100%) } }
@keyframes show-wipe { from { clip-path: inset(0 0 0 100%) } to { clip-path: inset(0) } }
`;

interface Props {
  page: Page;
  /** Under the page while its transition runs; `null` when none does. */
  leaving: Page | null;
  /** Counts the moves of the show, so that the layers of one move are not those of the next. */
  move: number;
  width: number;
  height: number;
  imageUrl: ImageUrl;
  onPage: (id: string) => void;
}

export function Slides({ page, leaving, move, width, height, imageUrl, onPage }: Props) {
  const { type, ms } = page.transition;
  const run = (name: string) => (leaving ? `${name} ${ms}ms ease both` : undefined);
  return (
    <div className="relative overflow-hidden" style={{ width, height }}>
      <style>{KEYFRAMES}</style>
      {leaving && (
        <div key={`leaving:${move}`} data-layer="leaving" inert className="absolute inset-0" style={{ animation: type === 'push' ? run('show-push-out') : undefined }}>
          <SlideView page={leaving} width={width} height={height} imageUrl={imageUrl} />
        </div>
      )}
      <div key={`${move}:${page.id}`} data-layer="coming" className="absolute inset-0" style={{ animation: run(`show-${type}`) }}>
        <SlideView page={page} width={width} height={height} imageUrl={imageUrl} onPage={onPage} />
      </div>
    </div>
  );
}
