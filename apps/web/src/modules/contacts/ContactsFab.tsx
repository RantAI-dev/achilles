import React from 'react';

/** Contacts' primary action on a phone: Mail's Compose button, floating over the list above the tab bar. */
export const FAB_CLASS =
  'md:hidden absolute right-4 bottom-[calc(var(--phone-tab-clear,18px)-2px)] z-30 h-11 inline-flex items-center gap-2 rounded-full bg-primary pl-4 pr-5 text-[15px] font-medium text-primary-foreground shadow-(--fab-shadow) transition-transform duration-150 ease-[cubic-bezier(0.2,0.8,0.2,1)] active:scale-[0.96] motion-reduce:transition-none cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring';

export const ContactsFab = React.forwardRef<
  HTMLButtonElement,
  { icon: React.ReactNode; label: string } & Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'children'>
>(({ icon, label, className, ...props }, ref) => (
  <button ref={ref} type="button" {...props} className={className ? `${FAB_CLASS} ${className}` : FAB_CLASS}>
    {icon}
    {label}
  </button>
));
ContactsFab.displayName = 'ContactsFab';
