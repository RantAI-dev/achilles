import React, { useEffect, useMemo, useState } from 'react';
import {
  Calendar as CalendarIcon, Check, CheckCircle2, Mic, MicOff, MonitorUp, Play, Plus, PlusCircle,
  ShieldCheck, Sparkles, Square, Users, Video, VideoOff,
} from 'lucide-react';
import { achillesConferenceOf, useCalendarEvents, useCreateEvent, useOrgCalendarSettings } from '../../api/queries/useCalendar';
import { useAchilles } from '../../store/AchillesContext';
import { useCalendarUiStore } from '../../store/calendarUiStore';
import { canViewAsset, canViewMeeting } from '../../lib/permissions';
import { addDays, formatHour, formatShortDate, getStartTimeOptions, getTimezoneIana, getTodayIso } from '../../lib/schedule';
import { startOfDayInstant, toWireInstant } from '../../lib/zonedTime';
import { Button } from '../../components/ui/button';
import { DatePicker } from '../../components/ui/date-picker';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { SegmentedControl } from '../../components/ui/SegmentedControl';
import { Select } from '../../components/ui/select';
import { Switch } from '../../components/ui/switch';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { formatTaskDueDate } from '../../lib/taskDates';
import type { CompanyHoliday } from '../../types/achilles';

export const MeetingsModule: React.FC = () => {
  const {
    currentUser, users, meetings, assets, spaces, teams, activeMeetingId,
    createMeetingModalOpen, setCreateMeetingModalOpen, createMeeting, startMeeting,
    endMeeting, getUserById, pushMeetingActionToTasks, openWorkspaceAsset, showToast,
  } = useAchilles();
  const calendarSelectedDate = useCalendarUiStore((s) => s.selectedDate);
  const primaryIanaTz = getTimezoneIana(useCalendarUiStore((s) => s.primaryTimezone));
  const calSettings = useOrgCalendarSettings();
  const createEventMutation = useCreateEvent();
  const agendaWindow = useMemo(() => {
    const today = getTodayIso();
    const fromAt = toWireInstant(startOfDayInstant(addDays(today, -7), primaryIanaTz) ?? new Date());
    const toAt = toWireInstant(startOfDayInstant(addDays(today, 30), primaryIanaTz) ?? new Date());
    return { fromAt, toAt };
  }, [primaryIanaTz]);
  const { data: calEvents = [] } = useCalendarEvents(agendaWindow);

  const [rightTab, setRightTab] = useState<'transcript' | 'minutes'>('minutes');
  const [muted, setMuted] = useState(false);
  const [camOn, setCamOn] = useState(true);

  // + New Meeting dialog state
  const [title, setTitle] = useState('');
  const [roomStatus, setRoomStatus] = useState<'live' | 'upcoming'>('live');
  const [meetingDate, setMeetingDate] = useState<string>(getTodayIso());
  const [startHour, setStartHour] = useState<string>('15');
  const [addToCalendar, setAddToCalendar] = useState(false);
  const [participantIds, setParticipantIds] = useState<string[]>([]);
  const [agendaNotes, setAgendaNotes] = useState('');

  const isGuest = currentUser.orgRole === 'guest';

  const { workStartHour, workEndHour } = calSettings;
  const startTimeOptions = useMemo(
    () => getStartTimeOptions(workStartHour, workEndHour),
    [workStartHour, workEndHour]
  );
  // Keep the start time inside the org's work hours even if the stored default is outside them.
  const resolvedStartHour = startTimeOptions.some((o) => o.value === startHour)
    ? startHour
    : (startTimeOptions[0]?.value ?? String(workStartHour));

  const holidayByDate = useMemo(() => {
    const map = new Map<string, CompanyHoliday>();
    calSettings.holidays.forEach((h) => map.set(h.date, h));
    return map;
  }, [calSettings.holidays]);

  useEffect(() => {
    if (createMeetingModalOpen) {
      setTitle('');
      setRoomStatus('live');
      setMeetingDate(calendarSelectedDate || getTodayIso());
      setStartHour('15');
      setAddToCalendar(false);
      setParticipantIds([]);
      setAgendaNotes('');
    }
  }, [createMeetingModalOpen, calendarSelectedDate]);

  const otherUsers = useMemo(
    () => users.filter((u) => u.id !== currentUser.id),
    [users, currentUser.id]
  );

  const toggleParticipant = (uid: string) => {
    setParticipantIds((prev) =>
      prev.includes(uid) ? prev.filter((id) => id !== uid) : [...prev, uid]
    );
  };

  const handleRoomStatusChange = (nextStatus: 'live' | 'upcoming') => {
    setRoomStatus(nextStatus);
    if (nextStatus === 'live') {
      setMeetingDate(getTodayIso());
    }
    setAddToCalendar(nextStatus === 'upcoming');
  };

  // Live rooms always start today. Scheduled meetings use the picked ISO date.
  const displayDate = roomStatus === 'live' ? getTodayIso() : meetingDate || getTodayIso();

  const handleCreateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || isGuest) return;
    const startHourNum = Number(resolvedStartHour);
    const timeLabel =
      roomStatus === 'live'
        ? 'Live Now · Started Just now'
        : `${formatShortDate(displayDate)} · ${formatHour(startHourNum)}`;

    const created = createMeeting({
      title: title.trim(),
      status: roomStatus,
      timeLabel,
      participantIds: [currentUser.id, ...participantIds],
      agendaNotes: agendaNotes.trim() || undefined,
    });
    if (created) {
      if (addToCalendar) {
        const hh = String(Math.floor(startHourNum)).padStart(2, '0');
        const mm = String(Math.round((startHourNum % 1) * 60)).padStart(2, '0');
        createEventMutation.mutate({
          title: created.title,
          layer: 'personal',
          color: 'blue',
          location: roomStatus === 'live' ? 'Achilles Video Room · Live' : 'Achilles Video Room',
          attendeeIds: created.participantIds,
          roomId: null,
          conference: { provider: 'achilles', meetingId: created.id },
          isAllDay: false,
          startLocal: `${displayDate}T${hh}:${mm}:00`,
          timeZone: primaryIanaTz,
          durationMinutes: 60,
        }, {
          onError: () =>
            showToast('Meeting created, calendar event not added', 'Add it from the Calendar instead.', 'info'),
        });
      }
      setCreateMeetingModalOpen(false);
      setRightTab('minutes');
    }
  };

  const visibleMeetings = meetings.filter((m) => canViewMeeting(currentUser, m));
  const meeting = visibleMeetings.find((m) => m.id === activeMeetingId) ?? visibleMeetings[0];

  const newMeetingDialog = (
    <Dialog
      open={createMeetingModalOpen && !isGuest}
      onOpenChange={setCreateMeetingModalOpen}
    >
      <DialogContent
        title="New Meeting"
        description="Start an instant video room or schedule an upcoming meeting."
        className="max-w-lg p-0 overflow-hidden max-h-[88vh] flex flex-col"
      >
        <form onSubmit={handleCreateSubmit} className="flex flex-col flex-1 min-h-0 overflow-hidden">
          <div className="p-5 space-y-4 overflow-y-auto flex-1 min-h-0">
            <div className="space-y-1.5">
              <label htmlFor="new-meeting-title" className="text-xs font-medium text-foreground block">
                Meeting Title
              </label>
              <input
                id="new-meeting-title"
                type="text"
                autoFocus
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Add meeting title"
                className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10"
              />
            </div>

            <div className="space-y-1.5">
              <span className="text-xs font-medium text-foreground block">Room Type</span>
              <SegmentedControl<'live' | 'upcoming'>
                size="md"
                fullWidth
                value={roomStatus}
                onValueChange={handleRoomStatusChange}
                ariaLabel="Meeting room type"
                options={[
                  {
                    value: 'live',
                    label: 'Start Now (Live)',
                    icon: <Video className="h-3.5 w-3.5" />,
                  },
                  {
                    value: 'upcoming',
                    label: 'Schedule (Upcoming)',
                    icon: <CalendarIcon className="h-3.5 w-3.5" />,
                  },
                ]}
              />
            </div>

            {(roomStatus === 'upcoming' || addToCalendar) && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-foreground block">Date</span>
                  <DatePicker
                    value={displayDate}
                    onValueChange={setMeetingDate}
                    minDate={getTodayIso()}
                    disabled={roomStatus === 'live'}
                    weekStartsOn={calSettings.weekStartsOn}
                    workingDays={calSettings.workingDays}
                    holidayByDate={holidayByDate}
                    aria-label="Meeting date"
                    className="w-full"
                  />
                </div>
                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-foreground block">Start Time</span>
                  <Select
                    value={resolvedStartHour}
                    onValueChange={setStartHour}
                    options={startTimeOptions}
                    aria-label="Meeting start time"
                    className="w-full"
                  />
                </div>
              </div>
            )}

            <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/35 px-3.5 py-2.5">
              <label htmlFor="new-meeting-calendar" className="flex items-center gap-2.5 min-w-0 cursor-pointer">
                <div className="h-7 w-7 rounded-md border border-primary/25 bg-primary/10 text-primary flex items-center justify-center shrink-0">
                  <CalendarIcon className="h-3.5 w-3.5" />
                </div>
                <div className="min-w-0">
                  <p className="text-xs font-medium text-foreground">Add to Calendar (Work Week)</p>
                  <p className="text-[11px] text-muted-foreground truncate">
                    Blocks this time on your Work Week calendar
                  </p>
                </div>
              </label>
              <Switch
                id="new-meeting-calendar"
                checked={addToCalendar}
                onCheckedChange={setAddToCalendar}
                aria-label="Add to Calendar (Work Week)"
              />
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">
                  Participants ({1 + participantIds.length})
                </span>
                <span className="text-[11px] text-muted-foreground">Host is auto-included</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/35 bg-primary/10 px-2.5 py-1 text-xs font-medium text-foreground">
                  <UserAvatar user={currentUser} size="xs" />
                  <span>{currentUser.name.split(' ')[0]} (Host)</span>
                </span>

                {otherUsers.map((u) => {
                  const selected = participantIds.includes(u.id);
                  return (
                    <button
                      key={u.id}
                      type="button"
                      onClick={() => toggleParticipant(u.id)}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-[transform,background-color,border-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] cursor-pointer ${
                        selected
                          ? 'border-primary bg-primary/10 text-foreground'
                          : 'border-border bg-background text-muted-foreground hover:text-foreground hover:bg-muted/50'
                      }`}
                    >
                      <UserAvatar user={u} size="xs" />
                      <span>{u.name}</span>
                      {selected && <Check className="h-3 w-3 text-primary shrink-0" />}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="new-meeting-agenda" className="text-xs font-medium text-foreground block">
                Agenda / Kickoff Notes (Optional)
              </label>
              <textarea
                id="new-meeting-agenda"
                rows={3}
                value={agendaNotes}
                onChange={(e) => setAgendaNotes(e.target.value)}
                placeholder="Share goals, links, or decisions to align on..."
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10 resize-none"
              />
            </div>
          </div>

          <div className="px-5 py-3 bg-muted/35 border-t border-border flex items-center justify-end gap-2 shrink-0">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setCreateMeetingModalOpen(false)}
            >
              Cancel
            </Button>
            <Button type="submit" variant="default" size="sm" disabled={!title.trim()}>
              {roomStatus === 'live' ? 'Start Meeting' : 'Schedule Meeting'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );

  if (!meeting) {
    return (
      <div className="h-full flex flex-col items-center justify-center bg-muted/25 p-6 text-center gap-3">
        <div className="h-11 w-11 rounded-xl border border-border bg-card flex items-center justify-center text-muted-foreground">
          <Video className="h-5 w-5" />
        </div>
        <div className="space-y-1 max-w-sm">
          <p className="text-sm font-medium text-foreground">
            No active, upcoming, or recorded meetings for {currentUser.name}.
          </p>
          <p className="text-xs text-muted-foreground">
            {isGuest
              ? 'Meetings you are invited to will appear here.'
              : 'Start an instant video room or schedule an upcoming team sync.'}
          </p>
        </div>
        {!isGuest && (
          <Button
            variant="default"
            size="md"
            onClick={() => setCreateMeetingModalOpen(true)}
          >
            <Plus className="h-4 w-4" />
            <span>New Meeting</span>
          </Button>
        )}
        {newMeetingDialog}
      </div>
    );
  }

  const eventAgendaId = calEvents.find(
    (ev) => achillesConferenceOf(ev.conference)?.meetingId === meeting.id && ev.agendaDocId
  )?.agendaDocId;
  const linkedAssetId = eventAgendaId ?? meeting.linkedAssetId;
  const linkedAsset = linkedAssetId ? assets.find((a) => a.id === linkedAssetId) : undefined;
  const canViewLinkedAsset = Boolean(
    linkedAsset && canViewAsset(currentUser, linkedAsset, spaces, teams)
  );

  const statusPillClass =
    meeting.status === 'live'
      ? 'border-border bg-muted/40 text-rose-600 dark:text-rose-400'
      : meeting.status === 'upcoming'
        ? 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300'
        : 'border-border bg-muted/40 text-muted-foreground';

  const statusPillLabel =
    meeting.status === 'live'
      ? `● REC ${meeting.duration}`
      : meeting.status === 'upcoming'
        ? `UPCOMING · ${meeting.duration}`
        : `RECORDED · ${meeting.duration}`;

  return (
    <div className="h-full flex flex-col bg-muted/25 overflow-hidden">
      {/* Flush h-14 Header */}
      <header className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
            {meeting.title}
          </h1>
          <span className="hidden sm:inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5 text-xs font-medium text-muted-foreground shrink-0">
            <ShieldCheck className="h-3.5 w-3.5" />
            Verified Room
          </span>
          <span className="hidden lg:inline text-xs text-muted-foreground tabular-nums truncate">
            {meeting.timeLabel} · Encrypted Room ·{' '}
            {meeting.status === 'upcoming' ? 'AI Notes Ready' : 'AI Notes On'}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <span
            className={`rounded-md border px-2.5 py-1 text-xs font-mono font-semibold tabular-nums shrink-0 ${statusPillClass}`}
          >
            {statusPillLabel}
          </span>
          {!isGuest && (
            <Button
              variant="default"
              size="md"
              onClick={() => setCreateMeetingModalOpen(true)}
              className="shrink-0"
            >
              <Plus className="h-4 w-4" />
              <span>New Meeting</span>
            </Button>
          )}
        </div>
      </header>

      <div className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-hidden">
        {/* Left: Dark Studio Video Stage Preview */}
        <div className="flex-1 flex flex-col min-w-0 p-5 pb-24 overflow-y-auto">
          {/* Crisp Dark Studio Video Stage */}
          <div className="flex-1 min-h-[300px] rounded-lg bg-zinc-950 border border-border p-4 flex flex-col justify-between">
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 flex-1">
              {meeting.participantIds.map((uid, idx) => {
                const p = getUserById(uid);
                const isSpeaking =
                  meeting.status === 'live' && (idx === 0 || idx === 2);
                const tileBadge =
                  meeting.status === 'upcoming'
                    ? uid === meeting.hostId
                      ? 'Host'
                      : 'Invited'
                    : isSpeaking
                      ? 'Speaking...'
                      : 'Verified';

                return (
                  <div
                    key={uid}
                    className={`relative rounded-lg bg-zinc-900/90 border flex flex-col items-center justify-center p-4 transition-[border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] ${
                      isSpeaking
                        ? 'border-primary ring-1 ring-primary/40'
                        : 'border-white/10'
                    }`}
                  >
                    <UserAvatar user={p} size="lg" />
                    <p className="mt-2.5 text-sm font-semibold text-zinc-100">{p.name}</p>
                    <p className="text-xs text-zinc-400">{p.role}</p>
                    <span className="absolute bottom-2.5 left-2.5 rounded border border-white/10 bg-zinc-950/80 px-2 py-0.5 text-xs text-zinc-300">
                      {tileBadge}
                    </span>
                  </div>
                );
              })}
              {/* Co-view Live Doc Tile (strictly gated with canViewAsset) */}
              {canViewLinkedAsset && linkedAsset && (
                <button
                  type="button"
                  onClick={() => openWorkspaceAsset(linkedAsset.id)}
                  className="rounded-lg border border-white/15 hover:border-primary/70 bg-white/[0.04] hover:bg-white/[0.07] p-4 flex flex-col items-center justify-center text-center transition-[transform,border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer"
                >
                  <MonitorUp className="h-5 w-5 text-primary mb-2" />
                  <p className="text-sm font-semibold text-zinc-200">Co-Viewing Active Doc</p>
                  <p className="text-xs text-zinc-400 mt-0.5 line-clamp-1">
                    Open {linkedAsset.title} →
                  </p>
                </button>
              )}
            </div>

            {/* Controls Bar */}
            <div className="mt-4 pt-3 border-t border-white/10 flex items-center justify-between flex-wrap gap-2">
              <div className="flex items-center gap-2 text-xs text-zinc-400 tabular-nums">
                <Users className="h-4 w-4" />
                <span>{meeting.participantIds.length} verified workspace participants</span>
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                {!isGuest && meeting.status === 'upcoming' && (
                  <Button
                    variant="default"
                    size="sm"
                    onClick={() => startMeeting(meeting.id)}
                  >
                    <Play className="h-3.5 w-3.5" />
                    <span>Start Meeting</span>
                  </Button>
                )}
                {!isGuest && meeting.status === 'live' && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => endMeeting(meeting.id)}
                  >
                    <Square className="h-3.5 w-3.5" />
                    <span>End &amp; Save Recording</span>
                  </Button>
                )}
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
            <SegmentedControl<'minutes' | 'transcript'>
              size="sm"
              fullWidth
              value={rightTab}
              onValueChange={setRightTab}
              ariaLabel="Meeting panel view"
              options={[
                { value: 'minutes', label: 'Copilot Minutes', icon: <Sparkles className="h-3.5 w-3.5" /> },
                { value: 'transcript', label: 'Live Transcript', count: meeting.transcript.length },
              ]}
            />
          </div>

          <div className="flex-1 overflow-y-auto p-4 pb-24 space-y-5">
            {rightTab === 'minutes' ? (
              <>
                <div className="rounded-lg border border-border bg-muted/40 p-4">
                  <p className="text-xs font-semibold uppercase tracking-wider text-primary mb-1.5">
                    {meeting.status === 'upcoming' ? 'Agenda & Kickoff Brief' : 'Executive Summary'}
                  </p>
                  <p className="text-sm text-foreground/90 leading-relaxed">
                    {meeting.executiveSummary}
                  </p>
                </div>

                <div>
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2">
                    Key Decisions
                  </h3>
                  {meeting.keyDecisions.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-border bg-muted/20 p-3 text-xs text-muted-foreground">
                      No key decisions recorded yet.
                    </div>
                  ) : (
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
                  )}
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
                  {meeting.actionItems.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-border bg-muted/20 p-3 text-xs text-muted-foreground">
                      Action items will appear here once extracted by Copilot.
                    </div>
                  ) : (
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
                              {!isGuest && (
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
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div className="space-y-3.5">
                <div className="rounded-md bg-muted/40 border border-border px-3 py-2 text-xs text-muted-foreground">
                  Live speaker-tagged transcript synced with verified Achilles accounts (EN / ID).
                </div>
                {meeting.transcript.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-border bg-muted/20 p-4 text-xs text-muted-foreground text-center">
                    {meeting.status === 'upcoming'
                      ? 'Live transcript will begin automatically when this scheduled room starts.'
                      : 'No transcript entries recorded yet.'}
                  </div>
                ) : (
                  meeting.transcript.map((entry) => {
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
                  })
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {newMeetingDialog}
    </div>
  );
};

