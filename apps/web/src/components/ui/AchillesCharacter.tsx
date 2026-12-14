import React, { useId } from 'react';
import { cn } from '../../lib/cn';

export type AchillesMood = 'idle' | 'think' | 'loading' | 'happy' | 'sleep' | 'sad';

interface AchillesCharacterProps {
  mood: AchillesMood;
  className?: string;
}

const RING = { x: 10, y: 26, width: 80, height: 48, rx: 24 } as const;

/**
 * The Achilles character: the logo's face with a mood. Decorative, so it is hidden from screen readers;
 * the text beside it says what happened. Motion lives in achilles-character.css and stops under
 * `prefers-reduced-motion`, where each mood keeps its still pose.
 */
export const AchillesCharacter: React.FC<AchillesCharacterProps> = ({ mood, className }) => {
  const lids = useId();
  return (
    <svg
      viewBox={mood === 'sleep' ? '5 4 108 82' : '5 14 90 72'}
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden
      data-mood={mood}
      className={cn('achilles-character h-auto shrink-0 overflow-visible', className)}
    >
      <g className="ac-body">
        <g transform="rotate(-10 50 50)">
          <rect className="ac-ring" {...RING} pathLength={100} />
          {mood === 'loading' && <rect className="ac-runner" {...RING} pathLength={100} />}
          <g className="ac-eyes">
            {mood === 'happy' && <path className="ac-line" d="M33.5 53Q39.5 44.5 45.5 53M54.5 53Q60.5 44.5 66.5 53" />}
            {mood === 'sleep' && <path className="ac-line" d="M33 51H45M55 51H67" />}
            {mood === 'sad' && (
              <>
                {/* Lids that drop toward the outside turn the same two dots into a worried look. */}
                <clipPath id={lids}>
                  <path d="M30 53L47 43V62H30ZM53 43L70 53V62H53Z" />
                </clipPath>
                <g clipPath={`url(#${lids})`}>
                  <circle className="ac-dot" cx="39" cy="51" r="7" />
                  <circle className="ac-dot" cx="61" cy="51" r="7" />
                </g>
              </>
            )}
            {(mood === 'idle' || mood === 'think' || mood === 'loading') && (
              <>
                <circle className="ac-dot ac-eye" cx="39" cy="50" r="7" />
                <circle className="ac-dot ac-eye" cx="61" cy="50" r="7" />
              </>
            )}
          </g>
        </g>
      </g>
      {mood === 'sleep' && (
        <>
          <text className="ac-z" x="92" y="30">z</text>
          <text className="ac-z" x="99" y="22">z</text>
        </>
      )}
    </svg>
  );
};
