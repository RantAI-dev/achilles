import React from 'react';
import { LayoutGrid } from 'lucide-react';
import {
  MenuContent,
  MenuItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRoot,
  MenuSeparator,
  MenuTrigger,
} from '../../../../components/ui/menu';
import type { StageMode, StageViewState } from '../stageLayout';
import { controlButtonClass } from './ControlButton';

export interface LayoutMenuProps {
  view: StageViewState;
  onViewChange: (next: StageViewState) => void;
  /** Adds the "Picture in picture" item. Omit it when the browser cannot do picture in picture. */
  onPictureInPicture?: () => void;
  /** True shows the Layout words at any width, false hides them; omitted keeps the container rule. */
  labelVisible?: boolean;
}

/** Layout choices: the auto layout, the two fixed views, hiding one's own view, picture in picture. */
export const LayoutMenu: React.FC<LayoutMenuProps> = ({ view, onViewChange, onPictureInPicture, labelVisible }) => (
  <MenuRoot>
    <MenuTrigger aria-label="Layout" className={controlButtonClass({ label: true, showLabel: labelVisible })}>
      <LayoutGrid aria-hidden="true" className="h-[18px] w-[18px] shrink-0" />
      <span className={labelVisible === false ? 'sr-only' : labelVisible === true ? undefined : 'sr-only @6xl:not-sr-only'}>Layout</span>
    </MenuTrigger>
    <MenuContent aria-label="Layout options" side="top" align="center">
      <MenuRadioGroup
        value={view.mode}
        onValueChange={(value) => onViewChange({ ...view, mode: value as StageMode })}
      >
        <MenuRadioItem value="auto">Auto</MenuRadioItem>
        <MenuRadioItem value="speaker">Speaker view</MenuRadioItem>
        <MenuRadioItem value="gallery">Gallery view</MenuRadioItem>
      </MenuRadioGroup>
      <MenuSeparator />
      <MenuItem onClick={() => onViewChange({ ...view, hideSelf: !view.hideSelf })}>
        {view.hideSelf ? 'Show my view' : 'Hide my view'}
      </MenuItem>
      {onPictureInPicture && (
        <>
          <MenuSeparator />
          <MenuItem onClick={onPictureInPicture}>Picture in picture</MenuItem>
        </>
      )}
    </MenuContent>
  </MenuRoot>
);
