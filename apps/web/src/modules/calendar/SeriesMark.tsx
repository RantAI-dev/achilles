import React from 'react';
import { Repeat } from 'lucide-react';
import { isSeriesOccurrence } from './recurrenceScope';

/** A small repeat mark on a view item that belongs to a series (a series occurrence or a moved one). */
export const SeriesMark: React.FC<{ row: { rrule: string | null; seriesId: string | null }; className?: string }> = ({
  row,
  className = 'h-2.5 w-2.5 shrink-0 inline-block mr-1 align-[-1px]',
}) => (isSeriesOccurrence(row) ? <Repeat aria-label="Repeats" className={className} /> : null);
