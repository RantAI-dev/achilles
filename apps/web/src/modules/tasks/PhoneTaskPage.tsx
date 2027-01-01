import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft } from 'lucide-react';
import { cn } from '../../lib/cn';
import { useReserveCallWindowBottom } from '../calls/state/callWindowInset';
import { useComposerHeight } from '../chat/useComposerHeight';
import { isEditableElement } from './workDetail/editableFocus';

const SLIDE_OUT_MS = 220;

/**
 * A task as a full page over the list, with the comment box docked at the bottom. The box publishes
 * its height, so the content, toasts and the call window all stay clear of it as it grows.
 *
 * Not `aria-modal`: the module behind is inert (see usePhoneTaskPage), while toasts and a call stay
 * reachable. Below z-30: the expanded call, the DLP watermark and the pickers sit over the page.
 */
export const PhoneTaskPage: React.FC<{
  label: string;
  /** Where ‹ returns to, such as "Today". */
  back: string;
  /** Shown beside the back button in the single header bar, such as project / key. */
  headerAside?: React.ReactNode;
  onClose: () => void;
  footer: React.ReactNode;
  children: React.ReactNode;
}> = ({ label, back, headerAside, onClose, footer, children }) => {
  const page = useRef<HTMLElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const dock = useComposerHeight<HTMLDivElement>();
  useReserveCallWindowBottom(dock, true);

  const [leaving, setLeaving] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  // The page slides out before it unmounts; with reduced motion it just goes.
  const goBack = () => {
    if (timer.current !== undefined) return;
    setLeaving(true);
    timer.current = window.setTimeout(onClose, window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : SLIDE_OUT_MS);
  };
  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
      timer.current = undefined;
    },
    []
  );

  useEffect(() => backButton.current?.focus({ preventScroll: true }), []);

  const latestGoBack = useRef(goBack);
  useEffect(() => {
    latestGoBack.current = goBack;
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
      if (isEditableElement(document.activeElement)) return;
      // An open picker or a dialog over the page takes the key first.
      if (document.querySelector('[aria-haspopup][aria-expanded="true"]')) return;
      if ([...document.querySelectorAll('[role="dialog"]')].some((d) => d !== page.current)) return;
      latestGoBack.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return createPortal(
    <section
      ref={page}
      data-composer-scope=""
      role="dialog"
      aria-label={label}
      className={cn(
        'fixed inset-0 z-20 flex flex-col bg-background motion-reduce:animate-none motion-reduce:transition-none',
        leaving
          ? 'pointer-events-none translate-x-full transition-transform duration-200 ease-[cubic-bezier(0.32,0.72,0,1)]'
          : 'animate-[phone-page-in_320ms_cubic-bezier(0.32,0.72,0,1)]'
      )}
    >
      <div className={cn('box-content flex h-14 shrink-0 items-center gap-2 px-2 pt-[env(safe-area-inset-top)]', headerAside && 'border-b border-border pr-4')}>
        <button
          ref={backButton}
          type="button"
          onClick={goBack}
          aria-label={`Back to ${back}`}
          className="flex h-10 shrink-0 items-center gap-0.5 whitespace-nowrap rounded-full pl-1 pr-3 text-[15px] font-medium text-fg-2 transition-[transform,color] duration-150 active:scale-[0.96] active:text-foreground motion-reduce:transition-none cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronLeft aria-hidden="true" className="h-6 w-6" />
          {back}
        </button>
        {headerAside}
      </div>
      {children}
      <div ref={dock} className="pointer-events-none absolute inset-x-0 bottom-0 *:pointer-events-auto">
        {footer}
      </div>
    </section>,
    document.body
  );
};
