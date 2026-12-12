import React, { useEffect, useRef, useState } from 'react';
import { Ban, Check, Image as ImageIcon, LayoutTemplate, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { PopoverContent, PopoverRoot, PopoverTrigger } from '../../components/ui/popover';
import { buttonVariants } from '../../components/ui/button';
import { cn } from '../../lib/cn';
import { SCENES, backgroundBehind, drawScene, type Scene } from './homeArt';
import { SIZE_COLS, TEMPLATES, sameLayout, type PlacedWidget, type TemplateId, type WidgetId } from './homeLayout';
import type { HomeArt } from './homePrefs';
import { applyUpload } from './homeImage';

export const OUTLINE_BTN = cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'h-8 gap-1.5 px-3 text-[13px]');
/** Header buttons next to the one primary action; a menu's button stays lit while its menu is open. */
export const GHOST_BTN = cn(
  buttonVariants({ variant: 'ghost', size: 'sm' }),
  'h-8 gap-1.5 px-3 text-[13px] data-[popup-open]:bg-accent data-[popup-open]:text-foreground'
);

/** On a phone the edit buttons are icons, so all of them and Done fit one line. */
export const PHONE_ICON_BTN = 'max-md:h-10 max-md:w-10 max-md:px-0 max-md:[&_svg]:h-[18px] max-md:[&_svg]:w-[18px]';

const TILE = 'group/tile rounded-[10px] p-1 text-left outline-none transition-colors duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring cursor-pointer';
const PREVIEW = 'relative grid h-16 place-items-center overflow-hidden rounded-[7px] bg-muted text-fg-3 shadow-[inset_0_0_0_1px_var(--border)] transition-shadow duration-150';
const PREVIEW_ON = 'shadow-[0_0_0_2px_var(--primary)]';

const TileLabel: React.FC<{ on: boolean; children: React.ReactNode }> = ({ on, children }) => (
  <span className="mx-0.5 mb-0.5 mt-1.5 flex items-center gap-1.5 text-[12.5px] font-medium text-foreground">
    {children}
    <Check aria-hidden="true" className={cn('max-md:hidden h-[13px] w-[13px] transition-opacity duration-150', on ? 'opacity-100' : 'opacity-0')} />
  </span>
);

/** How tall each widget roughly is, in the template pictures' 1.5 px rows. */
const MINI_ROWS: Record<WidgetId, number> = { composer: 7, files: 12, inbox: 20, upnext: 13, due: 8, approvals: 9, agenda: 14, minical: 12, projects: 10, agents: 12 };

export const TemplatesMenu: React.FC<{ layout: PlacedWidget[]; onApply: (id: TemplateId) => void }> = ({ layout, onApply }) => {
  const [open, setOpen] = useState(false);
  return (
    <PopoverRoot open={open} onOpenChange={setOpen}>
      <PopoverTrigger className={cn(GHOST_BTN, PHONE_ICON_BTN)}>
        <LayoutTemplate className="h-3.5 w-3.5" />
        <span className="max-md:sr-only">Templates</span>
      </PopoverTrigger>
      <PopoverContent side="bottom" align="end" aria-label="Templates" className="w-[360px] max-w-[calc(100vw-16px)] rounded-xl p-3">
        <h4 className="text-[13px] font-semibold text-foreground">Templates</h4>
        <p className="mb-2.5 mt-px text-[12.5px] text-fg-3">Replaces your widgets. You can undo.</p>
        <div role="radiogroup" aria-label="Templates" className="grid grid-cols-3 gap-2">
          {(Object.keys(TEMPLATES) as TemplateId[]).map((id) => {
            const t = TEMPLATES[id];
            const on = sameLayout(layout, t.widgets);
            return (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={on}
                onClick={() => {
                  setOpen(false);
                  if (!on) onApply(id);
                }}
                className={TILE}
              >
                <span className={cn(PREVIEW, 'block bg-[linear-gradient(var(--art-sky),var(--muted))]', on && PREVIEW_ON)}>
                  <span aria-hidden="true" className="absolute inset-x-[9px] inset-y-1.5 grid grid-flow-row-dense auto-rows-[1.5px] grid-cols-12 gap-x-[3px] overflow-hidden">
                    {t.widgets.map((w) => (
                      <React.Fragment key={w.id}>
                        {/* Empty rows a template leaves on purpose (Focus keeps the scene open above the composer), at the picture's scale. */}
                        {w.y ? <i style={{ gridColumn: 'span 12', gridRow: `span ${Math.round(w.y * 0.35)}` }} /> : null}
                        <b
                          className="mb-[3px] rounded-[2px] bg-card shadow-[0_0_0_1px_var(--border)]"
                          style={{ gridColumn: `span ${SIZE_COLS[w.size]}`, gridRow: `span ${MINI_ROWS[w.id]}` }}
                        />
                      </React.Fragment>
                    ))}
                  </span>
                </span>
                <TileLabel on={on}>{t.name}</TileLabel>
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </PopoverRoot>
  );
};

/** A small live picture of a scene, drawn once when the menu opens. */
const ScenePreview: React.FC<{ scene: Scene }> = ({ scene }) => {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const cv = ref.current;
    const ctx = cv?.getContext('2d');
    if (!cv || !ctx) return;
    drawScene(scene, ctx, cv.width, cv.height, 1.2, {
      night: document.documentElement.classList.contains('dark'),
      base: backgroundBehind(cv.parentElement),
      reducedMotion: true,
    });
  }, [scene]);
  return <canvas ref={ref} width={120} height={80} aria-hidden="true" className="absolute inset-0 h-full w-full [image-rendering:pixelated]" />;
};

export const BackgroundMenu: React.FC<{
  art: HomeArt;
  image: string | null;
  setArt: (art: HomeArt) => void;
  setImage: (dataUrl: string) => boolean;
}> = ({ art, image, setArt, setImage }) => {
  const [open, setOpen] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const pick = (next: HomeArt) => {
    // Picking "Your image" before there is one, or again once it is on, asks for a file.
    if (next === 'custom' && (!image || art === 'custom')) return fileRef.current?.click();
    setArt(next);
  };

  const upload = async (file: File | undefined) => {
    if (file) await applyUpload(file, { setImage, notify: (m) => toast(m) });
  };

  const tiles: { id: HomeArt; label: string; preview: React.ReactNode }[] = [
    ...SCENES.map((sc) => ({ id: sc.id, label: sc.label, preview: <ScenePreview scene={sc.id} /> })),
    {
      id: 'custom',
      label: 'Your image',
      preview: image ? <img src={image} alt="" className="absolute inset-0 h-full w-full object-cover" /> : <Upload className="h-[18px] w-[18px]" />,
    },
    { id: 'off', label: 'Off', preview: <Ban className="h-[18px] w-[18px]" /> },
  ];

  return (
    <PopoverRoot open={open} onOpenChange={setOpen}>
      <PopoverTrigger className={cn(GHOST_BTN, PHONE_ICON_BTN)}>
        <ImageIcon className="h-3.5 w-3.5" />
        <span className="max-md:sr-only">Background</span>
      </PopoverTrigger>
      <PopoverContent side="bottom" align="end" aria-label="Background" className="w-[452px] max-w-[calc(100vw-16px)] rounded-xl p-3">
        <h4 className="text-[13px] font-semibold text-foreground">Background</h4>
        <p className="mb-2.5 mt-px text-[12.5px] text-fg-3">Only for you. Saved on this device.</p>
        <div role="radiogroup" aria-label="Background" className="grid grid-cols-4 gap-1.5">
          {tiles.map((t) => (
            <button key={t.id} type="button" role="radio" aria-checked={art === t.id} onClick={() => pick(t.id)} className={TILE}>
              <span className={cn(PREVIEW, art === t.id && PREVIEW_ON)}>{t.preview}</span>
              <TileLabel on={art === t.id}>{t.label}</TileLabel>
            </button>
          ))}
        </div>
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          hidden
          onChange={(e) => {
            void upload(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
      </PopoverContent>
    </PopoverRoot>
  );
};
