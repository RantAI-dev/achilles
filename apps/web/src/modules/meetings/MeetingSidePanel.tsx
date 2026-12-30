import React, { useEffect, useRef, useState } from 'react';
import { Drawer } from 'vaul';
import { X } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { PortalContainerContext, usePortalContainer } from '../../components/ui/portalContainer';
import { cn } from '../../lib/cn';

export type MeetingPanel = 'participants' | 'notes' | 'chat' | 'recordings';

/**
 * The panel open before anyone chooses one: Participants, or Notes when the meeting has notes.
 * Below 1024 px no panel opens by default (it is a sheet over the stage then).
 */
export function defaultMeetingPanel(wide: boolean, notesAvailable: boolean): MeetingPanel | null {
  if (!wide) return null;
  return notesAvailable ? 'notes' : 'participants';
}

/**
 * The panel to show for a choice that may come from another meeting: chat or recordings on a call,
 * notes on a meeting that has none, and notes or recordings on the past page (it shows them inline)
 * count as no choice. The stored choice itself is left alone.
 */
export function validMeetingPanel(
  panel: MeetingPanel | null,
  at: { isCall: boolean; hasNotes: boolean; pastPage: boolean }
): MeetingPanel | null {
  if (!panel) return null;
  if (at.isCall && (panel === 'chat' || panel === 'recordings')) return null;
  if (panel === 'notes' && !at.hasNotes) return null;
  if (at.pastPage && (panel === 'notes' || panel === 'recordings')) return null;
  return panel;
}

const PANEL_TITLE: Record<MeetingPanel, string> = {
  participants: 'Participants',
  notes: 'Notes',
  chat: 'Chat',
  recordings: 'Recordings',
};

const CLOSE_LABEL: Record<MeetingPanel, string> = {
  participants: 'Close participants',
  notes: 'Close notes',
  chat: 'Close chat',
  recordings: 'Close recordings',
};

/** Focuses the bar button that toggles `panel`, so closing a panel leaves focus where it started. */
export function focusMeetingPanelButton(panel: MeetingPanel): void {
  if (typeof document === 'undefined') return;
  // A hidden copy (the bar's right zone on a phone) refuses focus, so try each; a panel opened from
  // More has no button of its own and returns focus to More.
  const targets = [
    ...document.querySelectorAll<HTMLElement>(`[data-meeting-panel-button="${panel}"]`),
    ...document.querySelectorAll<HTMLElement>('[data-meeting-more]'),
  ];
  for (const target of targets) {
    target.focus({ preventScroll: true });
    if (document.activeElement === target) return;
  }
}

interface MeetingSidePanelContentProps {
  panel: MeetingPanel;
  onClose: () => void;
  participants: React.ReactNode;
  notes: React.ReactNode;
  chat: React.ReactNode;
  recordings?: React.ReactNode;
}

/** Header with the panel's name and a close button, then the panel's body. */
const MeetingSidePanelContent: React.FC<MeetingSidePanelContentProps> = ({
  panel,
  onClose,
  participants,
  notes,
  chat,
  recordings,
}) => (
  <>
    <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border px-4">
      <h2 className="text-sm font-semibold text-foreground">{PANEL_TITLE[panel]}</h2>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-label={CLOSE_LABEL[panel]}
        onClick={onClose}
      >
        <X aria-hidden="true" className="h-4 w-4" />
      </Button>
    </div>
    {panel === 'chat' ? (
      // Chat owns its scrolling: the list scrolls and the composer stays pinned at the bottom.
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{chat}</div>
    ) : (
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {panel === 'participants' ? participants : panel === 'recordings' ? recordings : notes}
      </div>
    )}
  </>
);

export interface MeetingSidePanelProps {
  panel: MeetingPanel;
  onClose: () => void;
  participants: React.ReactNode;
  notes: React.ReactNode;
  chat: React.ReactNode;
  recordings?: React.ReactNode;
}

/** The desktop side column (1024 px and wider): a calm card column beside the stage. */
export const MeetingSidePanel: React.FC<MeetingSidePanelProps> = (props) => {
  const handleClose = () => {
    props.onClose();
    focusMeetingPanelButton(props.panel);
  };
  return (
    <aside className="flex min-h-0 w-[360px] shrink-0 flex-col border-l border-border bg-card">
      <MeetingSidePanelContent {...props} onClose={handleClose} />
    </aside>
  );
};

export interface MeetingSidePanelDrawerProps {
  /** The open panel, or null while the sheet is closed (the drawer stays mounted either way). */
  panel: MeetingPanel | null;
  onClose: () => void;
  participants: React.ReactNode;
  notes: React.ReactNode;
  chat: React.ReactNode;
  recordings?: React.ReactNode;
}

/**
 * Below 1024 px the panel is a sheet from the bottom. It portals into the fullscreen element when
 * there is one, so it shows in fullscreen too. The drawer stays mounted with `open` controlled,
 * as PhonePage does, so vaul runs the close focus return when the sheet goes away.
 */
export const MeetingSidePanelDrawer: React.FC<MeetingSidePanelDrawerProps> = (props) => {
  const container = usePortalContainer();
  const [notesDialogHost, setNotesDialogHost] = useState<HTMLDivElement | null>(null);
  // The panel that was open, kept for the close animation and its focus return after `panel`
  // has already flipped to null.
  const lastPanelRef = useRef<MeetingPanel | null>(null);
  useEffect(() => {
    if (props.panel) lastPanelRef.current = props.panel;
  }, [props.panel]);
  const effectivePanel = props.panel ?? lastPanelRef.current;

  return (
    <Drawer.Root
      open={props.panel !== null}
      direction="bottom"
      onOpenChange={(open) => !open && props.onClose()}
    >
      <Drawer.Portal container={container ?? undefined}>
        <Drawer.Overlay className="fixed inset-0 z-50 bg-black/45" />
        <Drawer.Content
          tabIndex={-1}
          onEscapeKeyDown={(event) => {
            if (notesDialogHost?.querySelector('[role="dialog"]')) event.preventDefault();
          }}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            const content = event.currentTarget as HTMLElement | null;
            if (!content) return;
            const finePointer =
              typeof window !== 'undefined' &&
              typeof window.matchMedia === 'function' &&
              window.matchMedia('(pointer: fine)').matches;
            const composer =
              finePointer && effectivePanel === 'chat'
                ? content.querySelector<HTMLTextAreaElement>('[data-meeting-chat-composer]')
                : null;
            (composer ?? content).focus({ preventScroll: true });
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const panel = lastPanelRef.current;
            if (panel) focusMeetingPanelButton(panel);
          }}
          className={cn(
            'fixed inset-x-0 bottom-0 z-50 flex flex-col rounded-t-2xl border-t border-border bg-card text-foreground shadow-lg outline-none',
            // Let a Base UI dialog portaled into the notes sheet escape vaul's transform containing block.
            '[&:has([data-meeting-sheet-portal]_[role=dialog])]:!transform-none [&:has([data-meeting-sheet-portal]_[role=dialog])]:!will-change-auto',
            // Chat keeps a fixed height so the sheet does not jump with each message; vaul's own
            // `fixed` option is avoided (it collapses the height and strands an inline height).
            effectivePanel === 'chat' ? 'h-[80dvh]' : 'max-h-[80%]'
          )}
        >
          {effectivePanel && (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-t-2xl">
              <Drawer.Title className="sr-only">{PANEL_TITLE[effectivePanel]}</Drawer.Title>
              <Drawer.Description className="sr-only">Meeting side panel</Drawer.Description>
              <MeetingSidePanelContent
                panel={effectivePanel}
                onClose={props.onClose}
                participants={props.participants}
                notes={
                  <PortalContainerContext.Provider value={notesDialogHost}>
                    <div
                      className="contents"
                      onPointerDown={(event) => {
                        if (notesDialogHost?.contains(event.target as Node)) event.stopPropagation();
                      }}
                      onPointerMove={(event) => {
                        if (notesDialogHost?.contains(event.target as Node)) event.stopPropagation();
                      }}
                      onPointerUp={(event) => {
                        if (notesDialogHost?.contains(event.target as Node)) event.stopPropagation();
                      }}
                    >
                      {props.notes}
                    </div>
                  </PortalContainerContext.Provider>
                }
                chat={props.chat}
                recordings={props.recordings}
              />
            </div>
          )}
          <div ref={setNotesDialogHost} data-meeting-sheet-portal="" data-vaul-no-drag="" />
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
};
