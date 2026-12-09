import React from 'react';
import { Drawer } from 'vaul';
import { X } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { usePortalContainer } from '../../components/ui/portalContainer';

export type MeetingPanel = 'participants' | 'notes';

/**
 * The panel open before anyone chooses one: Participants, or Notes when the meeting has notes.
 * Below 1024 px no panel opens by default (it is a sheet over the stage then).
 */
export function defaultMeetingPanel(wide: boolean, notesAvailable: boolean): MeetingPanel | null {
  if (!wide) return null;
  return notesAvailable ? 'notes' : 'participants';
}

interface MeetingSidePanelContentProps {
  panel: MeetingPanel;
  onClose: () => void;
  participants: React.ReactNode;
  notes: React.ReactNode;
}

const PANEL_TITLE: Record<MeetingPanel, string> = { participants: 'Participants', notes: 'Notes' };

/** Header with the panel's name and a close button, then the panel's body. */
const MeetingSidePanelContent: React.FC<MeetingSidePanelContentProps> = ({ panel, onClose, participants, notes }) => (
  <>
    <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border px-4">
      <h2 className="text-sm font-semibold text-foreground">{PANEL_TITLE[panel]}</h2>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-label={panel === 'participants' ? 'Close participants' : 'Close notes'}
        onClick={onClose}
      >
        <X aria-hidden="true" className="h-4 w-4" />
      </Button>
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto p-4">{panel === 'participants' ? participants : notes}</div>
  </>
);

export interface MeetingSidePanelProps {
  panel: MeetingPanel;
  onClose: () => void;
  participants: React.ReactNode;
  notes: React.ReactNode;
}

/** The desktop side column (1024 px and wider): a calm card column beside the stage. */
export const MeetingSidePanel: React.FC<MeetingSidePanelProps> = (props) => (
  <aside className="flex min-h-0 w-[360px] shrink-0 flex-col border-l border-border bg-card">
    <MeetingSidePanelContent {...props} />
  </aside>
);

/**
 * Below 1024 px the panel is a sheet from the bottom. It portals into the fullscreen element when
 * there is one, so it shows in fullscreen too.
 */
export const MeetingSidePanelDrawer: React.FC<MeetingSidePanelProps> = (props) => {
  const container = usePortalContainer();
  return (
    <Drawer.Root open direction="bottom" onOpenChange={(open) => !open && props.onClose()}>
      <Drawer.Portal container={container ?? undefined}>
        <Drawer.Overlay className="fixed inset-0 z-50 bg-black/45" />
        <Drawer.Content className="fixed inset-x-0 bottom-0 z-50 flex max-h-[80%] flex-col overflow-hidden rounded-t-2xl border-t border-border bg-card text-foreground shadow-lg outline-none">
          <Drawer.Title className="sr-only">{PANEL_TITLE[props.panel]}</Drawer.Title>
          <Drawer.Description className="sr-only">Meeting side panel</Drawer.Description>
          <MeetingSidePanelContent {...props} />
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
};
