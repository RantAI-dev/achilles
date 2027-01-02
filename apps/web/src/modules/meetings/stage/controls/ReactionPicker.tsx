import React from 'react';
import { Smile } from 'lucide-react';
import { MEETING_REACTIONS, type MeetingReaction } from '../../../../api/media/mediaSession';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from '../../../../components/ui/menu';
import { controlButtonClass } from './ControlButton';

export interface ReactionPickerProps {
  onReact: (reaction: MeetingReaction) => void;
  disabled?: boolean;
  /** True shows the React words at any width, false hides them; omitted keeps the container rule. */
  labelVisible?: boolean;
}

/** The React button and a one-row popup of the six reactions. Choosing one sends it and closes. */
export const ReactionPicker: React.FC<ReactionPickerProps> = ({ onReact, disabled, labelVisible }) => (
  <MenuRoot>
    <MenuTrigger disabled={disabled} aria-label="React" className={controlButtonClass({ label: true, showLabel: labelVisible })}>
      <Smile aria-hidden="true" className="h-[18px] w-[18px] shrink-0" />
      <span className={labelVisible === false ? 'sr-only' : labelVisible === true ? undefined : 'sr-only @6xl:not-sr-only'}>React</span>
    </MenuTrigger>
    <MenuContent aria-label="Reactions" side="top" align="center" className="min-w-0 p-1.5">
      <div className="flex items-center gap-1">
        {MEETING_REACTIONS.map((emoji) => (
          <MenuItem
            key={emoji}
            aria-label={emoji}
            onClick={() => onReact(emoji)}
            className="h-9 w-9 justify-center p-0 text-lg"
          >
            {emoji}
          </MenuItem>
        ))}
      </div>
    </MenuContent>
  </MenuRoot>
);
