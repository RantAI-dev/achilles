import React, { useState } from 'react';
import { Command } from 'cmdk';
import { Search } from 'lucide-react';
import { PeopleCommandItems, type PersonItem } from '../../components/profile/PeopleCommandItems';
import { useProfileCard } from '../../components/profile/profileCardStore';
import { Dialog, DialogContent } from '../../components/ui/dialog';

interface PeopleSearchProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  people: PersonItem[];
}

/** Finds a person by name, title, department or email. Enter opens their profile card. */
export const PeopleSearch: React.FC<PeopleSearchProps> = ({ open, onOpenChange, people }) => {
  const [query, setQuery] = useState('');
  const { open: openProfile } = useProfileCard();

  const handleOpenChange = (next: boolean) => {
    onOpenChange(next);
    if (next) setQuery('');
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        alignTop
        instant
        showCloseButton={false}
        className="max-w-xl p-0 overflow-hidden shadow-xl"
      >
        <Command label="Find people" className="flex flex-col w-full bg-popover text-popover-foreground">
          <div className="flex items-center gap-2.5 px-4 h-12 border-b border-border">
            <Search className="h-4 w-4 text-muted-foreground shrink-0" />
            <Command.Input
              autoFocus
              value={query}
              onValueChange={setQuery}
              placeholder="Find people by name, title, department or email..."
              className="flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
            />
          </div>
          <Command.List className="max-h-[54vh] overflow-y-auto p-2">
            <Command.Empty className="py-10 text-center text-sm text-muted-foreground">
              No people match this search.
            </Command.Empty>
            <Command.Group>
              <PeopleCommandItems
                people={people}
                actionLabel="Profile"
                onSelect={(id) => {
                  onOpenChange(false);
                  openProfile(id);
                }}
              />
            </Command.Group>
          </Command.List>
        </Command>
      </DialogContent>
    </Dialog>
  );
};
