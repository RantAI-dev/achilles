import { useState } from 'react';
import { SORT_DEFAULT_DIR, type DriveSortDir, type DriveSortKey } from './driveTypes';

/**
 * The Drive list sort: Modified newest first to start, a key flips direction when picked again,
 * and inside a Space a sort by Space falls back to Modified (every row shares the Space).
 */
export function useDriveSort(inSpace: boolean) {
  const [sortKey, setSortKey] = useState<DriveSortKey>('updatedAt');
  const [sortDir, setSortDir] = useState<DriveSortDir>('desc');
  const sort =
    inSpace && sortKey === 'space'
      ? { key: 'updatedAt' as const, dir: SORT_DEFAULT_DIR.updatedAt }
      : { key: sortKey, dir: sortDir };
  const sortParam = sort.dir === 'desc' ? `-${sort.key}` : sort.key;

  const handleSortKeyChange = (key: DriveSortKey) => {
    setSortKey(key);
    setSortDir(SORT_DEFAULT_DIR[key]);
  };

  const handleHeaderSort = (key: DriveSortKey) => {
    if (key === sort.key) {
      setSortKey(key);
      setSortDir(sort.dir === 'asc' ? 'desc' : 'asc');
    } else {
      handleSortKeyChange(key);
    }
  };

  return { sort, sortParam, handleSortKeyChange, handleHeaderSort };
}
