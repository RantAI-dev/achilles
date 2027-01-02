import React, { createContext, useContext } from 'react';
import { Popover } from '@base-ui/react/popover';

/** Set by a surface that is not a popover (the phone sheet): its close is a plain button running onClose. */
export const SurfaceCloseContext = createContext<(() => void) | null>(null);

/** The event details' close button: Popover.Close in a popover, a plain button in the phone sheet. */
// A Tooltip around it passes its own props (onClick among them) through render, so they are merged, not replaced.
export const SurfaceClose: React.FC<React.ButtonHTMLAttributes<HTMLButtonElement> & { 'aria-label': string }> = ({
  children,
  onClick,
  ...props
}) => {
  const close = useContext(SurfaceCloseContext);
  if (close)
    return (
      <button
        type="button"
        {...props}
        onClick={(e) => {
          onClick?.(e);
          if (!e.defaultPrevented) close();
        }}
      >
        {children}
      </button>
    );
  return (
    <Popover.Close onClick={onClick} {...props}>
      {children}
    </Popover.Close>
  );
};
