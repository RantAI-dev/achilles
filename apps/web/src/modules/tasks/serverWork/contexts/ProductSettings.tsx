import React, { useEffect, useMemo, useState } from 'react';
import { Archive, RotateCcw, Save } from 'lucide-react';
import { Button } from '../../../../components/ui/button';
import { isApiError, formatUserFacingError } from '../../../../api/errors';
import type { ProductChanges, WorkProduct } from '../../../../api/clients/work/contexts';
import { useWorkApi } from './data';
import {
  activeUsersOf,
  canManageProductCandidate,
  findUser,
  useDirectoryIdentity,
} from './identity';
import {
  Badge,
  Field,
  InlineAlert,
  StatusNote,
  checkboxClass,
  inputClass,
  selectClass,
  textareaClass,
} from './shared';

interface ProductDraft {
  name: string;
  vision: string;
  audience: string;
  visibility: string;
  ownerId: string;
  memberIds: string[];
}

function draftFrom(product: WorkProduct): ProductDraft {
  return {
    name: product.name,
    vision: product.vision,
    audience: product.audience,
    visibility: product.visibility,
    ownerId: product.ownerId,
    memberIds: [...product.memberIds],
  };
}

function sameIds(a: readonly string[], b: readonly string[]) {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((id) => set.has(id));
}

export const ProductSettings: React.FC<{ product: WorkProduct }> = ({ product }) => {
  const { client, queryClient } = useWorkApi();
  const { currentUser, users } = useDirectoryIdentity();
  const activeUsers = useMemo(() => activeUsersOf(users), [users]);
  const visibleIds = useMemo(() => new Set(activeUsers.map((user) => user.id)), [activeUsers]);
  const [current, setCurrent] = useState(product);
  const [draft, setDraft] = useState<ProductDraft>(() => draftFrom(product));
  const [extraMembers, setExtraMembers] = useState<string[]>(() =>
    product.memberIds.filter((id) => !visibleIds.has(id)),
  );
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  // A newer read replaces the form only while nothing is edited; an edit keeps its version, so
  // the save is refused and reviewed instead of overwriting.
  const untouched = JSON.stringify(draft) === JSON.stringify(draftFrom(current));
  useEffect(() => {
    if (product.id === current.id && (product.version <= current.version || !untouched)) return;
    setCurrent(product);
    setDraft(draftFrom(product));
    setExtraMembers(product.memberIds.filter((id) => !visibleIds.has(id)));
    setError(null);
  }, [product.id, product.version, untouched]);

  useEffect(() => {
    setExtraMembers(current.memberIds.filter((id) => !visibleIds.has(id)));
  }, [visibleIds]);

  const canManage = canManageProductCandidate(currentUser, current);
  const archived = current.isArchived;
  const disabled = !canManage || archived || pending;
  const owner = findUser(users, draft.ownerId);
  const ownerOptions = activeUsers.some((user) => user.id === draft.ownerId)
    ? activeUsers
    : [currentUser, ...activeUsers];

  const toggleMember = (userId: string) =>
    setDraft((prev) => ({
      ...prev,
      memberIds: prev.memberIds.includes(userId)
        ? prev.memberIds.filter((id) => id !== userId)
        : [...prev.memberIds, userId],
    }));

  const refreshLatest = async () => {
    const latest = await client.getProduct(current.id);
    const preserved = latest.memberIds.filter((id) => !visibleIds.has(id));
    const mergedExtra = Array.from(new Set([...extraMembers, ...preserved]));
    setCurrent(latest);
    setExtraMembers(mergedExtra);
    setDraft((prev) => ({
      ...prev,
      ownerId: latest.ownerId === current.ownerId ? prev.ownerId : latest.ownerId,
      visibility: latest.visibility === current.visibility ? prev.visibility : latest.visibility,
      memberIds: Array.from(
        new Set([
          ...prev.memberIds.filter((id) => visibleIds.has(id)),
          ...latest.memberIds.filter((id) => visibleIds.has(id)),
          ...mergedExtra,
        ]),
      ),
    }));
  };

  const buildChanges = (): { changes: ProductChanges; error?: string } => {
    const changes: ProductChanges = {};
    const name = draft.name.trim();
    if (!name) return { changes, error: 'Enter a product name.' };
    if (name.length > 120) return { changes, error: 'Keep the product name under 120 characters.' };
    if (!owner || owner.orgRole === 'guest') return { changes, error: 'Choose an active product owner.' };
    if (!['company', 'private'].includes(draft.visibility)) {
      return { changes, error: 'Choose a visibility.' };
    }
    if (name !== current.name) changes.name = name;
    if (draft.vision.trim() !== current.vision) changes.vision = draft.vision.trim();
    if (draft.audience.trim() !== current.audience) changes.audience = draft.audience.trim();
    if (draft.visibility !== current.visibility) changes.visibility = draft.visibility;
    if (draft.ownerId !== current.ownerId) changes.ownerId = draft.ownerId;
    const memberIds = Array.from(new Set([...draft.memberIds, ...extraMembers]));
    if (!sameIds(memberIds, current.memberIds)) changes.memberIds = memberIds;
    return { changes };
  };

  const commit = async (changes: ProductChanges) => {
    setPending(true);
    setError(null);
    setStatus(null);
    try {
      const updated = await client.patchProduct(current.id, {
        expectedVersion: current.version,
        changes,
      });
      await queryClient.invalidateQueries({ queryKey: ['work'] });
      setCurrent(updated);
      setDraft(draftFrom(updated));
      setExtraMembers(updated.memberIds.filter((id) => !visibleIds.has(id)));
      setStatus(updated.isArchived ? 'Product archived.' : 'Product saved.');
    } catch (err) {
      if (isApiError(err, 'conflict')) {
        try {
          await refreshLatest();
          await queryClient.invalidateQueries({ queryKey: ['work'] });
          setError('This product changed. The latest version is loaded; review your draft and save again.');
        } catch (refreshErr) {
          await queryClient.invalidateQueries({ queryKey: ['work'] });
          setError(formatUserFacingError(refreshErr, 'This product changed and the latest version could not be loaded. Retry.'));
        }
      } else {
        setError(formatUserFacingError(err, 'The product could not be saved. Try again.'));
      }
    } finally {
      setPending(false);
    }
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canManage || archived) {
      setError('You cannot edit this product.');
      return;
    }
    const result = buildChanges();
    if (result.error) {
      setError(result.error);
      return;
    }
    if (Object.keys(result.changes).length === 0) {
      setStatus('No changes to save.');
      return;
    }
    await commit(result.changes);
  };

  const toggleArchive = async () => {
    if (!canManage || pending) return;
    await commit({ isArchived: !archived });
  };

  return (
    <div className="w-full max-w-3xl space-y-4 px-4 py-4 md:px-6">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold tracking-[-0.02em] text-foreground">Product settings</h2>
          <p className="mt-0.5 text-xs text-fg-3">{current.name}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {archived && <Badge tone="orange">Archived</Badge>}
          {canManage && (
            <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => void toggleArchive()}>
              {archived ? (
                <>
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  Restore product
                </>
              ) : (
                <>
                  <Archive className="h-3.5 w-3.5" aria-hidden="true" />
                  Archive product
                </>
              )}
            </Button>
          )}
        </div>
      </div>

      {!canManage && (
        <p role="status" className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-fg-2">
          Read only · Only the product owner or an organization admin can change this product.
        </p>
      )}
      {archived && (
        <p role="status" className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-fg-2">
          Archived products are read only. Restore the product before editing its identity or membership.
        </p>
      )}
      <InlineAlert>{error}</InlineAlert>
      {status && <StatusNote>{status}</StatusNote>}

      <form onSubmit={save} noValidate className="space-y-4 rounded-lg border border-border bg-card p-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Product name" htmlFor="settings-product-name" className="sm:col-span-2">
            <input
              id="settings-product-name"
              type="text"
              value={draft.name}
              disabled={disabled}
              maxLength={120}
              onChange={(event) => setDraft((prev) => ({ ...prev, name: event.target.value }))}
              className={inputClass}
            />
          </Field>
          <Field label="Product owner" htmlFor="settings-product-owner">
            <select
              id="settings-product-owner"
              value={draft.ownerId}
              disabled={disabled}
              onChange={(event) => setDraft((prev) => ({ ...prev, ownerId: event.target.value }))}
              className={selectClass}
            >
              {ownerOptions.map((user) => (
                <option key={user.id} value={user.id}>
                  {user.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Visibility" htmlFor="settings-product-visibility">
            <select
              id="settings-product-visibility"
              value={draft.visibility}
              disabled={disabled}
              onChange={(event) => setDraft((prev) => ({ ...prev, visibility: event.target.value }))}
              className={selectClass}
            >
              <option value="company">Company</option>
              <option value="private">Private</option>
            </select>
          </Field>
          <Field label="Audience" htmlFor="settings-product-audience" className="sm:col-span-2">
            <input
              id="settings-product-audience"
              type="text"
              value={draft.audience}
              disabled={disabled}
              onChange={(event) => setDraft((prev) => ({ ...prev, audience: event.target.value }))}
              className={inputClass}
            />
          </Field>
          <Field label="Vision" htmlFor="settings-product-vision" className="sm:col-span-2">
            <textarea
              id="settings-product-vision"
              value={draft.vision}
              disabled={disabled}
              onChange={(event) => setDraft((prev) => ({ ...prev, vision: event.target.value }))}
              className={textareaClass}
            />
          </Field>
        </div>

        <fieldset className="space-y-2">
          <legend className="text-xs font-medium text-fg-2">Members</legend>
          <p className="text-xs text-fg-3">
            Only the owner and these members can see a private product.
          </p>
          {extraMembers.length > 0 && (
            <p role="status" className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-fg-2">
              {extraMembers.length} existing {extraMembers.length === 1 ? 'member is' : 'members are'} not visible in the
              directory and will be kept.
            </p>
          )}
          <div className="max-h-48 space-y-0.5 overflow-y-auto rounded-lg border border-border p-1">
            {activeUsers.map((user) => {
              const isSelf = user.id === currentUser.id;
              const checked = draft.memberIds.includes(user.id);
              return (
                <label
                  key={user.id}
                  htmlFor={`settings-product-member-${user.id}`}
                  className="flex min-h-9 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm text-foreground hover:bg-hover"
                >
                  <input
                    id={`settings-product-member-${user.id}`}
                    aria-label={`${user.name}${isSelf ? ' (you)' : ''}`}
                    type="checkbox"
                    checked={checked}
                    disabled={disabled}
                    onChange={() => toggleMember(user.id)}
                    className={checkboxClass}
                  />
                  <span className="min-w-0 flex-1 truncate">
                    {user.name}
                    {isSelf ? ' (you)' : ''}
                  </span>
                  {user.role && <span className="shrink-0 truncate text-xs text-fg-3">{user.role}</span>}
                </label>
              );
            })}
          </div>
        </fieldset>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-3">
          {pending && <StatusNote busy>Saving product…</StatusNote>}
          {canManage && (
            <Button type="submit" size="sm" disabled={disabled}>
              <Save className="h-3.5 w-3.5" aria-hidden="true" />
              Save product
            </Button>
          )}
        </div>
      </form>
    </div>
  );
};
