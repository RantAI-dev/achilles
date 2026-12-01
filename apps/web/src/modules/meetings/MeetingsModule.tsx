import React, { useState } from 'react';
import {
  Check,
  CheckCircle2,
  Mic,
  MicOff,
  MonitorUp,
  PlusCircle,
  ShieldCheck,
  Sparkles,
  Users,
  Video,
  VideoOff,
} from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import { Button } from '../../components/ui/button';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { formatTaskDueDate } from '../../lib/taskDates';

export const MeetingsModule: React.FC = () => {
  const {
    meetings,
    activeMeetingId,
    getUserById,
    pushMeetingActionToTasks,
    openWorkspaceAsset,
  } = useAchilles();

  const [rightTab, setRightTab] = useState<'transcript' | 'minutes'>('minutes');
  const [muted, setMuted] = useState(false);
  const [camOn, setCamOn] = useState(true);

  const meeting = meetings.find((m) => m.id === activeMeetingId) ?? meetings[0];

  return (
    <div className="h-full flex flex-col bg-muted/25 overflow-hidden">
      {/* Flush h-14 Header */}
      <header className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
            {meeting.title}
          </h1>
          <span className="hidden sm:inline-flex items-center gap-1 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300 shrink-0">
            <ShieldCheck className="h-3.5 w-3.5" />
            Authenticated Accounts Only
          </span>
          <span className="hidden lg:inline text-xs text-muted-foreground tabular-nums truncate">
            {meeting.timeLabel} · Encrypted Room · AI Notes On
          </span>
        </div>

        <span className="rounded-md border border-border bg-muted/40 px-2.5 py-1 text-xs font-mono font-semibold text-rose-600 dark:text-rose-400 tabular-nums shrink-0">
          ● REC {meeting.duration}
        </span>
      </header>

      <div className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-hidden">
        {/* Left: Dark Studio Video Stage Preview */}
        <div className="flex-1 flex flex-col min-w-0 p-5 overflow-y-auto">
          {/* Crisp Dark Studio Video Stage */}
          <div className="flex-1 min-h-[300px] rounded-lg bg-zinc-950 border border-border p-4 flex flex-col justify-between">
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 flex-1">
              {meeting.participantIds.map((uid, idx) => {
                const p = getUserById(uid);
                const isSpeaking = idx === 0 || idx === 2;
                return (
                  <div
                    key={uid}
                    className={`relative rounded-lg bg-zinc-900/90 border flex flex-col items-center justify-center p-4 transition-colors ${
                      isSpeaking
                        ? 'border-primary ring-1 ring-primary/40'
                        : 'border-white/10'
                    }`}
                  >
                    <UserAvatar user={p} size="lg" />
                    <p className="mt-2.5 text-sm font-semibold text-zinc-100">{p.name}</p>
                    <p className="text-xs text-zinc-400">{p.role}</p>
                    <span className="absolute bottom-2.5 left-2.5 rounded border border-white/10 bg-zinc-950/80 px-2 py-0.5 text-xs text-zinc-300">
                      {isSpeaking ? 'Speaking...' : 'Verified'}
                    </span>
                  </div>
                );
              })}
              {/* Co-view Live Doc Tile */}
              <button
                type="button"
                onClick={() => openWorkspaceAsset('asset-doc-1')}
                className="rounded-lg border border-dashed border-white/20 hover:border-primary/70 bg-white/[0.03] hover:bg-white/[0.06] p-4 flex flex-col items-center justify-center text-center transition-[transform,border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer"
              >
                <MonitorUp className="h-5 w-5 text-primary mb-2" />
                <p className="text-sm font-semibold text-zinc-200">Co-Viewing Active Doc</p>
                <p className="text-xs text-zinc-400 mt-0.5">Open Q4 Product Launch Plan →</p>
              </button>
            </div>

            {/* Controls Bar */}
            <div className="mt-4 pt-3 border-t border-white/10 flex items-center justify-between flex-wrap gap-2">
              <div className="flex items-center gap-2 text-xs text-zinc-400 tabular-nums">
                <Users className="h-4 w-4" />
                <span>{meeting.participantIds.length} verified workspace participants</span>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  variant={muted ? 'destructive' : 'secondary'}
                  size="md"
                  onClick={() => setMuted((m) => !m)}
                  className={
                    muted
                      ? ''
                      : 'bg-zinc-800 text-zinc-100 hover:bg-zinc-700 border border-white/10'
                  }
                >
                  {muted ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
                  {muted ? 'Muted' : 'Mic On'}
                </Button>
                <Button
                  variant={!camOn ? 'destructive' : 'secondary'}
                  size="md"
                  onClick={() => setCamOn((c) => !c)}
                  className={
                    !camOn
                      ? ''
                      : 'bg-zinc-800 text-zinc-100 hover:bg-zinc-700 border border-white/10'
                  }
                >
                  {camOn ? <Video className="h-4 w-4" /> : <VideoOff className="h-4 w-4" />}
                  {camOn ? 'Cam On' : 'Cam Off'}
                </Button>
              </div>
            </div>
          </div>
        </div>

        {/* Right: Live Transcript & Copilot Minutes Panel */}
        <div className="w-full lg:w-[410px] shrink-0 border-t lg:border-t-0 lg:border-l border-border bg-card flex flex-col">
          <div className="p-3 border-b border-border">
            <div className="grid grid-cols-2 gap-1 rounded-md bg-muted/60 p-0.5">
              <button
                type="button"
                onClick={() => setRightTab('minutes')}
                className={`inline-flex items-center justify-center gap-1.5 rounded-[5px] py-1.5 text-sm font-medium transition-colors duration-150 cursor-pointer ${
                  rightTab === 'minutes'
                    ? 'bg-background text-foreground shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <Sparkles className="h-4 w-4 text-primary" />
                Copilot Minutes
              </button>
              <button
                type="button"
                onClick={() => setRightTab('transcript')}
                className={`inline-flex items-center justify-center gap-1.5 rounded-[5px] py-1.5 text-sm font-medium transition-colors duration-150 tabular-nums cursor-pointer ${
                  rightTab === 'transcript'
                    ? 'bg-background text-foreground shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                Live Transcript ({meeting.transcript.length})
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-4 pb-24 space-y-5">
            {rightTab === 'minutes' ? (
              <>
                <div className="rounded-lg border border-border bg-muted/40 p-4">
                  <p className="text-xs font-semibold uppercase tracking-wider text-primary mb-1.5">
                    Executive Summary
                  </p>
                  <p className="text-sm text-foreground/90 leading-relaxed">
                    {meeting.executiveSummary}
                  </p>
                </div>

                <div>
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2">
                    Key Decisions
                  </h3>
                  <ul className="space-y-2">
                    {meeting.keyDecisions.map((d, i) => (
                      <li
                        key={i}
                        className="flex items-start gap-2.5 rounded-lg border border-border bg-muted/35 p-3 text-sm text-foreground/90"
                      >
                        <CheckCircle2 className="h-4 w-4 text-emerald-500 mt-0.5 shrink-0" />
                        <span>{d}</span>
                      </li>
                    ))}
                  </ul>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Action Items (1-Click Sync)
                    </h3>
                    <span className="text-xs font-mono text-muted-foreground">
                      Auto-extracted
                    </span>
                  </div>
                  <div className="space-y-2.5">
                    {meeting.actionItems.map((item) => {
                      const pic = getUserById(item.assigneeId);
                      const pushed = Boolean(item.pushedTaskId);
                      return (
                        <div
                          key={item.id}
                          className="rounded-lg border border-border bg-background/60 p-3.5 space-y-2.5"
                        >
                          <p className="text-sm font-medium text-foreground leading-snug">
                            {item.title}
                          </p>
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                              <UserAvatar user={pic} size="xs" />
                              <span>{pic.name.split(' ')[0]}</span>
                              <span>·</span>
                              <span>{formatTaskDueDate(item.dueDate)}</span>
                            </div>
                            <Button
                              variant={pushed ? 'outline' : 'default'}
                              size="sm"
                              onClick={() => pushMeetingActionToTasks(meeting.id, item.id)}
                              className={
                                pushed
                                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/15'
                                  : ''
                              }
                            >
                              {pushed ? <Check className="h-3.5 w-3.5" /> : <PlusCircle className="h-3.5 w-3.5" />}
                              {pushed ? 'Pushed to Tasks' : 'Push to Tasks'}
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </>
            ) : (
              <div className="space-y-3.5">
                <div className="rounded-md bg-muted/40 border border-border px-3 py-2 text-xs text-muted-foreground">
                  Live speaker-tagged transcript synced with verified Achilles accounts (EN / ID).
                </div>
                {meeting.transcript.map((entry) => {
                  const speaker = getUserById(entry.speakerId);
                  return (
                    <div key={entry.id} className="flex items-start gap-2.5">
                      <UserAvatar user={speaker} size="sm" />
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-semibold text-foreground">
                            {speaker.name}
                          </span>
                          <span className="text-xs font-mono text-muted-foreground tabular-nums">
                            {entry.timestamp}
                          </span>
                        </div>
                        <p className="mt-0.5 text-sm text-foreground/85 leading-relaxed">
                          {entry.text}
                        </p>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
