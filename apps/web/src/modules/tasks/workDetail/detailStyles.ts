/**
 * Work details in two columns: what the work is about on the left, its properties on the right. In a narrow
 * panel the same blocks stack in source order: about, properties, then the rest.
 */
export const detailGridClass =
  'grid grid-cols-[minmax(0,1fr)] @2xl/detail:grid-cols-[minmax(0,1fr)_34%] @2xl/detail:grid-rows-[auto_minmax(0,1fr)] @2xl/detail:gap-x-6';

export const detailAboutClass = 'min-w-0 @2xl/detail:col-start-1 @2xl/detail:row-start-1';

export const detailRestClass = 'min-w-0 @2xl/detail:col-start-1 @2xl/detail:row-start-2';

export const detailSideClass =
  'min-w-0 @2xl/detail:col-start-2 @2xl/detail:row-span-2 @2xl/detail:row-start-1 @2xl/detail:mt-7 @2xl/detail:border-l @2xl/detail:border-border @2xl/detail:pl-6 @2xl/detail:[&>section]:mt-0 @2xl/detail:[&>section+section]:mt-5 @2xl/detail:[&>section+section]:border-t @2xl/detail:[&>section+section]:border-border @2xl/detail:[&>section+section]:pt-5';

export const propListClass =
  'grid grid-cols-[112px_minmax(0,1fr)] gap-x-3 gap-y-0.5 @2xl/detail:grid-cols-[84px_minmax(0,1fr)] @2xl/detail:gap-x-2 [&>dd>span]:px-1.5';

/** A property value that looks like text until it is pointed at or focused. */
export const propInputClass =
  'h-8 w-full min-w-0 text-ellipsis rounded-md border border-transparent bg-transparent px-1.5 text-[13px] text-foreground placeholder:text-fg-3 transition-colors duration-150 hover:border-border focus-visible:border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:border-transparent max-md:h-11 max-md:text-base';
