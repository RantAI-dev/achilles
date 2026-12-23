import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import { invalidateAssetReads, invalidateStorageReads, useWorkspaceQueryClient } from '../../../api/queries/workspaceKeys';
import { useFeatureTransport, useRuntime, useSessionEpoch } from '../../../api/RuntimeProvider';
import { OfficeImportRun, type ImportRunDeps } from './officeImportRun';

/**
 * The import run of the dialog's current opening, on this session's doors. Each opening gets its own
 * run: a start still on its way from an earlier one goes on undisturbed.
 */
export function useOfficeImportRun(open: boolean) {
  const workspace = useFeatureTransport('workspace');
  const imports = useFeatureTransport('office.import');
  const external = useRuntime().router.external('workspace');
  const queryClient = useWorkspaceQueryClient();
  const epoch = useSessionEpoch();

  const deps: ImportRunDeps = {
    workspace,
    imports,
    external,
    onFinished: () => {
      void invalidateAssetReads(queryClient, epoch);
      void invalidateStorageReads(queryClient, epoch);
    },
    onStartLost: () => toast.error('The import did not start', { description: 'Choose the file again.' }),
  };
  // Runs keep one object; each render hands it the current doors.
  const depsRef = useRef(deps);
  Object.assign(depsRef.current, deps);
  const [run, setRun] = useState(() => new OfficeImportRun(depsRef.current));
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setRun(new OfficeImportRun(depsRef.current));
  }
  const state = useSyncExternalStore(run.subscribe, run.getSnapshot);
  useEffect(
    () => () => {
      run.close();
    },
    [run]
  );
  return { run, state };
}
