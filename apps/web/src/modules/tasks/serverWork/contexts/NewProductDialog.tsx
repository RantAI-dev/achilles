import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '../../../../components/ui/button';
import { Dialog, DialogContent } from '../../../../components/ui/dialog';
import { formatUserFacingError } from '../../../../api/errors';
import type { NewProduct, WorkProduct } from '../../../../api/clients/work/contexts';
import { randomUuid } from '../../../../lib/randomUuid';
import { useWorkApi } from './data';
import { activeUsersOf, useDirectoryIdentity } from './identity';
import {
  Field,
  InlineAlert,
  StatusNote,
  checkboxClass,
  dialogContentClass,
  inputClass,
  isConflictError,
  selectClass,
  textareaClass,
} from './shared';

export const NewProductDialog: React.FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (product: WorkProduct) => void;
}> = ({ open, onOpenChange, onCreated }) => {
  const { client, queryClient } = useWorkApi();
  const { currentUser, users, isGuest } = useDirectoryIdentity();
  const activeUsers = useMemo(() => activeUsersOf(users), [users]);
  const [name, setName] = useState('');
  const [vision, setVision] = useState('');
  const [audience, setAudience] = useState('');
  const [visibility, setVisibility] = useState('company');
  const [ownerId, setOwnerId] = useState(currentUser.id);
  const [memberIds, setMemberIds] = useState<string[]>([currentUser.id]);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<string | null>(null);
  const [posting, setPosting] = useState(false);
  const keyRef = useRef(randomUuid());

  useEffect(() => {
    if (!open) return;
    keyRef.current = randomUuid();
    setName('');
    setVision('');
    setAudience('');
    setVisibility('company');
    setOwnerId(currentUser.id);
    setMemberIds([currentUser.id]);
    setError(null);
    setFieldErrors({});
    setStatus(null);
    setPosting(false);
  }, [open, currentUser.id]);

  const ownerOptions = activeUsers.some((user) => user.id === ownerId)
    ? activeUsers
    : [currentUser, ...activeUsers];
  const pending = posting || status !== null;

  const toggleMember = (userId: string) =>
    setMemberIds((prev) =>
      prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId],
    );

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setFieldErrors({});
    if (isGuest) {
      setError('Guests cannot create products.');
      return;
    }
    const errors: Record<string, string> = {};
    const trimmedName = name.trim();
    if (!trimmedName) errors.name = 'Enter a product name.';
    else if (trimmedName.length > 120) errors.name = 'Keep the product name under 120 characters.';
    const owner = ownerOptions.find((user) => user.id === ownerId);
    if (!owner || owner.orgRole === 'guest') errors.ownerId = 'Choose an active product owner.';
    if (!['company', 'private'].includes(visibility)) errors.visibility = 'Choose a visibility.';
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }
    const body: NewProduct = {
      name: trimmedName,
      vision: vision.trim(),
      audience: audience.trim(),
      visibility,
      ownerId,
      memberIds: Array.from(new Set([currentUser.id, ...memberIds])),
    };
    setStatus('Creating product…');
    setPosting(true);
    let product: WorkProduct;
    try {
      product = await client.createProduct(body, keyRef.current);
    } catch (err) {
      setPosting(false);
      if (isConflictError(err)) await queryClient.invalidateQueries({ queryKey: ['work'] });
      setStatus(null);
      setError(formatUserFacingError(err, 'The product could not be created. Try again.'));
      return;
    }
    setPosting(false);
    await queryClient.invalidateQueries({ queryKey: ['work'] });
    setStatus(null);
    onOpenChange(false);
    onCreated(product);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent
        title="New product"
        description="Create a standalone product. Projects link to it explicitly and remain independent."
        className={dialogContentClass}
      >
        <form onSubmit={submit} noValidate className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            <InlineAlert>{error}</InlineAlert>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Product name" htmlFor="new-product-name" error={fieldErrors.name} className="sm:col-span-2">
                <input
                  id="new-product-name"
                  type="text"
                  value={name}
                  disabled={pending}
                  maxLength={120}
                  placeholder="e.g. Developer portal"
                  onChange={(event) => setName(event.target.value)}
                  className={inputClass}
                />
              </Field>
              <Field label="Product owner" htmlFor="new-product-owner" error={fieldErrors.ownerId}>
                <select
                  id="new-product-owner"
                  value={ownerId}
                  disabled={pending}
                  onChange={(event) => setOwnerId(event.target.value)}
                  className={selectClass}
                >
                  {ownerOptions.map((user) => (
                    <option key={user.id} value={user.id}>
                      {user.name}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Visibility" htmlFor="new-product-visibility" error={fieldErrors.visibility}>
                <select
                  id="new-product-visibility"
                  value={visibility}
                  disabled={pending}
                  onChange={(event) => setVisibility(event.target.value)}
                  className={selectClass}
                >
                  <option value="company">Company</option>
                  <option value="private">Private</option>
                </select>
              </Field>
              <Field label="Audience" htmlFor="new-product-audience" className="sm:col-span-2">
                <input
                  id="new-product-audience"
                  type="text"
                  value={audience}
                  disabled={pending}
                  placeholder="Who is this product for?"
                  onChange={(event) => setAudience(event.target.value)}
                  className={inputClass}
                />
              </Field>
              <Field label="Vision" htmlFor="new-product-vision" className="sm:col-span-2">
                <textarea
                  id="new-product-vision"
                  value={vision}
                  disabled={pending}
                  placeholder="What should this product become?"
                  onChange={(event) => setVision(event.target.value)}
                  className={textareaClass}
                />
              </Field>
            </div>
            <fieldset className="space-y-2">
              <legend className="text-xs font-medium text-fg-2">Members</legend>
              <p className="text-xs text-fg-3">
                Explicit members can read this product when it is private. You are always included.
              </p>
              <div className="max-h-40 space-y-0.5 overflow-y-auto rounded-lg border border-border p-1">
                {activeUsers.map((user) => {
                  const isSelf = user.id === currentUser.id;
                  return (
                    <label
                      key={user.id}
                      htmlFor={`new-product-member-${user.id}`}
                      className="flex min-h-9 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm text-foreground hover:bg-hover"
                    >
                      <input
                        id={`new-product-member-${user.id}`}
                        aria-label={`${user.name}${isSelf ? ' (you)' : ''}`}
                        type="checkbox"
                        checked={isSelf || memberIds.includes(user.id)}
                        disabled={isSelf || pending}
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
            {status && <StatusNote busy>{status}</StatusNote>}
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border bg-muted/35 px-5 py-3">
            <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={isGuest || pending}>
              {pending ? 'Creating product…' : 'Create product'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
};
