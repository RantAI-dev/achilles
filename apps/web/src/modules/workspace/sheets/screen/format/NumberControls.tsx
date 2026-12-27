/** The number format of the cells: its menu, percent and the decimals. */
import { ChevronDown, DecimalsArrowLeft, DecimalsArrowRight, Percent } from 'lucide-react';
import { Button } from '../../../../../components/ui/button';
import {
  MenuContent,
  MenuGroup,
  MenuItem,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRoot,
  MenuSeparator,
  MenuTrigger,
} from '../../../../../components/ui/menu';
import { cn } from '../../../../../lib/cn';
import { shortcutText } from '../../../docs/toolbarActions';
import { TOOLBAR_BUTTON, ToolbarButton, ToolbarTip } from '../../../docs/ToolbarButton';
import { fewerDecimals, isGeneral, kindOf, moreDecimals, toolbarFormats } from '../../calc/numberFormats';
import type { SheetStyle } from '../../model/types';
import type { Controller } from '../controller';
import { CustomFormatDialog } from './CustomFormatDialog';
import { applyStyle, stepDecimals } from './formatCommands';
import { KIND_NAMES, numberChoices, type NumberChoice } from './numberChoices';
import { useToolbarPopup } from './useToolbarPopup';

interface ControlProps {
  controller: Controller;
  style: SheetStyle | undefined;
}

function Choices({ choices }: { choices: NumberChoice[] }) {
  return choices.map((choice) => (
    <MenuRadioItem key={choice.id} value={choice.id} closeOnClick>
      <span className="flex-1">{choice.label}</span>
      <span className="pl-4 text-xs text-muted-foreground">{choice.example}</span>
    </MenuRadioItem>
  ));
}

function NumberMenu({ controller, style }: ControlProps) {
  const menu = useToolbarPopup(controller);
  const custom = useToolbarPopup(controller);
  const locale = controller.workbook!.model.raw.locale;
  const { plain, currency, rest } = numberChoices(locale, controller.today());
  const all = [...plain, ...currency, ...rest];
  const code = isGeneral(style?.numFmt) ? null : style!.numFmt!;
  const checked = all.find((choice) => choice.code === code)?.id ?? '';
  const kind = KIND_NAMES[kindOf(style?.numFmt)];
  return (
    <>
      <MenuRoot
        open={menu.open}
        onOpenChange={menu.onOpenChange}
        // The dialog that an entry opened keeps the focus.
        onOpenChangeComplete={(open) => !custom.open && menu.onOpenChangeComplete(open)}
      >
        <ToolbarTip label="Number format">
          <MenuTrigger
            render={
              <Button variant="ghost" size="sm" aria-label={`Number format: ${kind}`} className={cn(TOOLBAR_BUTTON, 'w-28 justify-between gap-1 px-2')} />
            }
          >
            <span className="truncate">{kind}</span>
            <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 shrink-0 opacity-60" />
          </MenuTrigger>
        </ToolbarTip>
        <MenuContent side="bottom" align="start" aria-label="Number format" className="max-h-[var(--available-height)] min-w-60 overflow-y-auto">
          <MenuRadioGroup value={checked} onValueChange={(id) => applyStyle(controller, { numFmt: all.find((choice) => choice.id === id)!.code })}>
            <Choices choices={plain} />
            <MenuGroup>
              <MenuLabel>Currency</MenuLabel>
              <Choices choices={currency} />
            </MenuGroup>
            <MenuSeparator />
            <Choices choices={rest} />
          </MenuRadioGroup>
          <MenuSeparator />
          <MenuItem onClick={() => custom.onOpenChange(true)}>Custom format…</MenuItem>
        </MenuContent>
      </MenuRoot>
      <CustomFormatDialog
        open={custom.open}
        current={style?.numFmt ?? ''}
        onClose={custom.close}
        onCloseComplete={custom.onOpenChangeComplete}
        onApply={(numFmt) => {
          applyStyle(controller, { numFmt });
          custom.close();
        }}
      />
    </>
  );
}

export function NumberControls({ controller, style }: ControlProps) {
  const locale = controller.workbook!.model.raw.locale;
  return (
    <>
      <NumberMenu controller={controller} style={style} />
      <ToolbarTip label="Percent" shortcut={shortcutText('Ctrl+Shift+5')}>
        <ToolbarButton
          label="Percent"
          icon={Percent}
          aria-pressed={kindOf(style?.numFmt) === 'percent'}
          onClick={() => applyStyle(controller, { numFmt: toolbarFormats(locale).percent })}
        />
      </ToolbarTip>
      <ToolbarTip label="Fewer decimals">
        <ToolbarButton label="Fewer decimals" icon={DecimalsArrowLeft} onClick={() => stepDecimals(controller, fewerDecimals)} />
      </ToolbarTip>
      <ToolbarTip label="More decimals">
        <ToolbarButton label="More decimals" icon={DecimalsArrowRight} onClick={() => stepDecimals(controller, moreDecimals)} />
      </ToolbarTip>
    </>
  );
}
