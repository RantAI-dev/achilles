import React, { useEffect, useRef } from 'react';
import { cn } from '../../lib/cn';
import { SCENES, backgroundBehind, drawScene, type Scene } from './homeArt';
import type { HomeArt } from './homePrefs';

const FADE = 'linear-gradient(#000 0 55%, transparent)';

/** The quiet picture behind the top of Home. It scrolls with the page and fades into the panel. */
export const HomeBackdrop: React.FC<{ art: HomeArt; image: string | null }> = ({ art, image }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const scene: Scene | null = SCENES.some((s) => s.id === art) ? (art as Scene) : null;

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || !scene) return;
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const t0 = performance.now();
    let visible = true;
    let raf = 0;
    let last = 0;

    const draw = (now = performance.now()) => {
      drawScene(scene, ctx, canvas.width, canvas.height, (now - t0) / 1000, {
        night: document.documentElement.classList.contains('dark'),
        base: backgroundBehind(canvas.parentElement?.parentElement ?? null),
        reducedMotion,
      });
    };
    // Drawn at a third of the size and scaled up, which is what gives the dither its pixels.
    const resize = () => {
      const r = canvas.getBoundingClientRect();
      canvas.width = Math.max(1, Math.ceil(r.width / 3));
      canvas.height = Math.max(1, Math.ceil(r.height / 3));
      draw();
    };
    const loop = (now: number) => {
      if (visible && !document.hidden && now - last > 100) {
        last = now;
        draw(now);
      }
      raf = requestAnimationFrame(loop);
    };

    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);
    const io = new IntersectionObserver(([e]) => {
      visible = e.isIntersecting;
    });
    io.observe(canvas);
    const theme = new MutationObserver(() => draw());
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    if (!reducedMotion) raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      io.disconnect();
      theme.disconnect();
    };
  }, [scene]);

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-x-0 top-0 h-[250px] overflow-hidden"
      style={{ maskImage: FADE, WebkitMaskImage: FADE }}
    >
      <canvas
        ref={canvasRef}
        className={cn(
          'absolute inset-0 h-full w-full [image-rendering:pixelated] transition-opacity duration-300 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none',
          scene ? 'opacity-100' : 'opacity-0'
        )}
      />
      {art === 'custom' && image && (
        <>
          <img src={image} alt="" className="absolute inset-0 h-full w-full object-cover" />
          {/* Keeps any photo as calm as the drawn scenes, so text on top stays easy to read. */}
          <div className="absolute inset-0 bg-background/60" />
        </>
      )}
    </div>
  );
};
