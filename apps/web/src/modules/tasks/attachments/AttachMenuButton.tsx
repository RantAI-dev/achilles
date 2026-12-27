import React from 'react';
import { ChevronDown, FolderOpen, Paperclip, Upload } from 'lucide-react';
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from '../../../components/ui/menu';
import { cn } from '../../../lib/cn';

export interface AttachMenuButtonProps {
  onPickFromDrive: () => void;
  onUpload: () => void;
  disabled?: boolean;
  triggerRef?: React.RefObject<HTMLButtonElement | null>;
}

/** One "Attach" button offering "From Drive" and "Upload" in both server and demo work panels. */
export const AttachMenuButton: React.FC<AttachMenuButtonProps> = ({
  onPickFromDrive,
  onUpload,
  disabled = false,
  triggerRef,
}) => (
  <MenuRoot>
    <MenuTrigger
      ref={triggerRef}
      type="button"
      disabled={disabled}
      aria-label="Attach"
      className={cn(
        'inline-flex h-8 items-center gap-1 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50 max-md:h-11',
      )}
    >
      <Paperclip className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
      <span>Attach</span>
      <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
    </MenuTrigger>
    <MenuContent side="bottom" align="end" sideOffset={4} aria-label="Attach options">
      <MenuItem onClick={onPickFromDrive} className="min-h-8 max-md:min-h-11">
        <FolderOpen className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
        <span>From Drive</span>
      </MenuItem>
      <MenuItem onClick={onUpload} className="min-h-8 max-md:min-h-11">
        <Upload className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
        <span>Upload</span>
      </MenuItem>
    </MenuContent>
  </MenuRoot>
);
