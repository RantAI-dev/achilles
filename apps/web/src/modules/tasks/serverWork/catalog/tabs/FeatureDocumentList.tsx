import { useAccess } from '../../../../../api/AccessProvider';
import { useAchilles } from '../../../../../store/AchillesContext';
import type { FeatureDocument } from '../client';

/** Linked specifications by title. Without access to documents only the stored reference shows. */
export function FeatureDocumentList({ documents }: { documents: readonly FeatureDocument[] }) {
  const app = useAchilles();
  const canOpen = useAccess().canAccess('workspace');
  return (
    <ul className="divide-y divide-border">
      {documents.map((doc) => (
        <li key={doc.id} className="flex min-w-0 flex-wrap items-center gap-2 py-2">
          {canOpen && doc.title ? (
            <button
              type="button"
              onClick={() => app.openWorkspaceAsset(doc.sourceId)}
              className="min-w-0 flex-1 cursor-pointer truncate rounded-sm text-left text-[13px] text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 max-md:min-h-11"
            >
              {doc.title}
            </button>
          ) : (
            <span className="min-w-0 flex-1 truncate text-[13px] text-foreground">{doc.sourceId}</span>
          )}
          {doc.revision && <span className="text-[11px] text-fg-3">{doc.revision}</span>}
        </li>
      ))}
    </ul>
  );
}
