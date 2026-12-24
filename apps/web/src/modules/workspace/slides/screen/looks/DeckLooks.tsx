/* The toolbar's part for the whole deck: its theme and the size of its pages. */
import { Palette, Proportions } from 'lucide-react';
import { MenuContent, MenuRadioGroup, MenuRadioItem, MenuRoot, MenuTrigger } from '../../../../../components/ui/menu';
import { ToolbarButton, ToolbarTip } from '../../../docs/ToolbarButton';
import { backdrop } from './backdrop';
import type { LooksGround } from './ground';
import { THEMES, type OwnTheme } from './themes';

const SIZES = [
  { name: '16:9 widescreen', size: [12_192_000, 6_858_000] },
  { name: '4:3 standard', size: [9_144_000, 6_858_000] },
] as const;

const ACCENTS = ['accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6'] as const;

/** A slide of the theme in small: its ground, its heading face and its accents. */
function ThemeFace({ theme: { colors, fonts } }: { theme: OwnTheme }) {
  return (
    <span aria-hidden="true" className="block w-28 border border-border p-1.5 text-left" style={{ backgroundColor: colors.lt1 }}>
      <span className="block text-lg leading-none" style={{ color: colors.dk1, fontFamily: fonts.major }}>
        Aa
      </span>
      <span className="mt-1.5 flex gap-0.5">
        {ACCENTS.map((accent) => (
          <span key={accent} className="h-2 flex-1" style={{ backgroundColor: colors[accent] }} />
        ))}
      </span>
    </span>
  );
}

export function DeckLooks({ ground }: { ground: LooksGround }) {
  const { theme, setTheme, size, setSize } = backdrop(ground);
  return (
    <>
      <MenuRoot>
        <ToolbarTip label="Theme">
          <MenuTrigger render={<ToolbarButton label="Theme" icon={Palette} />} />
        </ToolbarTip>
        <MenuContent side="bottom" align="start" aria-label="Theme" className="max-h-80 overflow-y-auto">
          <MenuRadioGroup value={theme ?? ''} onValueChange={(next) => setTheme(THEMES.find((each) => each.name === next)!)}>
            <div className="grid grid-cols-2 gap-1">
              {THEMES.map((each) => (
                <MenuRadioItem key={each.name} value={each.name} closeOnClick className="flex-col gap-1 p-1.5">
                  <ThemeFace theme={each} />
                  <span className="text-xs">{each.name}</span>
                </MenuRadioItem>
              ))}
            </div>
          </MenuRadioGroup>
        </MenuContent>
      </MenuRoot>
      <MenuRoot>
        <ToolbarTip label="Page size">
          <MenuTrigger render={<ToolbarButton label="Page size" icon={Proportions} />} />
        </ToolbarTip>
        <MenuContent side="bottom" align="start" aria-label="Page size">
          <MenuRadioGroup value={size} onValueChange={(next) => setSize(SIZES.find((each) => each.size.join('x') === next)!.size)}>
            {SIZES.map((each) => (
              <MenuRadioItem key={each.name} value={each.size.join('x')} closeOnClick>
                {each.name}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
          <p className="m-0 px-2 py-1 text-xs text-muted-foreground">Boxes keep their place</p>
        </MenuContent>
      </MenuRoot>
    </>
  );
}
