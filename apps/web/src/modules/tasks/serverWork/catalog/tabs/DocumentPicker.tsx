import { useEffect, useState } from 'react';
import { useRecentWorkspaceAssets } from '../../../../../api/queries/useRecentWorkspaceAssets';
import { Button } from '../../../../../components/ui/button';
import { Field, inputClass } from '../ui';

export interface PickedDocument {
  id: string;
  title: string;
}

const SEARCH_DELAY_MS = 200;
/** Each space costs one request per search, so they join a handful at a time. */
const SPACE_STEP = 4;

/** Chooses one Docs document the viewer may open, by title. Radios carry the keyboard behaviour. */
export function DocumentPicker({
  selected,
  linkedIds,
  disabled,
  onSelect,
}: {
  selected: PickedDocument | null;
  linkedIds: readonly string[];
  disabled: boolean;
  onSelect: (document: PickedDocument) => void;
}) {
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setQ(text.trim()), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [text]);
  const [spaceLimit, setSpaceLimit] = useState(SPACE_STEP);
  const search = useRecentWorkspaceAssets({ q: q || undefined, kind: ['doc'] }, { spaceLimit });
  const documents = search.assets.filter(
    (asset) => !asset.trashedAt && asset.kind === 'doc' && !linkedIds.includes(asset.id),
  );
  const loading = search.isPending && documents.length === 0;

  return (
    <div className="space-y-2">
      <Field label="Search documents" htmlFor="doc-search">
        <input
          id="doc-search"
          type="search"
          value={text}
          disabled={disabled}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.preventDefault();
          }}
          className={inputClass}
        />
      </Field>
      {search.hasPartialError && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-xs text-fg-2">
            {documents.length ? 'Some documents could not be searched.' : 'Documents could not be searched.'}
          </p>
          <Button type="button" size="sm" variant="outline" onClick={search.refetch}>
            Retry search
          </Button>
        </div>
      )}
      {loading ? (
        <p role="status" className="text-xs text-fg-3">
          Searching documents…
        </p>
      ) : documents.length === 0 ? (
        !search.hasPartialError && <p role="status" className="text-xs text-fg-3">No matching documents.</p>
      ) : (
        <fieldset disabled={disabled} className="max-h-48 space-y-0.5 overflow-y-auto rounded-lg border border-border p-1">
          <legend className="sr-only">Documents</legend>
          {documents.map((asset) => (
            <label
              key={asset.id}
              className="flex min-h-9 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm text-foreground hover:bg-hover max-md:min-h-11"
            >
              <input
                type="radio"
                name="feature-document"
                checked={selected?.id === asset.id}
                onChange={() => onSelect({ id: asset.id, title: asset.title })}
                className="h-4 w-4 shrink-0 accent-primary"
              />
              <span className="min-w-0 flex-1 truncate">{asset.title}</span>
            </label>
          ))}
        </fieldset>
      )}
      {search.spaceCount > spaceLimit && (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-xs text-fg-3">
            Searched {spaceLimit} of {search.spaceCount} spaces.
          </p>
          <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => setSpaceLimit(spaceLimit + SPACE_STEP)}>
            Search more spaces
          </Button>
        </div>
      )}
      {selected && <p className="break-words text-xs text-fg-2">Selected: {selected.title}</p>}
    </div>
  );
}
