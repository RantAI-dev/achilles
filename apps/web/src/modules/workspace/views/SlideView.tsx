import React, { useState } from 'react';
import NumberFlow from '@number-flow/react';
import { Play, RefreshCw, Sparkles, X } from 'lucide-react';
import { useAchilles } from '../../../store/AchillesContext';
import type { WorkspaceAsset } from '../../../types/achilles';
import { Button } from '../../../components/ui/button';
import { Tooltip } from '../../../components/ui/tooltip';

export const SlideView: React.FC<{ asset: WorkspaceAsset }> = ({ asset }) => {
  const { baseRecords, showToast } = useAchilles();
  const [activeSlide, setActiveSlide] = useState(0);
  const [presenterMode, setPresenterMode] = useState(false);
  const [notes, setNotes] = useState<string[]>([
    'Highlight our top Q4 goals: ship the unified team workspace, simplify customer onboarding, and keep cross-team handoffs clear.',
    'Point out that this KPI bar chart is live-linked to the Product Roadmap Base and Q4 Marketing Budget sheet.',
    'Walk the team through our phased rollout milestones from kickoff to customer launch.',
  ]);

  const roadmap = baseRecords.filter((r) => r.tableId === 'asset-base-1');
  const stageCounts = {
    Done: roadmap.filter((r) => r.stage === 'Done').length,
    Review: roadmap.filter((r) => r.stage === 'Review').length,
    'In Progress': roadmap.filter((r) => r.stage === 'In Progress').length,
    Backlog: roadmap.filter((r) => r.stage === 'Backlog').length,
  };

  const slides = [
    {
      title: asset.title,
      subtitle: 'Q4 Priorities, Milestones & Cross-Team Goals · Acme Workspace',
      tag: 'SLIDE 01 · OVERVIEW',
    },
    {
      title: 'Live Delivery & Budget KPIs',
      subtitle: 'Real-time linked widgets from Product Roadmap Base & Q4 Marketing Budget',
      tag: 'SLIDE 02 · LIVE DATA EMBED',
    },
    {
      title: 'Q4 Launch Rollout Plan',
      subtitle: 'Phased milestones across Product, Design, Marketing, and Operations',
      tag: 'SLIDE 03 · TIMELINE',
    },
  ];

  const renderSlideCanvas = (idx: number, large = false) => (
    <div
      className={`aspect-video w-full rounded-lg border border-border bg-card overflow-hidden flex flex-col justify-between ${
        large ? 'p-10 shadow-xl' : 'p-6 sm:p-8'
      }`}
    >
      <div className="flex items-center justify-between">
        <span className="rounded-md border border-primary/25 bg-primary/10 px-2.5 py-1 text-xs font-mono font-semibold text-primary">
          {slides[idx].tag}
        </span>
        <span className="text-xs font-semibold text-muted-foreground tabular-nums">
          Acme Workspace · Q4
        </span>
      </div>

      {idx === 0 && (
        <div className="my-auto space-y-4">
          <h2 className="text-2xl sm:text-3xl font-bold tracking-[-0.02em] text-foreground">
            {slides[0].title}
          </h2>
          <p className="text-sm text-muted-foreground max-w-xl">{slides[0].subtitle}</p>
          <div className="grid grid-cols-3 gap-3 pt-2 max-w-xl">
            <div className="rounded-lg border border-border bg-muted/35 p-3.5">
              <p className="text-xl font-bold text-primary font-mono tabular-nums">
                <NumberFlow value={94} />%
              </p>
              <p className="text-xs text-muted-foreground mt-0.5">Customer CSAT Target</p>
            </div>
            <div className="rounded-lg border border-border bg-muted/35 p-3.5">
              <p className="text-xl font-bold text-primary font-mono tabular-nums">
                <NumberFlow value={4} /> Teams
              </p>
              <p className="text-xs text-muted-foreground mt-0.5">Aligned on Q4 Goals</p>
            </div>
            <div className="rounded-lg border border-border bg-muted/35 p-3.5">
              <p className="text-xl font-bold text-primary font-mono tabular-nums">
                <NumberFlow value={roadmap.length} /> Items
              </p>
              <p className="text-xs text-muted-foreground mt-0.5">Active Roadmap Track</p>
            </div>
          </div>
        </div>
      )}

      {idx === 1 && (
        <div className="my-auto space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-xl sm:text-2xl font-bold tracking-[-0.02em] text-foreground">
                {slides[1].title}
              </h2>
              <p className="text-xs text-muted-foreground">{slides[1].subtitle}</p>
            </div>
            <span className="rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-300 tabular-nums shrink-0">
              Live Synced: Base (<NumberFlow value={roadmap.length} /> items)
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="rounded-lg border border-border bg-muted/35 p-4 space-y-2.5">
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Roadmap Stage Distribution (Base)
              </p>
              {Object.entries(stageCounts).map(([stage, count]) => (
                <div key={stage} className="space-y-1">
                  <div className="flex justify-between text-xs">
                    <span className="font-medium text-foreground">{stage}</span>
                    <span className="font-mono text-muted-foreground tabular-nums">
                      <NumberFlow value={count} />
                    </span>
                  </div>
                  <div className="h-2 rounded-full bg-muted overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-[width] duration-300 ease-[cubic-bezier(0.23,1,0.32,1)] ${
                        stage === 'Done'
                          ? 'bg-emerald-500'
                          : stage === 'Review'
                            ? 'bg-amber-500'
                            : stage === 'In Progress'
                              ? 'bg-primary'
                              : 'bg-muted-foreground/50'
                      }`}
                      style={{ width: `${Math.max(12, (count / Math.max(roadmap.length, 1)) * 100)}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>

            <div className="rounded-lg border border-border bg-muted/35 p-4 flex flex-col justify-between">
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                Q4 Marketing Budget Snapshot
              </p>
              <div className="space-y-2 my-2">
                <div className="flex justify-between text-xs">
                  <span className="text-muted-foreground">Planned Budget</span>
                  <span className="font-mono font-semibold text-foreground/85 tabular-nums">$19,000</span>
                </div>
                <div className="flex justify-between text-xs">
                  <span className="text-muted-foreground">Actual Spent</span>
                  <span className="font-mono font-semibold text-primary tabular-nums">$13,950</span>
                </div>
                <div className="pt-2 border-t border-border flex justify-between text-sm font-bold">
                  <span className="text-foreground">Remaining Buffer</span>
                  <span className="font-mono text-emerald-600 dark:text-emerald-400 tabular-nums">
                    $5,050 (26.6%)
                  </span>
                </div>
              </div>
              <p className="text-xs text-muted-foreground">Source: Q4 Marketing Budget Sheet</p>
            </div>
          </div>
        </div>
      )}

      {idx === 2 && (
        <div className="my-auto space-y-4">
          <h2 className="text-xl sm:text-2xl font-bold tracking-[-0.02em] text-foreground">
            {slides[2].title}
          </h2>
          <div className="grid grid-cols-4 gap-2.5">
            {[
              { w: 'Phase 1', name: 'Discovery', desc: 'Customer interviews & specs' },
              { w: 'Phase 2', name: 'Design & Build', desc: 'Mobile nav & Base templates' },
              { w: 'Phase 3', name: 'Beta Rollout', desc: 'Internal team dogfooding' },
              { w: 'Phase 4', name: 'Public Launch', desc: 'Marketing & customer webinar' },
            ].map((wave, i) => (
              <div
                key={wave.w}
                className={`rounded-lg border p-3.5 ${
                  i === 1
                    ? 'border-primary/45 bg-primary/[0.06]'
                    : 'border-border bg-muted/35'
                }`}
              >
                <span className="text-xs font-mono font-bold text-primary tabular-nums">{wave.w}</span>
                <p className="text-sm font-semibold text-foreground mt-0.5">{wave.name}</p>
                <p className="text-xs text-muted-foreground mt-1 leading-snug">{wave.desc}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="flex items-center justify-between text-xs text-muted-foreground border-t border-border pt-2.5">
        <span>Slides Deck · .pptx / PDF Export Ready</span>
        <span className="font-mono tabular-nums">
          {idx + 1} / {slides.length}
        </span>
      </div>
    </div>
  );

  return (
    <div className="flex-1 flex flex-col bg-muted/25 overflow-hidden">
      {/* Toolbar */}
      <div className="px-6 py-2.5 border-b border-border bg-card flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <Button
            variant="outline"
            size="sm"
            onClick={() => showToast('Live KPI data refreshed', 'Pulled latest metrics from Product Roadmap Base & Sheets.', 'success')}
          >
            <RefreshCw className="h-3.5 w-3.5 text-emerald-500" />
            Refresh Live Data
          </Button>
          <span className="hidden sm:inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/50 px-2.5 py-1 text-xs font-medium text-muted-foreground">
            <Sparkles className="h-3.5 w-3.5 text-primary" />
            Doc-to-Slides Ready
          </span>
        </div>
        <Button variant="default" size="sm" onClick={() => setPresenterMode(true)}>
          <Play className="h-3.5 w-3.5" />
          Presenter Mode
        </Button>
      </div>

      {/* Main Split: Thumbnails + Canvas + Speaker Notes */}
      <div className="flex-1 flex flex-col md:flex-row overflow-hidden">
        <div className="md:w-56 shrink-0 border-b md:border-b-0 md:border-r border-border bg-card p-3 md:pb-24 flex md:flex-col gap-2 overflow-x-auto md:overflow-y-auto">
          {slides.map((s, idx) => (
            <button
              key={s.tag}
              type="button"
              onClick={() => setActiveSlide(idx)}
              className={`min-w-[150px] md:min-w-0 text-left rounded-md border p-3 transition-[transform,background-color,border-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.98] cursor-pointer ${
                activeSlide === idx
                  ? 'border-primary/45 bg-primary/[0.08]'
                  : 'border-border bg-background/50 hover:bg-accent/50'
              }`}
            >
              <span className="text-xs font-mono font-semibold text-muted-foreground tabular-nums">
                0{idx + 1}
              </span>
              <p className="text-sm font-semibold text-foreground line-clamp-2 mt-0.5">{s.title}</p>
            </button>
          ))}
        </div>

        <div className="flex-1 flex flex-col overflow-y-auto p-6 pb-24">
          <div className="max-w-4xl w-full mx-auto space-y-4">
            {renderSlideCanvas(activeSlide)}

            {/* Speaker Notes */}
            <div className="rounded-lg border border-border bg-card p-4">
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-1.5 tabular-nums">
                Speaker Notes (Slide 0{activeSlide + 1})
              </p>
              <textarea
                value={notes[activeSlide]}
                onChange={(e) => {
                  const next = [...notes];
                  next[activeSlide] = e.target.value;
                  setNotes(next);
                }}
                rows={2}
                className="w-full bg-transparent text-sm text-foreground/90 focus:outline-none resize-none"
              />
            </div>
          </div>
        </div>
      </div>

      {/* Fullscreen Presenter Mode Overlay */}
      {presenterMode && (
        <div className="fixed inset-0 z-50 bg-zinc-950/95 flex flex-col items-center justify-center p-6">
          <div className="w-full max-w-5xl space-y-4">
            <div className="flex items-center justify-between text-zinc-100">
              <span className="text-xs font-mono text-zinc-400 tabular-nums">
                PRESENTER MODE · SLIDE {activeSlide + 1} OF {slides.length}
              </span>
              <div className="flex items-center gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setActiveSlide((s) => Math.max(0, s - 1))}
                  className="bg-zinc-800 text-zinc-100 hover:bg-zinc-700 border border-white/10"
                >
                  ← Prev
                </Button>
                <Button
                  variant="default"
                  size="sm"
                  onClick={() => setActiveSlide((s) => Math.min(slides.length - 1, s + 1))}
                >
                  Next →
                </Button>
                <Tooltip content="Exit presenter mode">
                  <Button
                    variant="secondary"
                    size="iconSm"
                    onClick={() => setPresenterMode(false)}
                    aria-label="Exit presenter mode"
                    className="bg-zinc-800 text-zinc-100 hover:bg-destructive hover:text-destructive-foreground border border-white/10"
                  >
                    <X className="h-4 w-4" />
                  </Button>
                </Tooltip>
              </div>
            </div>
            {renderSlideCanvas(activeSlide, true)}
            <div className="rounded-lg bg-zinc-900 border border-white/10 p-3.5 text-sm text-zinc-300">
              <span className="font-semibold text-primary mr-2">Speaker Note:</span>
              {notes[activeSlide]}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
