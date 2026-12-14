import React, { useLayoutEffect, useRef } from 'react';
import { cn } from '../../lib/cn';
import { AchillesMorph } from './achillesMorph';
import type { AchillesMood } from './achillesShapes';

export type { AchillesMood };

interface AchillesCharacterProps {
  mood: AchillesMood;
  className?: string;
}

/**
 * The Achilles character. The logo's face is only its resting shape: its ring and eyes bend into a
 * loader, a warning sign, a magnifier or a speech bubble, and a new character carries on from one that
 * just left. Decorative, so it is hidden from screen readers; the text beside it says what happened.
 * Under `prefers-reduced-motion` each mood shows its finished shape at once.
 */
export const AchillesCharacter: React.FC<AchillesCharacterProps> = ({ mood, className }) => {
  const frameRef = useRef<HTMLSpanElement>(null);
  const morphRef = useRef<AchillesMorph | null>(null);

  useLayoutEffect(() => {
    const morph = new AchillesMorph(frameRef.current!);
    morphRef.current = morph;
    return () => morph.leave();
  }, []);

  useLayoutEffect(() => morphRef.current?.to(mood), [mood]);

  return (
    <span ref={frameRef} aria-hidden data-mood={mood} className={cn('achilles-character block shrink-0', className)}>
      <svg viewBox="0 0 100 100" fill="none" xmlns="http://www.w3.org/2000/svg" className="block h-auto w-full overflow-visible">
        <g className="ac-body">
          <g className="ac-root">
            <path className="ac-ring" />
            <g className="ac-eyes">
              <path className="ac-eye" />
              <path className="ac-eye" />
            </g>
          </g>
        </g>
        {mood === 'sleep' && (
          <>
            <text className="ac-z" x="90" y="30">z</text>
            <text className="ac-z" x="97" y="22">z</text>
          </>
        )}
      </svg>
    </span>
  );
};
