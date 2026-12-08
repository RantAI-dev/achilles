import { Phone, Video } from 'lucide-react';
import type { Conversation } from '../../api/clients/chat';
import { Button } from '../../components/ui/button';
import { Tooltip } from '../../components/ui/tooltip';
import { canOfferCall } from '../calls/callAvailability';
import { isCallBusy, useCalls } from '../calls/callsContext';

/** Start an audio or video call, or join the live call of this conversation, from the chat header. */
export function CallButtons({ conversation }: { conversation: Conversation }) {
  const calls = useCalls();
  if (!calls.available || !canOfferCall(conversation)) return null;

  const busy = isCallBusy(calls.state.phase);
  const active = conversation.activeCall;
  const joinable = active !== null && active.state === 'active' && active.myState !== 'joined';

  return (
    <>
      {active && joinable && (
        <Button
          size="sm"
          aria-label="Join call"
          disabled={busy}
          onClick={() => void calls.accept(active.id)}
        >
          <Phone className="h-3.5 w-3.5" />
          Join call
        </Button>
      )}
      <Tooltip content="Audio call">
        <Button
          variant="outline"
          size="sm"
          aria-label="Start audio call"
          disabled={busy}
          onClick={() => void calls.start(conversation.id, 'audio')}
        >
          <Phone className="h-3.5 w-3.5" />
        </Button>
      </Tooltip>
      <Tooltip content="Video call">
        <Button
          variant="outline"
          size="sm"
          aria-label="Start video call"
          disabled={busy}
          onClick={() => void calls.start(conversation.id, 'video')}
        >
          <Video className="h-3.5 w-3.5" />
        </Button>
      </Tooltip>
    </>
  );
}
