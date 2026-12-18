import { useEffect, useState } from 'react';

/** The search box reaches the server 250 ms after the reader stops typing, trimmed. */
export function useDebouncedSearch(searchQuery: string): string {
  const [debouncedQ, setDebouncedQ] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQ(searchQuery.trim()), 250);
    return () => clearTimeout(timer);
  }, [searchQuery]);
  return debouncedQ;
}
