import { Phone } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { useOpenChatDm } from '../chat/useOpenChatDm';
import { useAchilles } from '../../store/AchillesContext';
import { canOfferCall } from './callAvailability';
import { isCallBusy, useCalls } from './callsContext';

/** Audio call from a profile card: finds or opens the DM, then rings it when the DM allows calls. */
export function ProfileCallButton({ userId, onClose }: { userId: string; onClose: () => void }) {
  const calls = useCalls();
  const { currentUser } = useAchilles();
  const openChatDm = useOpenChatDm();
  if (!calls.available || userId === currentUser.id) return null;

  const callPerson = async () => {
    const conversation = await openChatDm(userId, 'dm');
    if (conversation && canOfferCall(conversation)) {
      await calls.start(conversation.id, 'audio');
    }
  };

  return (
    <Button
      variant="outline"
      size="sm"
      className="flex-1"
      disabled={isCallBusy(calls.state.phase)}
      onClick={() => {
        onClose();
        void callPerson();
      }}
    >
      <Phone className="h-3.5 w-3.5" />
      Call
    </Button>
  );
}
