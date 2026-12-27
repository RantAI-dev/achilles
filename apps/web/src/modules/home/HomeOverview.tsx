import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpToLine, Check, LayoutTemplate, Plus, SlidersHorizontal, X } from 'lucide-react';
import { toast } from 'sonner';
import { buttonVariants } from '../../components/ui/button';
import { Tooltip } from '../../components/ui/tooltip';
import { cn } from '../../lib/cn';
import { useIsPhone } from '../../lib/phone';
import { getDynamicGreeting } from '../../lib/schedule';
import { useAchilles } from '../../store/AchillesContext';
import { HomeBackdrop } from './HomeBackdrop';
import { BackgroundMenu, GHOST_BTN, OUTLINE_BTN, PHONE_ICON_BTN, TemplatesMenu } from './HomeCustomize';
import { HomeFilesCard, HomeFilesPreview } from './HomeFilesCard';
import { HomeInbox } from './HomeInbox';
import { HomeDueSoon, HomeSchedule } from './HomeSide';
import { HomeSummary } from './HomeSummary';
import { ComposerPreview, HomeWidgetGallery } from './HomeWidgetGallery';
import { HomeWidgetGrid } from './HomeWidgetGrid';
import { HomeAgenda, HomeAgentActivity, HomeApprovals, HomeMonth, HomeProjects } from './HomeWidgetsExtra';
import { TEMPLATES, WIDGETS, addWidget, placeWidgets, removeWidget, resizeWidget, tidyLayout, type PlacedWidget, type TemplateId, type WidgetId } from './homeLayout';
import { homeMeetingsTodayCount, type HomeMeetingRow } from './homeMeetingCount';
import { useHomePrefs } from './homePrefs';
import { useHomeInbox } from './useHomeInbox';
import { useHomeSchedule } from './useHomeSchedule';
import type { HomeRequestsView } from './useHomeRequests';
import type { HomeWorkView } from './useHomeWork';

interface HomeOverviewProps {
  firstName: string;
  work: HomeWorkView;
  requests: HomeRequestsView;
  liveMeetings: { id: string; title: string }[];
  /** Every meeting the caller participates in, ended ones included, for the header count. */
  meetings: readonly HomeMeetingRow[];
  /** Today in the calendar zone (`meetingsTimeZone`), the day the header count means. */
  meetingsTodayIso: string;
  meetingsTimeZone: string;
  /** The Do not disturb and New buttons, already wired. */
  headerActions: React.ReactNode;
  /** The Copilot composer, shown by the Copilot widget. */
  composer: React.ReactNode;
}

const PRIMARY_BTN = cn(buttonVariants({ variant: 'default', size: 'sm' }), 'h-8 gap-1.5 px-3 text-[13px]');

export const HomeOverview: React.FC<HomeOverviewProps> = ({
  firstName,
  work,
  requests,
  liveMeetings,
  meetings,
  meetingsTodayIso,
  meetingsTimeZone,
  headerActions,
  composer,
}) => {
  const ctx = useAchilles();
  const { currentUser, getUserById, navigateToEntity, openWorkspaceAsset, setActiveModule } = ctx;
  const schedule = useHomeSchedule(currentUser.id, meetingsTodayIso);
  const inbox = useHomeInbox();
  const prefs = useHomePrefs(currentUser.id);
  const { layout } = prefs;
  const [editing, setEditing] = useState(false);
  const [galleryOpen, setGalleryOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const scopedProject = work.scopedProject;
  const agentRuns = useMemo(
    () => ctx.agentAuditLogs.filter((e) => e.invokedByUserId === currentUser.id || e.agentOwnerId === currentUser.id),
    [ctx.agentAuditLogs, currentUser.id]
  );

  // Esc leaves edit mode, unless a menu or dialog is open (they close first and stop the event).
  useEffect(() => {
    if (!editing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('[role="dialog"]')) setEditing(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editing]);

  /** Applies a layout change and offers Undo, which puts back exactly what was there. */
  const change = (next: PlacedWidget[], message: string) => {
    const prev = layout;
    prefs.setLayout(next);
    toast(message, { action: { label: 'Undo', onClick: () => prefs.setLayout(prev) } });
  };

  const renderWidget = (w: PlacedWidget, preview = false): React.ReactNode => {
    switch (w.id) {
      case 'composer':
        return preview ? <ComposerPreview /> : composer;
      case 'inbox':
        return (
          <HomeInbox
            approvals={requests.approvals}
            apiRequests={requests}
            items={inbox}
            getUser={getUserById}
            compact={w.size === 'm'}
            onOpenApproval={requests.openRequest}
            onDecide={requests.decideRequest}
          />
        );
      case 'approvals':
        return (
          <HomeApprovals
            approvals={requests.approvals}
            apiRequests={requests}
            getUser={getUserById}
            onOpen={requests.openRequest}
            onDecide={requests.decideRequest}
            onAll={requests.openAllRequests}
          />
        );
      case 'upnext':
        return (
          <HomeSchedule
            today={schedule.today}
            upcoming={schedule.upcoming}
            liveMeetings={liveMeetings}
            onOpen={() => setActiveModule('calendar')}
            onJoin={(id) => navigateToEntity('meetings', id)}
            onAll={() => setActiveModule('calendar')}
          />
        );
      case 'agenda':
        return <HomeAgenda events={schedule.all} todayIso={schedule.todayIso} onOpen={() => setActiveModule('calendar')} onAll={() => setActiveModule('calendar')} />;
      case 'minical':
        return <HomeMonth events={schedule.all} todayIso={schedule.todayIso} onOpen={() => setActiveModule('calendar')} />;
      case 'due':
        return (
          <HomeDueSoon
            tasks={work.tasks.slice(0, w.size === 's' ? 3 : 5)}
            status={work.status}
            canCompleteInline={work.canCompleteInline}
            onComplete={work.completeTask}
            onOpen={work.openTask}
            onAll={work.openAll}
            onRetry={work.retry}
            hasNextPage={work.hasNextPage}
            onLoadMore={work.fetchNextPage}
            loadingMore={work.isFetchingNextPage}
            nextPageError={work.nextPageError}
            focusActive={work.focusActive}
            focusName={work.focusName}
            onClearFocus={work.clearFocus}
            todayIso={work.todayIso}
          />
        );
      case 'projects':
        return (
          <HomeProjects
            items={work.projectProgress}
            onOpen={work.openProject}
            onAll={work.openAll}
          />
        );
      case 'files':
        return preview ? (
          <HomeFilesPreview />
        ) : (
          <HomeFilesCard
            columns={w.size === 'm' ? 2 : w.size === 'l' ? 3 : 4}
            scopeProjectId={scopedProject?.id ?? null}
            onOpen={openWorkspaceAsset}
            onAll={() => setActiveModule('workspace')}
            onClearScope={work.clearFocus}
          />
        );
      case 'agents':
        return <HomeAgentActivity entries={agentRuns} agents={ctx.agents} onOpen={() => setActiveModule('agents')} />;
    }
  };

  const add = (id: WidgetId) => {
    setGalleryOpen(false);
    setEditing(true);
    change(addWidget(layout, id), `${WIDGETS[id].name} added`);
  };

  const isPhone = useIsPhone();

  return (
    <div ref={scrollRef} className="relative h-full overflow-y-auto [scrollbar-gutter:stable]">
      <HomeBackdrop art={prefs.art} image={prefs.image} />
      <div className="@container/home relative mx-auto flex min-h-full w-full max-w-[1120px] flex-col px-4 pb-4 pt-6 max-md:pt-[calc(env(safe-area-inset-top)+64px)] sm:px-8">
        {isPhone && <p className="mb-0.5 text-[13px] text-fg-2">{schedule.todayLabel}</p>}
        <div className={cn('flex min-h-9 flex-wrap items-center gap-2 pt-1 sm:flex-nowrap max-md:pt-0', editing ? 'max-md:flex-wrap' : 'max-md:flex-nowrap')}>
          <h1 className="min-w-0 flex-1 basis-full truncate text-[22px] font-semibold tracking-[-0.02em] text-foreground sm:basis-auto max-md:basis-auto">
            {getDynamicGreeting()}, {firstName}
          </h1>
          {/* On a phone the actions shrink to icons so they share the greeting's line; the edit tools get their own. */}
          <div className={cn('flex flex-wrap items-center gap-2 max-md:shrink-0 max-md:flex-nowrap max-md:gap-1', editing && 'max-md:w-full')}>
            {editing ? (
              <>
                <button type="button" data-home-add onClick={() => setGalleryOpen(true)} className={cn(GHOST_BTN, 'max-md:h-10')}>
                  <Plus className="h-3.5 w-3.5" />
                  Add widget
                </button>
                <TemplatesMenu layout={layout} onApply={(id: TemplateId) => change(TEMPLATES[id].widgets, `${TEMPLATES[id].name} template applied`)} />
                <BackgroundMenu art={prefs.art} image={prefs.image} setArt={prefs.setArt} setImage={prefs.setImage} />
                <Tooltip content="Close the gaps between widgets" side="bottom">
                  <button
                    type="button"
                    disabled={layout.every((w) => w.y === undefined)}
                    onClick={() => change(tidyLayout(layout), 'Widgets tidied up')}
                    className={cn(GHOST_BTN, PHONE_ICON_BTN)}
                  >
                    <ArrowUpToLine className="h-3.5 w-3.5" />
                    <span className="max-md:sr-only">Tidy up</span>
                  </button>
                </Tooltip>
                <button type="button" onClick={() => setEditing(false)} className={cn(PRIMARY_BTN, 'max-md:ml-auto max-md:h-10')}>
                  <Check className="h-3.5 w-3.5" />
                  Done
                </button>
              </>
            ) : (
              <>
                <button type="button" onClick={() => setEditing(true)} aria-label="Customize" className={cn(GHOST_BTN, PHONE_ICON_BTN)}>
                  <SlidersHorizontal className="h-3.5 w-3.5" />
                  <span className="max-md:hidden">Customize</span>
                </button>
                {headerActions}
              </>
            )}
          </div>
        </div>

        <p className="mb-6 mt-1.5 flex min-h-5 items-center gap-1.5 text-[13.5px] tabular-nums text-fg-2">
          {editing ? (
            <span className="truncate">Drag widgets anywhere · gaps stay where you leave them · saved automatically</span>
          ) : (
            <HomeSummary
              todayLabel={schedule.todayLabel}
              approvals={requests.count}
              dueToday={work.dueTodayCount}
              meetings={homeMeetingsTodayCount(schedule.today, meetings, meetingsTodayIso, meetingsTimeZone)}
              tasksAvailable={work.status !== 'hidden'}
              onOpen={setActiveModule}
            />
          )}
          {scopedProject && !editing && (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-foreground">
              <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: scopedProject.color }} />
              {scopedProject.name}
              <Tooltip content="Show all projects" side="bottom">
                <button
                  type="button"
                  aria-label="Clear project scope"
                  onClick={work.clearFocus}
                  className="rounded-full p-0.5 text-fg-3 transition-colors duration-150 hover:bg-hover hover:text-foreground cursor-pointer"
                >
                  <X className="h-3 w-3" />
                </button>
              </Tooltip>
            </span>
          )}
        </p>

        {layout.length === 0 ? (
          <div className="grid flex-1 place-items-center pb-16 text-center text-fg-2">
            <div>
              <h3 className="text-[15px] font-semibold text-foreground">Your Home is empty</h3>
              <p className="mb-3.5 mt-1 text-[13px]">Add the widgets you check every day.</p>
              <div className="flex justify-center gap-2">
                <button type="button" data-home-add onClick={() => setGalleryOpen(true)} className={PRIMARY_BTN}>
                  <Plus className="h-3.5 w-3.5" />
                  Add widget
                </button>
                <button type="button" onClick={() => change(TEMPLATES.overview.widgets, 'Overview template applied')} className={OUTLINE_BTN}>
                  <LayoutTemplate className="h-3.5 w-3.5" />
                  Use a template
                </button>
              </div>
            </div>
          </div>
        ) : (
          <HomeWidgetGrid
            layout={layout}
            editing={editing}
            renderWidget={renderWidget}
            scrollRef={scrollRef}
            onPlace={(at) => prefs.setLayout(placeWidgets(layout, at))}
            onResize={(id, size) => prefs.setLayout(resizeWidget(layout, id, size))}
            onRemove={(id) => change(removeWidget(layout, id), `${WIDGETS[id].name} removed`)}
          />
        )}
      </div>
      <HomeWidgetGallery open={galleryOpen} onOpenChange={setGalleryOpen} layout={layout} onAdd={add} renderPreview={(w) => renderWidget(w, true)} />
    </div>
  );
};
