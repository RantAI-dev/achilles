import React, { useId, useState } from 'react';
import { Plus } from 'lucide-react';
import { formatMutationError } from '../../api/errors';
import { useRequestExternalContact } from '../../api/queries/useContacts';
import { Button } from '../../components/ui/button';
import { PopoverContent, PopoverRoot, PopoverTrigger } from '../../components/ui/popover';
import { useAchilles } from '../../store/AchillesContext';

/** The header's Add contact: a small popover that sends a connection request to one email. */
export const AddExternalContact: React.FC = () => {
  const { showToast } = useAchilles();
  const inputId = useId();
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [error, setError] = useState<string | null>(null);
  const request = useRequestExternalContact();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = email.trim();
    if (!trimmed) return;
    setError(null);
    try {
      await request.mutateAsync({ email: trimmed });
      setEmail('');
      setOpen(false);
      showToast('Request sent', trimmed, 'success');
    } catch (err) {
      setError(formatMutationError(err));
    }
  };

  return (
    <PopoverRoot
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setError(null);
      }}
    >
      <PopoverTrigger render={<Button variant="default" size="md" />}>
        <Plus className="h-4 w-4" />
        Add contact
      </PopoverTrigger>
      <PopoverContent side="bottom" align="end" sideOffset={6} className="w-80 max-w-[calc(100vw-1rem)] p-3" aria-label="Add an external contact">
        <form noValidate onSubmit={(e) => void submit(e)} className="space-y-2">
          <label htmlFor={inputId} className="block text-xs font-medium text-fg-2">
            Email address
          </label>
          <input
            id={inputId}
            type="email"
            autoFocus
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              if (error) setError(null);
            }}
            placeholder="name@partner.com"
            aria-invalid={!!error}
            className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-ring"
          />
          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
          <div className="flex justify-end pt-1">
            <Button type="submit" variant="default" size="sm" disabled={request.isPending || !email.trim()}>
              Send request
            </Button>
          </div>
        </form>
      </PopoverContent>
    </PopoverRoot>
  );
};
