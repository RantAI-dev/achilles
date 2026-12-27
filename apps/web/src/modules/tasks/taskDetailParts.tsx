import React, { useEffect, useLayoutEffect, useRef } from 'react';
import { UserAvatar } from '../../components/ui/UserAvatar';
import { cn } from '../../lib/cn';
import type { UserProfile } from '../../types/achilles';
import { UnassignedChip } from './UnassignedMark';

const fit = (el: HTMLTextAreaElement | null) => {
  if (!el) return;
  el.style.height = '0px';
  el.style.height = `${el.scrollHeight}px`;
};

/** A textarea that grows with its text, so the title and description never scroll inside themselves. */
export const GrowingText: React.FC<React.TextareaHTMLAttributes<HTMLTextAreaElement>> = ({ className, value, ...rest }) => {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => fit(ref.current), [value]);
  // A new width (turning the phone, resizing the panel) wraps the text anew.
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fit(el);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return (
    <textarea
      ref={ref}
      rows={1}
      value={value}
      className={cn(
        '-mx-2 block w-[calc(100%+1rem)] resize-none overflow-hidden rounded-md bg-transparent px-2 py-1 outline-none transition-colors duration-150 placeholder:text-fg-3 hover:bg-hover focus:bg-hover',
        className
      )}
      {...rest}
    />
  );
};

/** One row of the property list: a muted label on the left, the value (usually a borderless picker) on the right. */
export const Prop: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <>
    <dt className="flex h-8 items-center text-[13px] max-md:h-10 text-fg-3">{label}</dt>
    <dd className="flex min-h-8 min-w-0 items-center max-md:min-h-10 max-md:[&>button]:h-10">{children}</dd>
  </>
);

/** A titled block of the details, without a box. */
export const Section: React.FC<{ title: string; aside?: React.ReactNode; children: React.ReactNode }> = ({ title, aside, children }) => (
  <section className="mt-7">
    <div className="mb-2 flex h-6 items-center justify-between">
      <h3 className="text-[13px] font-semibold text-foreground">{title}</h3>
      {aside && <span className="text-xs tabular-nums text-fg-3">{aside}</span>}
    </div>
    {children}
  </section>
);

export const Person: React.FC<{ id: string | null | undefined; getUser: (id: string) => UserProfile }> = ({ id, getUser }) => {
  if (!id || id === '__unassigned__') return <UnassignedChip />;
  const user = getUser(id);
  return (
    <span className="flex min-w-0 items-center gap-2">
      <UserAvatar user={user} size="xs" />
      <span className="truncate">{user.name}</span>
    </span>
  );
};
