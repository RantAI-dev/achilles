import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Phone, PhoneOff } from 'lucide-react';
import { GroupAvatar } from '../../components/ui/GroupAvatar';
import { UserAvatar } from '../../components/ui/UserAvatar';
import type { UserProfile } from '../../types/achilles';
import { formatCallDuration } from './callLabels';
import type { OverlayView } from './callOverlayView';
import { ringRemainingMs } from './state/callRing';
import { useNow } from './useNow';
import { Button } from '../../components/ui/button';

export const ENDED_LINE_MS = 4_000;
export const NOTICE_MS = 3_000;

export interface CallOverlayActions {
  accept(callId: string, opts?: { audioOnly?: boolean }): void;
  decline(callId: string): void;
  cancel(callId: string): void;
  dismiss(): void;
}

interface CallOverlayProps {
  view: OverlayView | null;
  userOf: (userId: string) => UserProfile | null;
  actions: CallOverlayActions;
}

/** The ring, the outgoing ring, a busy-tab pill, and the one-line notices. Presentational. */
export const CallOverlay: React.FC<CallOverlayProps> = ({ view, userOf, actions }) => {
  if (!view) return null;
  // On the body and above its sheets: an open drawer or phone page hides the app root, call card included.
  return createPortal(
    <div data-call-overlay className="pointer-events-none fixed inset-x-0 top-4 z-[60] flex justify-center px-4">
      <div className="pointer-events-auto w-full max-w-sm">
        {view.kind === 'incoming' && view.silent && <SilentPill view={view} actions={actions} />}
        {view.kind === 'incoming' && !view.silent && (
          <IncomingCard view={view} userOf={userOf} actions={actions} />
        )}
        {view.kind === 'waiting' && (
          <div role="status" className="flex items-center justify-between gap-3 rounded-full border border-border bg-card px-4 py-2 shadow-lg">
            <span className="truncate text-sm font-medium text-foreground">{view.title} is calling</span>
            <Button variant="destructive" size="sm" aria-label="Decline call" onClick={() => actions.decline(view.call.id)}>
              <PhoneOff className="h-3.5 w-3.5" />
              Decline
            </Button>
          </div>
        )}
        {view.kind === 'outgoing' && <OutgoingCard view={view} actions={actions} />}
        {view.kind === 'notice' && <NoticeLine text={view.text} />}
        {view.kind === 'ended' && <EndedLine line={view.line} onDone={actions.dismiss} />}
      </div>
    </div>,
    document.body
  );
};

function Countdown({ call }: { call: Parameters<typeof ringRemainingMs>[0] }) {
  const now = useNow();
  return <span className="tabular-nums">{formatCallDuration(ringRemainingMs(call, now))}</span>;
}

type IncomingView = Extract<OverlayView, { kind: 'incoming' }>;

function IncomingCard({
  view,
  userOf,
  actions,
}: {
  view: IncomingView;
  userOf: (userId: string) => UserProfile | null;
  actions: CallOverlayActions;
}) {
  const mediaLabel = view.call.mediaKind === 'video' ? 'Video call' : 'Audio call';
  const caller = view.avatar.kind === 'user' ? userOf(view.avatar.userId) : null;
  return (
    <div role="dialog" aria-label="Incoming call" className="rounded-2xl border border-border bg-card p-5 text-card-foreground shadow-xl">
      <div className="flex items-center gap-3">
        {view.avatar.kind === 'group' ? (
          <GroupAvatar name={view.title} id={view.avatar.conversationId} size="md" />
        ) : (
          caller && <UserAvatar user={caller} size="md" />
        )}
        <div className="min-w-0">
          <p className="truncate text-base font-semibold">{view.title}</p>
          <p className="truncate text-sm text-muted-foreground">
            {view.avatar.kind === 'group' ? `${view.who} · ${mediaLabel}` : mediaLabel}
          </p>
          <p className="text-xs text-muted-foreground">
            Ringing · <Countdown call={view.call} />
          </p>
        </div>
      </div>
      <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
        <Button variant="destructive" size="sm" aria-label="Decline call" onClick={() => actions.decline(view.call.id)}>
          <PhoneOff className="h-3.5 w-3.5" />
          Decline
        </Button>
        {view.call.mediaKind === 'video' && (
          <Button
            variant="outline"
            size="sm"
            aria-label="Accept with audio only"
            onClick={() => actions.accept(view.call.id, { audioOnly: true })}
          >
            <Phone className="h-3.5 w-3.5" />
            Audio only
          </Button>
        )}
        <Button size="sm" aria-label="Accept call" onClick={() => actions.accept(view.call.id)}>
          <Phone className="h-3.5 w-3.5" />
          Accept
        </Button>
      </div>
    </div>
  );
}

/** A silent ring (Do Not Disturb): no tone, a small pill with the same answers as the card. */
function SilentPill({ view, actions }: { view: IncomingView; actions: CallOverlayActions }) {
  return (
    <div role="status" aria-label="Silent incoming call" className="flex items-center justify-between gap-3 rounded-full border border-border bg-card px-4 py-2 shadow-lg">
      <span className="truncate text-sm font-medium text-foreground">
        {view.title} · <Countdown call={view.call} />
      </span>
      <div className="flex items-center gap-2">
        <Button variant="destructive" size="sm" aria-label="Decline call" onClick={() => actions.decline(view.call.id)}>
          <PhoneOff className="h-3.5 w-3.5" />
        </Button>
        {view.call.mediaKind === 'video' && (
          <Button
            variant="outline"
            size="sm"
            aria-label="Accept with audio only"
            onClick={() => actions.accept(view.call.id, { audioOnly: true })}
          >
            <Phone className="h-3.5 w-3.5" />
          </Button>
        )}
        <Button size="sm" aria-label="Accept call" onClick={() => actions.accept(view.call.id)}>
          <Phone className="h-3.5 w-3.5" />
        </Button>
      </div>
    </div>
  );
}

type OutgoingView = Extract<OverlayView, { kind: 'outgoing' }>;

function OutgoingCard({ view, actions }: { view: OutgoingView; actions: CallOverlayActions }) {
  return (
    <div role="dialog" aria-label="Outgoing call" className="flex items-center justify-between gap-3 rounded-2xl border border-border bg-card p-4 shadow-xl">
      <div className="min-w-0">
        <p className="truncate text-sm font-semibold">{view.title}</p>
        <p className="text-xs text-muted-foreground">
          Ringing… · <Countdown call={view.call} />
        </p>
      </div>
      <Button variant="destructive" size="sm" aria-label="Cancel call" onClick={() => actions.cancel(view.call.id)}>
        <PhoneOff className="h-3.5 w-3.5" />
        Cancel
      </Button>
    </div>
  );
}

/** Shown for 3 s; the store keeps the notice until the next action, so the line hides itself. */
function NoticeLine({ text }: { text: string }) {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const id = setTimeout(() => setVisible(false), NOTICE_MS);
    return () => clearTimeout(id);
  }, []);
  if (!visible) return null;
  return (
    <div role="status" className="rounded-full border border-border bg-card px-4 py-2 text-center text-sm text-muted-foreground shadow-lg">
      {text}
    </div>
  );
}

/** Shown for 4 s, then the store is told to dismiss it. */
function EndedLine({ line, onDone }: { line: string; onDone: () => void }) {
  useEffect(() => {
    const id = setTimeout(onDone, ENDED_LINE_MS);
    return () => clearTimeout(id);
  }, [onDone]);
  return (
    <div role="status" className="rounded-full border border-border bg-card px-4 py-2 text-center text-sm text-muted-foreground shadow-lg">
      {line}
    </div>
  );
}
