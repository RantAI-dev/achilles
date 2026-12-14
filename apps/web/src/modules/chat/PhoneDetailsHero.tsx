import React from 'react';
import { Phone, UserPlus, Video } from 'lucide-react';
import type { Conversation } from '../../api/clients/chat';
import { GroupAvatar } from '../../components/ui/GroupAvatar';
import { UserAvatar } from '../../components/ui/UserAvatar';
import type { UserProfile } from '../../types/achilles';
import { canOfferCall } from '../calls/callAvailability';
import { isCallBusy, useCalls } from '../calls/callsContext';

interface PhoneDetailsHeroProps {
  conversation: Conversation;
  name: string;
  /** The other person, when the room is not a group. */
  peer: UserProfile | null;
  memberCount: number;
  showPresence: boolean;
  onAddMembers?: () => void;
}

/** The top of Details on a phone: who or what the room is, and the few things people open it for. */
export const PhoneDetailsHero: React.FC<PhoneDetailsHeroProps> = ({ conversation, name, peer, memberCount, showPresence, onAddMembers }) => {
  const calls = useCalls();
  const canCall = calls.available && canOfferCall(conversation);
  const busy = isCallBusy(calls.state.phase);
  const tiles = [
    canCall && { label: 'Call', Icon: Phone, disabled: busy, run: () => void calls.start(conversation.id, 'audio') },
    canCall && { label: 'Video', Icon: Video, disabled: busy, run: () => void calls.start(conversation.id, 'video') },
    onAddMembers && { label: 'Add', Icon: UserPlus, disabled: false, run: onAddMembers },
  ].filter((tile) => !!tile);

  return (
    <div>
      <div className="flex flex-col items-center text-center">
        {peer ? (
          <UserAvatar user={peer} size="lg" showPresence={showPresence} className="[&>div:first-child]:h-[84px] [&>div:first-child]:w-[84px] [&>div:first-child]:text-[28px] [&>span]:right-1 [&>span]:bottom-1 [&>span]:h-4 [&>span]:w-4" />
        ) : (
          <GroupAvatar name={name} id={conversation.id} className="[&>div]:h-[84px] [&>div]:w-[84px] [&>div]:rounded-[24px] [&>div]:text-[28px]" />
        )}
        <h2 className="mt-3 max-w-full text-[22px] font-semibold leading-7 tracking-tight text-balance break-words text-foreground">{name}</h2>
        <p className="text-[15px] text-muted-foreground tabular-nums">
          {peer ? peer.role : `${memberCount} ${memberCount === 1 ? 'member' : 'members'}`}
        </p>
        {conversation.description && (
          <p className="mt-1 max-w-[300px] text-[15px] text-balance text-muted-foreground">{conversation.description}</p>
        )}
      </div>
      {tiles.length > 0 && (
        <div className="mt-5 flex gap-2">
          {tiles.map(({ label, Icon, disabled, run }) => (
            <button
              key={label}
              type="button"
              disabled={disabled}
              onClick={run}
              className="flex h-16 flex-1 cursor-pointer flex-col items-center justify-center gap-1.5 rounded-[18px] bg-muted text-[13px] font-medium text-foreground outline-none transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 motion-reduce:transition-none"
            >
              <Icon className="h-5 w-5" />
              {label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
