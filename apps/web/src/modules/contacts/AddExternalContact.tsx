import React, { useId, useState } from 'react';
import { Plus } from 'lucide-react';
import { Drawer } from 'vaul';
import { formatMutationError } from '../../api/errors';
import { useRequestExternalContact } from '../../api/queries/useContacts';
import { Button } from '../../components/ui/button';
import { PopoverContent, PopoverRoot, PopoverTrigger } from '../../components/ui/popover';
import { useAchilles } from '../../store/AchillesContext';
import { ignoreTapsAbove } from '../../components/layout/phone/overSheets';
import { usePhoneBack } from '../../lib/usePhoneBack';
import { ContactsFab } from './ContactsFab';

/**
 * Add contact: a small popover in the header that sends a connection request to one email. On a
 * phone it is the floating button, and the same form opens as a bottom sheet.
 */
export const AddExternalContact: React.FC<{ phone?: boolean }> = ({ phone = false }) => {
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

  // Browser back (and Android's back gesture) closes the sheet instead of leaving Contacts.
  usePhoneBack(phone && open, () => setOpen(false));

  const form = (
    <form noValidate onSubmit={(e) => void submit(e)} className="space-y-2">
      <label htmlFor={inputId} className="block text-xs font-medium text-fg-2 max-md:text-sm">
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
        className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-ring max-md:h-11"
      />
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="flex justify-end pt-1">
        <Button type="submit" variant="default" size={phone ? 'md' : 'sm'} disabled={request.isPending || !email.trim()}>
          Send request
        </Button>
      </div>
    </form>
  );

  if (phone) {
    return (
      <Drawer.Root
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setError(null);
        }}
        direction="bottom"
        autoFocus
      >
        <Drawer.Trigger asChild>
          <ContactsFab icon={<Plus aria-hidden="true" className="h-[18px] w-[18px]" />} label="Add contact" />
        </Drawer.Trigger>
        <Drawer.Portal>
          <Drawer.Overlay className="fixed inset-0 z-50 bg-black/40" />
          <Drawer.Content aria-modal="true" onPointerDownOutside={ignoreTapsAbove} className="fixed inset-x-0 bottom-0 z-50 flex max-h-[86dvh] flex-col rounded-t-[22px] bg-background pb-[max(env(safe-area-inset-bottom),16px)] outline-none">
            <Drawer.Handle className="mx-auto mt-2 mb-1 h-[5px] w-9 shrink-0 rounded-full bg-border" />
            <Drawer.Title className="px-5 pt-2 pb-2 text-[17px] font-semibold text-foreground">Add contact</Drawer.Title>
            <Drawer.Description className="sr-only">Send a connection request to someone outside your organization</Drawer.Description>
            <div className="overflow-y-auto px-5 pb-2">{form}</div>
          </Drawer.Content>
        </Drawer.Portal>
      </Drawer.Root>
    );
  }

  return (
    <PopoverRoot
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setError(null);
      }}
    >
      <PopoverTrigger render={<Button variant="default" size="sm" />}>
        <Plus className="h-3.5 w-3.5" aria-hidden="true" />
        Add contact
      </PopoverTrigger>
      <PopoverContent side="bottom" align="end" sideOffset={6} className="w-80 max-w-[calc(100vw-1rem)] p-3" aria-label="Add an external contact">
        {form}
      </PopoverContent>
    </PopoverRoot>
  );
};
