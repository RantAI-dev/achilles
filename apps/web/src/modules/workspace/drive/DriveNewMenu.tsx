import React, { useRef } from 'react';
import { Menu } from '@base-ui/react/menu';
import { ChevronDown, Database, Lock, Plus, Upload } from 'lucide-react';
import { Button, buttonVariants } from '../../../components/ui/button';
import { Tooltip } from '../../../components/ui/tooltip';
import { ASSET_META } from '../../../components/ui/AssetBadge';
import { useAccess } from '../../../api/AccessProvider';
import { cn } from '../../../lib/cn';
import type { WorkspaceAssetType } from '../../../types/achilles';
import { useCreatableKinds } from '../createKinds';

interface DriveNewMenuProps {
  canEdit: boolean;
  onCreateAsset: (type: WorkspaceAssetType) => void;
  onOpenBaseTemplate: () => void;
  /** Whether uploading is offered here: creating allowed, and not a guest into My Drive. */
  canUpload?: boolean;
  onUploadFiles?: (files: FileList) => void;
}

/** The "New" menu of the Drive header, or a read-only stand-in where the space forbids creating. */
export const DriveNewMenu: React.FC<DriveNewMenuProps> = ({
  canEdit,
  onCreateAsset,
  onOpenBaseTemplate,
  canUpload = false,
  onUploadFiles,
}) => {
  const { canAccess } = useAccess();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const showUpload = canUpload && onUploadFiles !== undefined;
  const kinds = useCreatableKinds();
  const showBase = canAccess('workspace.base');
  if (!canEdit) {
    return (
      <Tooltip content="Read-only Space — contact a Space Manager or Admin to create files here">
        <span>
          <Button type="button" variant="outline" size="md" disabled>
            <Lock className="h-3.5 w-3.5" />
            <span>Read-only</span>
          </Button>
        </span>
      </Tooltip>
    );
  }
  // Upload alone keeps the menu visible where no kind is creatable (a server door without hybrid).
  if (kinds.length === 0 && !showBase && !showUpload) return null;
  return (
    <>
      {showUpload && (
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          aria-label="Upload files"
          onChange={(event) => {
            const files = event.currentTarget.files;
            if (files && files.length > 0) onUploadFiles?.(files);
            event.currentTarget.value = '';
          }}
        />
      )}
    <Menu.Root>
      <Menu.Trigger
        ref={triggerRef}
        className={cn(
          buttonVariants({ variant: 'default', size: 'md' }),
          'shrink-0'
        )}
      >
        <Plus className="h-4 w-4" />
        <span>New</span>
        <ChevronDown className="h-3.5 w-3.5 opacity-80" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner sideOffset={6} align="end" className="z-50">
          <Menu.Popup className="w-56 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-1 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
            {showUpload && (
              <Menu.Item
                onClick={() => fileInputRef.current?.click()}
                className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
              >
                <Upload className="h-4 w-4 text-foreground/75" />
                <span>Upload files</span>
              </Menu.Item>
            )}
            {showUpload && (kinds.length > 0 || showBase) && <div className="my-1 border-t border-border" />}
            {kinds.map(({ type, label }) => {
              const meta = ASSET_META[type];
              return (
                <Menu.Item
                  key={type}
                  onClick={() => onCreateAsset(type)}
                  className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                >
                  <meta.Icon className={`h-4 w-4 ${meta.colorClass}`} />
                  <span>{label}</span>
                </Menu.Item>
              );
            })}
            {kinds.length > 0 && showBase && <div className="my-1 border-t border-border" />}
            {showBase && (
              <Menu.Item
                onClick={() => onOpenBaseTemplate()}
                className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
              >
                <Database className="h-4 w-4 text-foreground/75" />
                <span>Base</span>
              </Menu.Item>
            )}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
    </>
  );
};
