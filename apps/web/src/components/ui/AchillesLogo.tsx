import React from 'react';
import { cn } from '../../lib/cn';

interface AchillesLogoProps {
  className?: string;
  /** Accessible name; omit when a visible label or the parent already names it. */
  title?: string;
}

/**
 * The Achilles mark (final R1 "Rantai tipis": a tilted chain link with a face, large dot eyes). Light mode shows the
 * full-colour file; dark mode shows the official monochrome white version (DESIGN.md: monochrome logo
 * in a dark sidebar). Colours come from --logo-* in index.css. Proportions are the file's own 90:64.
 */
export const AchillesLogo: React.FC<AchillesLogoProps> = ({ className, title }) => (
  <svg
    viewBox="0 0 90 64"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    role={title ? 'img' : undefined}
    aria-label={title}
    aria-hidden={title ? undefined : true}
    className={cn('aspect-[90/64] h-auto shrink-0', className)}
  >
    <g transform="translate(-5 -18) rotate(-10 50 50)">
      <path d="M34 26H66A24 24 0 0 1 66 74H34A24 24 0 0 1 34 26Z" fill="var(--logo-face)" />
      <path
        d="M34 21H66A29 29 0 0 1 66 79H34A29 29 0 0 1 34 21ZM34 31H66A19 19 0 0 1 66 69H34A19 19 0 0 1 34 31Z"
        fill="var(--logo-ring)"
        fillRule="evenodd"
      />
      <circle cx="39" cy="50" r="7" fill="var(--logo-eye)" />
      <circle cx="61" cy="50" r="7" fill="var(--logo-eye)" />
    </g>
  </svg>
);
