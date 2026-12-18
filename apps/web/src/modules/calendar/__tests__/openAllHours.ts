import { useWorkHoursStore } from '../workHoursPrefs';

/** Tests written against the full 24-hour grid open both off-hour folds first. */
export function openAllHours(): void {
  useWorkHoursStore.setState({ byUser: {}, fallback: { hours: null, folded: { early: false, late: false } } });
}
