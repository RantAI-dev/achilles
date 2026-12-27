/* The toolbar's part while no box is chosen: background and layout of the chosen slides. */
import { LayoutTemplate, Wallpaper } from 'lucide-react';
import { MenuContent, MenuRadioGroup, MenuRadioItem, MenuRoot, MenuTrigger } from '../../../../../components/ui/menu';
import { ToolbarButton, ToolbarTip } from '../../../docs/ToolbarButton';
import { cssColor, gradientCss } from '../../stage/css';
import type { ImageUrl } from '../../stage/pictures';
import { ColorMenu } from '../ColorMenu';
import { LayoutFace } from '../InsertMenus';
import { backdrop } from './backdrop';
import { cssOn, type LooksGround } from './ground';
import { useOpenFor } from './useOpenFor';

export function SlideLooks({ ground, imageUrl }: { ground: LooksGround; imageUrl: ImageUrl }) {
  const { fill, mixed, layout, set, reset, spread, setLayout } = backdrop(ground);
  const on = ground.slides.join(' ');
  const [backgroundOpen, openBackground] = useOpenFor(on);
  const [layoutOpen, openLayout] = useOpenFor(on);
  return (
    <>
      <ColorMenu
        label="Background"
        open={backgroundOpen}
        onOpenChange={openBackground}
        icon={Wallpaper}
        current={fill?.type === 'solid' ? cssColor(fill.color) : null}
        mixed={mixed}
        css={cssOn(ground)}
        extra={[
          { name: 'Reset to theme', onPick: reset },
          { name: 'Use for all slides', onPick: spread },
        ]}
        note={
          fill?.type === 'gradient' ? (
            <span role="img" aria-label="Gradient" data-gradient="" className="block h-5 rounded-sm border border-border" style={{ backgroundImage: gradientCss(fill) }} />
          ) : fill?.type === 'image' ? (
            <p className="m-0 text-xs text-muted-foreground">Picture</p>
          ) : null
        }
        onPick={set}
      />
      <MenuRoot open={layoutOpen} onOpenChange={openLayout}>
        <ToolbarTip label="Layout">
          <MenuTrigger render={<ToolbarButton label="Layout" icon={LayoutTemplate} />} />
        </ToolbarTip>
        <MenuContent side="bottom" align="start" aria-label="Layout" className="max-h-80 overflow-y-auto">
          <MenuRadioGroup value={layout ?? ''} onValueChange={(next) => setLayout(next as string)}>
            <div className="grid grid-cols-2 gap-1">
              {ground.model.layouts().map((each) => (
                <MenuRadioItem key={each.id} value={each.id} closeOnClick className="flex-col gap-1 p-1.5">
                  <LayoutFace model={ground.model} imageUrl={imageUrl} layout={each} />
                </MenuRadioItem>
              ))}
            </div>
          </MenuRadioGroup>
        </MenuContent>
      </MenuRoot>
    </>
  );
}
