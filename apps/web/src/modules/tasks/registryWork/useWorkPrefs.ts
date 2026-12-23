import { useSyncExternalStore } from 'react';
import { useSessionEpoch } from '../../../api/RuntimeProvider';
import { useAchilles } from '../../../store/AchillesContext';
import { sessionPrefs, subscribePrefsReset } from './prefsStore';

/** Actor- and organization-scoped UI preferences (saved query views and custom work types). */
export function useWorkPrefs() {
  const app = useAchilles();
  const epoch = useSessionEpoch();
  const scope = JSON.stringify([epoch, app.organization.id, app.currentUser.id]);
  const provider = app.resetDemoData;
  const getStore = () => sessionPrefs(provider, scope);
  const store = useSyncExternalStore(subscribePrefsReset, getStore, getStore);
  const state = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  return { state, store };
}
