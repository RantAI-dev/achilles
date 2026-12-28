import React from 'react';
import {
  ArrowUpRight,
  CalendarClock,
  CalendarPlus,
  Check,
  Database,
  FileText,
  Lock,
  Mail,
  MessageCircle,
  Unlink,
  Video,
} from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { LockedResourceRow } from '../attachments/ItemFileRow';
import { ItemScheduleDialog } from './ItemScheduleDialog';
import type { DemoItemResourcesState } from './useDemoItemResources';
import type { VisibleResource } from './types';

function resourceIcon(resource: VisibleResource): React.ReactNode {
  if (resource.ref.sourceModule === 'chat') return <MessageCircle className="h-4 w-4" />;
  if (resource.ref.sourceModule === 'meetings') return <Video className="h-4 w-4" />;
  if (resource.ref.sourceModule === 'mail') return <Mail className="h-4 w-4" />;
  if (resource.ref.sourceModule === 'base' || resource.assetKind === 'base') {
    return <Database className="h-4 w-4" />;
  }
  return <FileText className="h-4 w-4" />;
}

export interface ItemLinkedResourcesSectionProps {
  state: DemoItemResourcesState;
}

/**
 * Linked resources section for a demo work item: keeps only non-file links (docs, meetings,
 * mail, chat, base records, the origin of the work) and the calendar controls.
 */
export const ItemLinkedResourcesSection: React.FC<ItemLinkedResourcesSectionProps> = ({
  state,
}) => {
  const {
    item,
    resources,
    actions,
    isGuest,
    canEdit,
    source,
    resourceLinks,
    followed,
    timeBlock,
    blockTimeLabel,
    openInCalendar,
    scheduleOpen,
    setScheduleOpen,
    resourceNotice,
    unlinkRow,
    linkedSectionRef,
    resourceListRef,
  } = state;

  return (
    <section
      ref={linkedSectionRef}
      tabIndex={-1}
      aria-label="Linked resources"
      className="mt-7 outline-none"
    >
      <div className="mb-2 flex min-h-8 items-center justify-between gap-2">
        <h3 className="text-[13px] font-semibold text-foreground">Linked resources</h3>
      </div>

      <div className="mb-3 flex flex-wrap gap-1.5">
        <button
          type="button"
          onClick={() => actions.setCalendarSubscription('item', item.id, !followed)}
          aria-pressed={followed}
          className={`inline-flex h-8 items-center gap-1.5 rounded-md border px-2 text-xs font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11 ${
            followed
              ? 'border-primary/40 bg-primary/10 text-primary'
              : 'border-border bg-background text-muted-foreground hover:text-foreground'
          }`}
        >
          {followed ? <Check className="h-3.5 w-3.5" /> : <CalendarPlus className="h-3.5 w-3.5" />}
          {followed ? 'Hide my markers' : 'Show dates in My calendar'}
        </button>
        {canEdit && !timeBlock && (
          <button
            type="button"
            onClick={() => setScheduleOpen(true)}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-background px-2 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11"
          >
            <CalendarClock className="h-3.5 w-3.5" />
            Schedule time
          </button>
        )}
      </div>

      {timeBlock && (
        <div className="mb-2 flex flex-wrap items-center gap-2 rounded-md border border-primary/25 bg-primary/[0.04] px-2.5 py-2 text-xs">
          <CalendarClock className="h-3.5 w-3.5 shrink-0 text-primary" />
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium text-foreground">{timeBlock.title}</span>
            <span className="block text-muted-foreground">{blockTimeLabel} · Personal block</span>
          </span>
          <Button variant="outline" size="sm" className="h-8 max-md:h-11" onClick={openInCalendar}>
            Open in Calendar
          </Button>
        </div>
      )}

      {source?.resource && (
        <div className="mb-1 flex items-center gap-2 rounded-md px-1 py-1">
          <button
            type="button"
            onClick={() => resources.openResource(source.ref)}
            className="group/link flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md text-left text-[13px] text-foreground hover:bg-accent cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11"
          >
            <span className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
              {resourceIcon(source.resource)}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium underline decoration-border underline-offset-[3px] group-hover/link:decoration-current">
                {source.resource.title}
              </span>
              <span className="block truncate text-xs text-muted-foreground">
                Source · {source.resource.moduleLabel} · {source.resource.kindLabel}
              </span>
            </span>
            <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          </button>
        </div>
      )}
      {source && !source.resource && (
        <div className="mb-1 flex items-center gap-2 rounded-md px-1 py-1.5 text-[13px]">
          <span className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
            <Lock className="h-3.5 w-3.5" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block font-medium text-foreground">Restricted source</span>
            <span className="block text-xs text-muted-foreground">
              You do not have access to the original source.
            </span>
          </span>
        </div>
      )}

      {resourceLinks.length > 0 && (
        <ul ref={resourceListRef} className="flex flex-col gap-1.5">
          {resourceLinks.map(({ link, resource, locked }, index) => {
            if (locked) {
              return (
                <LockedResourceRow
                  key={link.id}
                  title="Restricted file"
                  description="You don't have access to open this file."
                />
              );
            }
            if (!resource) return null;
            return (
              <li key={link.id} className="flex items-center gap-2 rounded-md px-1 py-1">
                <button
                  type="button"
                  onClick={() => resources.openResource(link.source)}
                  className="group/link flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md text-left text-[13px] text-foreground hover:bg-accent cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11"
                >
                  <span className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
                    {resourceIcon(resource)}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium underline decoration-border underline-offset-[3px] group-hover/link:decoration-current">
                      {resource.title}
                    </span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {resource.moduleLabel} · {resource.kindLabel}
                    </span>
                  </span>
                  <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                </button>
                {canEdit && !isGuest && link.relation !== 'origin' && (
                  <button
                    type="button"
                    onClick={() => unlinkRow(link.id, false, index)}
                    aria-label={`Unlink ${resource.title}`}
                    title="Unlink reference (keeps both the item and the resource)"
                    className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:h-11 max-md:w-11"
                  >
                    <Unlink className="h-3.5 w-3.5" />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {!source && resourceLinks.length === 0 && (
        <p className="text-[13px] text-fg-3">No linked resources.</p>
      )}

      {resourceNotice && (
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          {resourceNotice}
        </p>
      )}

      <ItemScheduleDialog
        open={scheduleOpen}
        onOpenChange={setScheduleOpen}
        item={item}
        saveTimeBlock={actions.saveTimeBlock}
      />
    </section>
  );
};
