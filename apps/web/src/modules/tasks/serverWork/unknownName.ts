import { useDirectory } from '../../../api/queries/useContacts';

/** For a person id the directory does not resolve: a guest, for one, cannot read it. */
export const NAME_UNAVAILABLE = 'Name not available';
const NAME_LOADING = 'Loading name…';

/** What to write for such an id. Only watches the directory, so a row of a long list starts no request. */
export function useUnknownName(): string {
  return useDirectory({ enabled: false }).isLoading ? NAME_LOADING : NAME_UNAVAILABLE;
}

/** A person by id and resolved name; `none` is said only when there is no id. */
export function useNameLabel() {
  const unknown = useUnknownName();
  return (id: string | null | undefined, name: string | undefined, none = 'Unassigned') =>
    name ?? (id ? unknown : none);
}
